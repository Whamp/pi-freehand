import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import type { SystemMessage } from '@earendil-works/pi-ai';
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
  readContextEdit,
} from './context-document.ts';
import type { ContextFileEdit, ContextMirror, ConversationMessage } from './context-document.ts';
import { freehandMeterEntry } from './freehand-meter.ts';
import { freehandProjectEntry } from './freehand-prompt.ts';
import {
  currentFreeHandDirectory,
  freehandSessionDirectory,
  freehandActivationEntry,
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
    if (
      entry.type === 'compaction' ||
      (entry.type === 'custom' && entry.customType === freehandActivationEntry)
    ) {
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
  const identity = message.role === 'custom' ? message.customType : '';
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
  const keys = new Set(messagesAfter(projection.entries, branch, entryId).map(messageKey));
  return eventMessages.filter((message) => keys.has(messageKey(message)));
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

function readBranchMirror(path: string, mirror: ContextState['mirror']): string | undefined {
  return mirror && readPrivateFile(join(dirname(path), mirrorOwner)) === mirror.ownerId
    ? readPrivateFile(path)
    : undefined;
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

function pendingMirror(path: string, state: ContextState): string | undefined {
  const raw = readBranchMirror(path, state.mirror);
  if (raw === undefined || !state.mirror) {
    return undefined;
  }
  const hash = hashContextFile(raw);
  if (hash !== state.handledHash && (hash !== state.mirror.hash || state.mirror.pending)) {
    return raw;
  }
}

function editConversation(
  raw: string,
  state: ContextState,
  conversation: ConversationMessage[],
  tail: AgentMessage[],
): ContextFileEdit | undefined {
  if (!state.mirror) {
    return undefined;
  }
  const meter = tail.findIndex(
    (message) => message.role === 'custom' && message.customType === freehandMeterEntry,
  );
  return readContextEdit(
    raw,
    state.mirror,
    state.handledHash,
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
  let lastRequest: (ContextView & { anchor: string }) | undefined;
  let compactedTail: ConversationMessage[] | undefined;
  let discardOnTree = false;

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
        messages: [...lastRequest.messages, ...conversationMessages(tail)],
      };
    }
    return {
      system: getCurrentSystemMessage(messages),
      messages: currentConversation(path, messages, projection, state),
    };
  }

  function refreshMirror(ctx: ExtensionContext, discard = false): void {
    const settings = getSettings();
    const path = join(currentFreeHandDirectory(ctx), 'context.json');
    const state = readContextState(localFreeHandBranch(ctx.sessionManager));
    if (discard || (settings.enabled && settings.context && !pendingMirror(path, state))) {
      writeMirror(pi, path, settledView(ctx, path, state));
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
    const path = join(currentFreeHandDirectory(ctx), 'context.json');
    const state = readContextState(ctx.sessionManager.getBranch());
    const projection = ctx.sessionManager.buildSessionProjection();
    const conversation = currentConversation(path, event.messages, projection, state);
    const system = getCurrentSystemMessage(event.messages);
    pendingEdit = undefined;
    rejection = undefined;
    let outgoing = conversation;
    try {
      const raw = pendingMirror(path, state);
      const edit =
        state.mirror && raw !== undefined
          ? editConversation(
              raw,
              state,
              conversation,
              transformedTail(event.messages, projection, state.branch, state.mirror.id),
            )
          : undefined;
      const next = edit?.messages ?? conversation;
      const hash = writeMirror(pi, path, { system, messages: next }, edit?.kind);
      const anchor = ctx.sessionManager.getLeafId();
      if (anchor) {
        lastRequest = { system, messages: next, anchor };
      }
      if (edit) {
        pendingEdit = { ...edit, hash };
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
      if (code === 'invalid_request_error' || code === 'invalid_request') {
        rejection = 'invalid request';
      }
    }
  });

  // Pi emits this before adding the assistant message to the session. This entry
  // therefore marks the exact prefix the completed request accepted.
  pi.on('message_end', (event, ctx) => {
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
    retryAcceptedContext = true;
    return { entries };
  });

  pi.on('agent_before_settle', () => {
    if (retryAcceptedContext) {
      retryAcceptedContext = false;
      return { continue: true };
    }
  });

  pi.on('agent_settled', (_event, ctx) => refreshMirror(ctx));

  pi.on('session_shutdown', (event, ctx) => {
    if (event.reason === 'new' || event.reason === 'resume' || event.reason === 'fork') {
      const path = join(currentFreeHandDirectory(ctx), 'context.json');
      if (
        pendingMirror(path, readContextState(localFreeHandBranch(ctx.sessionManager))) !== undefined
      ) {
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
    if (event.reason === 'new' || event.reason === 'resume' || event.reason === 'fork') {
      const path = join(currentFreeHandDirectory(ctx), 'context.json');
      const pending =
        pendingMirror(path, readContextState(localFreeHandBranch(ctx.sessionManager))) !==
        undefined;
      if (pending || process.env[discardOnSessionStart]) {
        delete process.env[discardOnSessionStart];
        noteDiscard();
      }
      refreshMirror(ctx, pending);
    }
  });
  pi.on('session_before_tree', (_event, ctx) => {
    const path = join(currentFreeHandDirectory(ctx), 'context.json');
    discardOnTree =
      pendingMirror(path, readContextState(localFreeHandBranch(ctx.sessionManager))) !== undefined;
  });
  pi.on('session_tree', (event, ctx) => {
    if (event.oldLeafId !== event.newLeafId) {
      lastRequest = undefined;
      if (discardOnTree) {
        noteDiscard();
      }
      refreshMirror(ctx, discardOnTree);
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
    const path = join(currentFreeHandDirectory(ctx), 'context.json');
    const state = readContextState(ctx.sessionManager.getBranch());
    const view = settledView(ctx, path, state);
    const raw = pendingMirror(path, state);
    if (raw !== undefined && state.mirror) {
      const projection = ctx.sessionManager.buildSessionProjection();
      const tail = messagesAfter(projection.entries, state.branch, state.mirror.id);
      view.messages = editConversation(raw, state, view.messages, tail)?.messages ?? view.messages;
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
    const firstKept = cut.firstKeptEntryIndex || entries.length;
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
    compactedTail = view.messages.slice(firstKept);
  });

  pi.on('session_compact_failed', () => {
    compactedTail = undefined;
  });
  pi.on('session_compact', ({ compactionEntry }, ctx) => {
    lastRequest = undefined;
    if (compactedTail) {
      const path = join(currentFreeHandDirectory(ctx), 'context.json');
      const summary = conversationMessages(sessionEntryToContextMessages(compactionEntry));
      const messages = [...summary, ...compactedTail];
      saveAccepted(path, messages, hashContextFile(JSON.stringify(messages)));
      compactedTail = undefined;
    }
    refreshMirror(ctx);
  });
}
