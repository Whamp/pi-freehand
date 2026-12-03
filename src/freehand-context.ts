import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import type { AssistantMessage, SystemMessage, UserMessage } from '@earendil-works/pi-ai';
import {
  convertToLlm,
  estimateTokens,
  findCutPoint,
  sessionEntryToContextMessages,
} from '@earendil-works/pi-coding-agent';
import type {
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionBoundaryDraft,
  SessionProjection,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

import {
  hashContextFile,
  isAcceptedContextEdit,
  isContextMirror,
  parseContextMessages,
  readContextEdit,
} from './context-document.ts';
import type { ContextFileEdit, ContextMirror, ConversationMessage } from './context-document.ts';
import { freehandMeterEntry } from './freehand-meter.ts';
import { freehandProjectEntry } from './freehand-prompt.ts';
import {
  currentFreeHandDirectory,
  freehandSessionDirectory,
  disposeFreeHandEphemeralState,
  localFreeHandBranch,
} from './freehand-settings.ts';
import type { FreeHandSettings } from './freehand-settings.ts';

const mirrorEntry = 'freehand-context-mirror';
const acceptedEntry = 'freehand-context-accepted';
const rejectedEntry = 'freehand-context-rejected';
const mirrorOwner = 'mirror-owner';
const discardedEditNote =
  '[harness] the pending context.json edit was discarded when the session or branch changed.';
const discardOnSessionStart = 'PI_FREEHAND_DISCARDED_CONTEXT_EDIT';
const streamError = Type.Object({ code: Type.String() });
const responseError = Type.Union([
  Type.Object({ type: Type.Literal('error'), code: Type.String() }),
  Type.Object({ type: Type.Literal('error'), error: streamError }),
  Type.Object({
    type: Type.Literal('response.failed'),
    response: Type.Object({ error: streamError }),
  }),
]);
const digest = Type.String({ pattern: '^[a-f0-9]{64}$' });

interface ContextState {
  mirror: (ContextMirror & { id: string }) | undefined;
  accepted: { hash: string; id: string } | undefined;
  handledHash: string | undefined;
  branch: SessionEntry[];
}

interface ContextView {
  system: SystemMessage | undefined;
  messages: ConversationMessage[];
}

/** Resolves one private mirror per Pi session, including sessions created with --no-session. */
export function freehandContextPath(sessionId: string, sessionFile?: string): string {
  return join(freehandSessionDirectory(sessionId, sessionFile), 'context.json');
}

function readContextState(branch: SessionEntry[]): ContextState {
  let mirror: ContextState['mirror'];
  let accepted: ContextState['accepted'];
  let handledHash: string | undefined;
  for (const entry of branch) {
    if (entry.type === 'compaction') {
      mirror = undefined;
      accepted = undefined;
      handledHash = undefined;
    } else if (
      entry.type === 'custom' &&
      entry.customType === mirrorEntry &&
      isContextMirror(entry.data)
    ) {
      mirror = { id: entry.id, ...entry.data };
      handledHash = undefined;
    } else if (
      entry.type === 'custom' &&
      entry.customType === acceptedEntry &&
      Check(digest, entry.data)
    ) {
      accepted = { id: entry.id, hash: entry.data };
      handledHash = entry.data;
    } else if (
      entry.type === 'custom' &&
      entry.customType === rejectedEntry &&
      Check(digest, entry.data)
    ) {
      handledHash = entry.data;
    }
  }
  return { mirror, accepted, handledHash, branch };
}

function isConversationMessage(
  message: ReturnType<typeof convertToLlm>[number],
): message is ConversationMessage {
  return (
    message.role !== 'system' &&
    (message.role !== 'assistant' ||
      (message.stopReason !== 'error' && message.stopReason !== 'aborted'))
  );
}

type AgentMessage = Parameters<typeof convertToLlm>[0][number];

function visibleMessages(messages: AgentMessage[], settings: FreeHandSettings): AgentMessage[] {
  if (settings.enabled) {
    return messages;
  }
  return messages.filter(
    (message) =>
      message.role !== 'custom' ||
      (message.customType !== freehandProjectEntry &&
        message.customType !== freehandMeterEntry &&
        message.customType !== rejectedEntry),
  );
}

function messagesAfter(
  entries: ProjectedSessionEntry[],
  branch: SessionEntry[],
  entryId: string,
): AgentMessage[] {
  const index = branch.findIndex((entry) => entry.id === entryId);
  const newer = new Set(branch.slice(index + 1).map((entry) => entry.id));
  return entries.flatMap((entry) => (newer.has(entry.sourceEntry.id) ? entry.messages : []));
}

function messageKey(message: AgentMessage): string {
  const identity =
    message.role === 'custom'
      ? message.customType
      : message.role === 'toolResult'
        ? message.toolCallId
        : '';
  return `${message.role}:${message.timestamp}:${identity}`;
}

function conversationMessages(messages: AgentMessage[]): ConversationMessage[] {
  return convertToLlm(messages).filter(isConversationMessage);
}

function transformedTail(
  eventMessages: AgentMessage[],
  projection: SessionProjection,
  branch: SessionEntry[],
  entryId: string,
): AgentMessage[] {
  // Match projected entries by message metadata. A context handler can rewrite content or
  // remove messages before this hook; neither changes the branch boundary.
  const newer = new Set(messagesAfter(projection.entries, branch, entryId));
  const byKey = new Map<string, AgentMessage[]>();
  for (const message of projection.messages) {
    const key = messageKey(message);
    const matches = byKey.get(key);
    if (matches) {
      matches.push(message);
    } else {
      byKey.set(key, [message]);
    }
  }
  const sources = eventMessages
    .toReversed()
    .map((message) => {
      const matches = byKey.get(messageKey(message));
      if (!matches?.length) {
        return undefined;
      }
      // Prefer exact matches. If a transform removed one of two same-timestamp
      // messages and rewrote the other, keep the most recent possible source.
      if (matches.length === 1) {
        return matches.pop();
      }
      const exact = matches.findLastIndex((original) => isDeepStrictEqual(original, message));
      return exact === -1 ? matches.pop() : matches.splice(exact, 1)[0];
    })
    .reverse();
  const lastEarlier = sources.findLastIndex((source) => source !== undefined && !newer.has(source));
  return eventMessages.filter((_message, index) => {
    const source = sources[index];
    return source === undefined ? index > lastEarlier : newer.has(source);
  });
}

type AssistantBlock = AssistantMessage['content'][number];

function providerSignature(block: AssistantBlock): string | undefined {
  if (block.type === 'thinking') {
    return block.thinkingSignature;
  }
  if (block.type === 'toolCall') {
    return block.thoughtSignature;
  }
  return block.textSignature;
}

function removeProviderSignature(block: AssistantBlock): AssistantBlock {
  if (block.type === 'thinking') {
    return { ...block, thinkingSignature: undefined };
  }
  if (block.type === 'toolCall') {
    return { ...block, thoughtSignature: undefined };
  }
  return { ...block, textSignature: undefined };
}

function signatureKey(message: AssistantMessage, block: AssistantBlock, signature: string): string {
  const { api, provider, model } = message;
  return JSON.stringify([api, provider, model, block.type, signature]);
}

function trustedProviderSignatures(branch: SessionEntry[]): Set<string> {
  const signatures = new Set<string>();
  for (const entry of branch) {
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      for (const block of entry.message.content) {
        const signature = providerSignature(block);
        if (signature) {
          signatures.add(signatureKey(entry.message, block, signature));
        }
      }
    }
  }
  return signatures;
}

