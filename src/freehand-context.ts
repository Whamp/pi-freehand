import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import type { SystemMessage } from '@earendil-works/pi-ai';
import { convertToLlm } from '@earendil-works/pi-coding-agent';
import type {
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionBoundaryDraft,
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
import { freehandProjectEntry, renderFreeHandPrompt } from './freehand-prompt.ts';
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
): ConversationMessage[] {
  // Anchoring to a branch entry survives omitted messages and native Pi context edits.
  const index = branch.findIndex((entry) => entry.id === entryId);
  const newer = new Set(branch.slice(index + 1).map((entry) => entry.id));
  const tail = entries.flatMap((entry) => (newer.has(entry.sourceEntry.id) ? entry.messages : []));
  return convertToLlm(tail).filter(isConversationMessage);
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
  messages: ReturnType<typeof convertToLlm>,
  projectionEntries: ProjectedSessionEntry[],
  state: ContextState,
): ConversationMessage[] {
  if (state.accepted) {
    const tail = messagesAfter(projectionEntries, state.branch, state.accepted.id);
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

  return messages.filter(isConversationMessage);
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

function currentSystem(
  messages: ReturnType<typeof convertToLlm>,
  path: string,
  settings: FreeHandSettings,
): SystemMessage | undefined {
  const system = getCurrentSystemMessage(messages);
  if (!settings.prompt || !system) {
    return system;
  }
  return {
    role: 'system',
    timestamp: system.timestamp,
    content: renderFreeHandPrompt(path, settings.bash, settings.context, settings.meter),
    toolsAdded: system.toolsAdded,
  };
}

/** Mirrors Pi's request conversation and commits accepted edits to the active session branch. */
export function registerFreeHandContext(
  pi: ExtensionAPI,
  getSettings: () => FreeHandSettings,
): void {
  let pendingEdit: ContextFileEdit | undefined;
  let rejectedStatus: number | undefined;
  let retryAcceptedContext = false;

  function preservePendingBranchEdit(ctx: ExtensionContext): void {
    const branch = localFreeHandBranch(ctx.sessionManager);
    const path = join(currentFreeHandDirectory(ctx), 'context.json');
    const state = readContextState(branch);
    const raw = readBranchMirror(path, state.mirror);
    if (raw !== undefined && state.mirror) {
      const hash = hashContextFile(raw);
      const parked = join(dirname(path), `pending-${state.mirror.ownerId}.json`);
      if (hash !== state.handledHash && (hash !== state.mirror.hash || state.mirror.pending)) {
        writePrivateFile(parked, raw);
      } else if (existsSync(parked)) {
        // A cancelled navigation can leave a backup of an edit the user discarded.
        unlinkSync(parked);
      }
    }
  }

  function restorePendingBranchEdit(ctx: ExtensionContext): boolean {
    const settings = getSettings();
    if (!settings.enabled || !settings.context) {
      return false;
    }
    const state = readContextState(ctx.sessionManager.getBranch());
    if (!state.mirror) {
      return false;
    }
    const directory = currentFreeHandDirectory(ctx);
    if (readPrivateFile(join(directory, mirrorOwner)) === state.mirror.ownerId) {
      return false;
    }
    const parked = join(directory, `pending-${state.mirror.ownerId}.json`);
    const raw = readPrivateFile(parked);
    if (raw === undefined) {
      return false;
    }
    publishMirror(join(directory, 'context.json'), state.mirror.ownerId, raw);
    unlinkSync(parked);
    return true;
  }

  function refreshSettledMirror(ctx: ExtensionContext): void {
    const settings = getSettings();
    if (!settings.enabled || !settings.context) {
      return;
    }
    const path = join(currentFreeHandDirectory(ctx), 'context.json');
    const state = readContextState(ctx.sessionManager.getBranch());
    const raw = readBranchMirror(path, state.mirror);
    if (raw !== undefined && state.mirror) {
      const hash = hashContextFile(raw);
      if (hash !== state.handledHash && (hash !== state.mirror.hash || state.mirror.pending)) {
        // A pending disk edit survives a final response, a transient error, or a restart.
        return;
      }
    }
    const projection = ctx.sessionManager.buildSessionProjection();
    const messages = convertToLlm(visibleMessages(projection.messages, settings));
    const conversation = currentConversation(path, messages, projection.entries, state);
    writeMirror(pi, path, {
      system: currentSystem(messages, path, settings),
      messages: conversation,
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
    const messages = convertToLlm(event.messages);
    const conversation = currentConversation(path, messages, projection.entries, state);
    const system = currentSystem(messages, path, settings);
    pendingEdit = undefined;
    rejectedStatus = undefined;
    let outgoing = conversation;
    try {
      restorePendingBranchEdit(ctx);
      const raw = readBranchMirror(path, state.mirror);
      const edit =
        state.mirror && raw !== undefined
          ? readContextEdit(
              raw,
              state.mirror,
              state.handledHash,
              conversation,
              messagesAfter(projection.entries, state.branch, state.mirror.id),
              Date.now(),
            )
          : undefined;
      const next = edit?.messages ?? conversation;
      const hash = writeMirror(pi, path, { system, messages: next }, edit?.kind);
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

  pi.on('after_provider_response', (event) => {
    if (pendingEdit) {
      rejectedStatus = [400, 413, 415, 422].includes(event.status) ? event.status : undefined;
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
      writePrivateFile(acceptedPath(path, hash), JSON.stringify({ hash, messages }));
      pi.appendEntry(acceptedEntry, hash);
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
    if (rejectedStatus === undefined && !badImage) {
      return;
    }
    const reason = rejectedStatus === undefined ? 'invalid image' : `HTTP ${rejectedStatus}`;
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

  pi.on('agent_settled', (_event, ctx) => {
    pendingEdit = undefined;
    retryAcceptedContext = false;
    refreshSettledMirror(ctx);
  });
  pi.on('session_shutdown', (event, ctx) => {
    if (event.reason !== 'reload' && !ctx.sessionManager.getSessionFile()) {
      disposeFreeHandEphemeralState(ctx);
    }
  });
  pi.on('session_before_tree', (_event, ctx) => {
    preservePendingBranchEdit(ctx);
  });
  pi.on('session_tree', (_event, ctx) => {
    if (!restorePendingBranchEdit(ctx)) {
      refreshSettledMirror(ctx);
    }
  });
  pi.on('session_compact', (_event, ctx) => refreshSettledMirror(ctx));
}