function preserveTrustedSignatures(
  messages: ConversationMessage[],
  signatures: Set<string>,
): ConversationMessage[] {
  return messages.map((message) => {
    if (message.role !== 'assistant') {
      return message;
    }
    return {
      ...message,
      content: message.content.map((block) => {
        const signature = providerSignature(block);
        return signature && !signatures.has(signatureKey(message, block, signature))
          ? removeProviderSignature(block)
          : block;
      }),
    };
  });
}

function distinguishUserMessage(
  message: UserMessage,
  branch: SessionEntry[],
): UserMessage | undefined {
  const previous = new Set(
    branch.flatMap((entry) =>
      entry.type === 'message' && entry.message.role === 'user' ? [entry.message.timestamp] : [],
    ),
  );
  let timestamp = message.timestamp;
  while (previous.has(timestamp)) {
    timestamp += 1;
  }
  if (timestamp !== message.timestamp) {
    return { ...message, timestamp };
  }
}

function readPrivateFile(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) {
      throw new Error(`FreeHand state path must be a regular file: ${path}`);
    }
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function writePrivateFile(path: string, raw: string): void {
  const temporaryDir = mkdtempSync(join(dirname(path), '.write-'));
  try {
    const temporaryPath = join(temporaryDir, 'content');
    writeFileSync(temporaryPath, raw, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryDir, { recursive: true });
  }
}

function acceptedPath(path: string, hash: string): string {
  return join(dirname(path), `accepted-${hash}.json`);
}

function currentConversation(
  path: string,
  messages: AgentMessage[],
  projection: SessionProjection,
  state: ContextState,
): ConversationMessage[] {
  if (state.accepted) {
    const tail = conversationMessages(
      transformedTail(messages, projection, state.branch, state.accepted.id),
    );
    try {
      const raw = readPrivateFile(acceptedPath(path, state.accepted.hash));
      const snapshot: unknown = raw === undefined ? undefined : JSON.parse(raw);
      if (isAcceptedContextEdit(snapshot) && snapshot.hash === state.accepted.hash) {
        return [...snapshot.messages, ...tail];
      }
    } catch {
      // A missing or unreadable snapshot must not resurrect messages the model removed.
    }
    return [
      ...tail,
      {
        role: 'user',
        content:
          '[harness] the last accepted context snapshot could not be read. This request keeps the messages added since that edit.',
        timestamp: Date.now(),
      },
    ];
  }

  return conversationMessages(messages);
}

function publishMirror(path: string, ownerId: string, raw: string): void {
  const owner = join(dirname(path), mirrorOwner);
  // Revoke ownership first. If publication stops midway, the next request
  // rebuilds the mirror instead of reading a different branch's edit.
  writePrivateFile(owner, '');
  writePrivateFile(path, raw);
  writePrivateFile(owner, ownerId);
}

function writeMirror(
  pi: ExtensionAPI,
  path: string,
  view: ContextView,
  pending?: ContextMirror['pending'],
): string {
  const raw =
    JSON.stringify({ system: view.system ?? null, messages: view.messages }, null, 2) + '\n';
  const hash = hashContextFile(raw);
  const mirror = { ownerId: randomUUID(), hash, count: view.messages.length };
  publishMirror(path, mirror.ownerId, raw);
  pi.appendEntry(mirrorEntry, pending ? { ...mirror, pending } : mirror);
  return hash;
}

function contextState(ctx: ExtensionContext, leaf?: string): ContextState & { path: string } {
  return {
    ...readContextState(
      localFreeHandBranch(ctx.sessionManager, ctx.sessionManager.getBranch(leaf)),
    ),
    path: join(currentFreeHandDirectory(ctx), 'context.json'),
  };
}

function readOwnedMirror(state: ContextState & { path: string }) {
  const { mirror, path } = state;
  if (!mirror || readPrivateFile(join(dirname(path), mirrorOwner)) !== mirror.ownerId) {
    return;
  }
  const raw = readPrivateFile(path);
  if (raw !== undefined) {
    return { raw, mirror, hash: hashContextFile(raw) };
  }
}

function pendingMirror(state: ContextState & { path: string }, file = readOwnedMirror(state)) {
  if (
    file &&
    file.hash !== state.handledHash &&
    (file.hash !== file.mirror.hash || file.mirror.pending)
  ) {
    return file;
  }
}

function editConversation(
  pending: { raw: string; mirror: ContextMirror },
  conversation: ConversationMessage[],
  tail: AgentMessage[],
  handledHash: string | undefined,
): ContextFileEdit | undefined {
  const meter = tail.findIndex(
    (message) => message.role === 'custom' && message.customType === freehandMeterEntry,
  );
  return readContextEdit(
    pending.raw,
    pending.mirror,
    handledHash,
    conversation,
    conversationMessages(tail),
    Date.now(),
    meter === -1 ? undefined : conversationMessages(tail.slice(0, meter)).length,
  );
}

/** Mirrors Pi's request conversation and commits accepted edits to the active session branch. */
export function registerFreeHandContext(
  pi: ExtensionAPI,
  getSettings: () => FreeHandSettings,
): void {
  let pendingEdit: ContextFileEdit | undefined;
  let rejection: string | undefined;
  let retryAcceptedContext = false;
  let lastRequest: (ContextView & { anchor: string; previous?: ConversationMessage[] }) | undefined;
  let compactionView: { tail: ConversationMessage[]; rollback?: ContextView } | undefined;

  function saveAccepted(path: string, messages: ConversationMessage[], hash: string): void {
    writePrivateFile(acceptedPath(path, hash), JSON.stringify({ hash, messages }));
    pi.appendEntry(acceptedEntry, hash);
  }

  function settledView(ctx: ExtensionContext, path: string, state: ContextState): ContextView {
    const settings = getSettings();
    const projection = ctx.sessionManager.buildSessionProjection();
    const messages = visibleMessages(projection.messages, settings);
    if (lastRequest) {
      const tail = messagesAfter(projection.entries, state.branch, lastRequest.anchor);
      return {
        system: lastRequest.system,
        messages: [
          ...(lastRequest.previous ?? lastRequest.messages),
          ...conversationMessages(tail),
        ],
      };
    }
    return {
      system: getCurrentSystemMessage(messages),
      messages:
        settings.enabled && settings.context
          ? currentConversation(path, messages, projection, state)
          : conversationMessages(messages),
    };
  }

  function refreshMirror(ctx: ExtensionContext, discard = false): void {
    const settings = getSettings();
    const state = contextState(ctx);
    if (!settings.enabled || !settings.context) {
      if (discard) {
        unlinkSync(state.path);
        unlinkSync(join(dirname(state.path), mirrorOwner));
      }
      return;
    }
    if (discard || !pendingMirror(state)) {
      writeMirror(pi, state.path, settledView(ctx, state.path, state));
    }
  }

  function noteDiscard(): void {
    pi.sendMessage({
      customType: 'freehand-context-discarded',
      content: discardedEditNote,
      display: false,
    });
  }

  pi.on('context', (event) => {
    const messages = visibleMessages(event.messages, getSettings());
    if (messages.length !== event.messages.length) {
      return { messages };
    }
  });

  pi.on('context_with_system', (event, ctx) => {
    const settings = getSettings();
    if (!settings.enabled || !settings.context) {
      return;
    }
    const state = contextState(ctx);
    const projection = ctx.sessionManager.buildSessionProjection();
    const current = currentConversation(state.path, event.messages, projection, state);
    const signatures = trustedProviderSignatures(ctx.sessionManager.getBranch());
    const conversation = state.accepted ? preserveTrustedSignatures(current, signatures) : current;
    const system = getCurrentSystemMessage(event.messages);
    pendingEdit = undefined;
    rejection = undefined;
    let outgoing = conversation;
    try {
      const pending = pendingMirror(state);
      const edit = pending
        ? editConversation(
            pending,
            conversation,
            transformedTail(event.messages, projection, state.branch, pending.mirror.id),
            state.handledHash,
          )
        : undefined;
      const next = edit ? preserveTrustedSignatures(edit.messages, signatures) : conversation;
      const hash = writeMirror(pi, state.path, { system, messages: next }, edit?.kind);
      const anchor = ctx.sessionManager.getLeafId();
      if (anchor) {
        lastRequest = { system, messages: next, anchor, previous: edit ? conversation : undefined };
      }
      if (edit) {
        pendingEdit = { ...edit, messages: next, hash };
      }
      outgoing = next;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`FreeHand could not update context.json. ${message}`, 'warning');
    }
    return { messages: system ? [system, ...outgoing] : outgoing };
  });

  pi.on('after_provider_response', ({ status }) => {
    rejection = [400, 413, 415, 422].includes(status) ? `HTTP ${status}` : undefined;
  });

  pi.on('provider_stream_event', ({ data }) => {
    if (Check(responseError, data)) {
      const error =
        data.type === 'response.failed' ? data.response.error : 'code' in data ? data : data.error;
      const { code } = error;
      if (['invalid_request_error', 'invalid_request', 'invalid_prompt'].includes(code)) {
        rejection = 'invalid request';
      }
    }
  });

  // Pi emits this before adding the assistant message to the session. This entry
  // therefore marks the exact prefix the completed request accepted.
  pi.on('message_end', (event, ctx) => {
    const settings = getSettings();
    if (event.message.role === 'user' && settings.enabled && settings.context) {
      // Extensions usually preserve timestamps when they rewrite a user message's content.
      const message = distinguishUserMessage(event.message, ctx.sessionManager.getBranch());
      if (message) {
        return { message };
      }
    }
    if (
      pendingEdit &&
      event.message.role === 'assistant' &&
      event.message.stopReason !== 'error' &&
      event.message.stopReason !== 'aborted'
    ) {
      const { hash, messages } = pendingEdit;
      pendingEdit = undefined;
      const path = join(currentFreeHandDirectory(ctx), 'context.json');
      saveAccepted(path, messages, hash);
      if (lastRequest) {
        lastRequest.previous = undefined;
      }
    }
  });

  pi.on('turn_end', (event) => {
    if (
      event.outcome !== 'error' ||
      event.message.role !== 'assistant' ||
      pendingEdit?.kind !== 'edited'
    ) {
      return;
    }
    // Some gateways report an invalid image after opening a successful HTTP stream.
    const badImage =
      /\binput_image image_url (?:normalization error|unsupported image format)\b|\binvalid_image(?:_[a-z]+)?\b/i.test(
        event.message.errorMessage ?? '',
      );
    const reason = rejection ?? (badImage ? 'invalid image' : undefined);
    if (reason === undefined) {
      return;
    }
    const entries: SessionBoundaryDraft[] = [
      ...event.entries,
      { type: 'custom', customType: rejectedEntry, data: pendingEdit.hash },
      { type: 'context_edit', targetId: event.messageEntryId, replacement: null },
      {
        type: 'custom_message',
        customType: rejectedEntry,
        content: `[harness] the API rejected your edited context.json (${reason}). The last accepted context was restored.`,
        display: false,
      },
    ];
    pendingEdit = undefined;
    lastRequest = undefined;
    retryAcceptedContext = true;
    return { entries };
  });

  pi.on('agent_before_settle', () => {
    if (retryAcceptedContext) {
      retryAcceptedContext = false;
      return { continue: true };
    }
  });

  pi.on('agent_settled', (_event, ctx) => {
    if (pendingEdit) {
      lastRequest = undefined;
    }
    pendingEdit = undefined;
    retryAcceptedContext = false;
    refreshMirror(ctx);
  });

  pi.on('session_shutdown', (event, ctx) => {
    if (['new', 'resume', 'fork'].includes(event.reason)) {
      if (pendingMirror(contextState(ctx))) {
        lastRequest = undefined;
        refreshMirror(ctx, true);
        // Pi creates a fresh extension runtime for the next session in this process.
        process.env[discardOnSessionStart] = '1';
      }
    }
    if (event.reason !== 'reload' && !ctx.sessionManager.getSessionFile()) {
      disposeFreeHandEphemeralState(ctx);
    }
  });
  pi.on('session_start', (event, ctx) => {
    if (['new', 'resume', 'fork'].includes(event.reason)) {
      const pending = pendingMirror(contextState(ctx)) !== undefined;
      if (pending || process.env[discardOnSessionStart]) {
        delete process.env[discardOnSessionStart];
        noteDiscard();
      }
      refreshMirror(ctx, pending);
    }
  });
  pi.on('session_tree', ({ oldLeafId, newLeafId }, ctx) => {
    if (oldLeafId !== newLeafId) {
      lastRequest = undefined;
      const discard =
        oldLeafId !== null && pendingMirror(contextState(ctx, oldLeafId)) !== undefined;
      if (discard) {
        noteDiscard();
      }
      refreshMirror(ctx, discard);
    }
  });

  pi.on('session_before_compact', ({ preparation, reason }, ctx) => {
    const settings = getSettings();
    if (!settings.enabled) {
      return;
    }
    if (reason !== 'manual' && settings.compaction) {
      return { cancel: true };
    }
    if (!settings.context) {
      return;
    }
    let view: ContextView;
    let rollback: ContextView | undefined;
    try {
      const state = contextState(ctx);
      view = settledView(ctx, state.path, state);
      const file = readOwnedMirror(state);
      if (file) {
        const projection = ctx.sessionManager.buildSessionProjection();
        const tail = messagesAfter(projection.entries, state.branch, file.mirror.id);
        const pending = pendingMirror(state, file);
        if (pending) {
          const edit = editConversation(pending, view.messages, tail, state.handledHash);
          if (edit) {
            rollback = view;
            view = { ...view, messages: edit.messages };
          }
        } else if (file.hash === file.mirror.hash && !file.mirror.pending) {
          const mirrored = parseContextMessages(file.raw);
          if (mirrored) {
            view.messages = [...mirrored, ...conversationMessages(tail)];
          }
        }
      }
    } catch (error) {
      ctx.ui.notify(
        `FreeHand could not read the context for compaction. ${String(error)}`,
        'warning',
      );
      return { cancel: true };
    }
    if (view.messages.length === 0) {
      return { cancel: true };
    }

    // Pi 1.8 passes this preparation to its native summarizer after the hook.
    // Use the editable view for both halves, leaving Pi's raw history and routing intact.
    const entries: SessionEntry[] = view.messages.map((message, index) => ({
      type: 'message',
      message,
      id: String(index),
      parentId: null,
      timestamp: '',
    }));
    const cut = findCutPoint(entries, 0, entries.length, preparation.settings.keepRecentTokens);
    const firstKept = cut.firstKeptEntryIndex;
    if (firstKept === 0) {
      return { cancel: true };
    }
    const prefix = cut.isSplitTurn ? cut.turnStartIndex : firstKept;
    preparation.messagesToSummarize = view.messages.slice(0, prefix);
    preparation.turnPrefixMessages = view.messages.slice(prefix, firstKept);
    preparation.isSplitTurn = cut.isSplitTurn;
    preparation.previousSummary = undefined;
    preparation.fileOps = { read: new Set(), written: new Set(), edited: new Set() };
    preparation.tokensBefore = view.messages.reduce(
      (total, message) => total + estimateTokens(message),
      0,
    );
    compactionView = { tail: view.messages.slice(firstKept), rollback };
  });

  pi.on('session_compact_failed', () => {
    compactionView = undefined;
  });
  pi.on('session_compact', ({ compactionEntry }, ctx) => {
    lastRequest = undefined;
    if (compactionView) {
      const { tail, rollback } = compactionView;
      compactionView = undefined;
      const path = join(currentFreeHandDirectory(ctx), 'context.json');
      const summary = conversationMessages(sessionEntryToContextMessages(compactionEntry));
      const messages = [...summary, ...tail];
      const accepted = rollback?.messages ?? messages;
      saveAccepted(path, accepted, hashContextFile(JSON.stringify(accepted)));
      if (rollback) {
        // Summarization does not validate retained context such as images.
        writeMirror(pi, path, { system: rollback.system, messages }, 'edited');
        return;
      }
    }
    refreshMirror(ctx);
  });
}
