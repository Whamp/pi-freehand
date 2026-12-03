import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import type { SystemMessage } from '@earendil-works/pi-ai';
import { convertToLlm, getAgentDir } from '@earendil-works/pi-coding-agent';
import type {
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionBoundaryDraft,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';

import {
  hashContextFile,
  isAcceptedContextEdit,
  isContextMirror,
  readContextEdit,
} from './context-document.ts';
import type {
  AcceptedContextEdit,
  ContextFileEdit,
  ContextMirror,
  ConversationMessage,
} from './context-document.ts';
import { freehandMeterEntry } from './freehand-meter.ts';
import { freehandProjectEntry, renderFreeHandPrompt } from './freehand-prompt.ts';
import type { FreeHandSettings } from './freehand-settings.ts';

const mirrorEntry = 'freehand-context-mirror';
const acceptedEntry = 'freehand-context-accepted';
const rejectedEntry = 'freehand-context-rejected';

interface ContextState {
  mirror: (ContextMirror & { id: string }) | undefined;
  accepted: (AcceptedContextEdit & { id: string }) | undefined;
  rejectedHash: string | undefined;
  branch: SessionEntry[];
}

interface ContextView {
  system: SystemMessage | undefined;
  messages: ConversationMessage[];
}

/** Resolves one private mirror per Pi session, including sessions created with --no-session. */
export function freehandContextPath(ctx: ExtensionContext): string {
  const sessionId = encodeURIComponent(ctx.sessionManager.getSessionId());
  return join(getAgentDir(), 'freehand', `session-${sessionId}`, 'context.json');
}

function readContextState(branch: SessionEntry[]): ContextState {
  let mirror: ContextState['mirror'];
  let accepted: ContextState['accepted'];
  let rejectedHash: string | undefined;
  for (const entry of branch) {
    if (entry.type === 'compaction') {
      mirror = undefined;
      accepted = undefined;
      rejectedHash = undefined;
    } else if (
      entry.type === 'custom' &&
      entry.customType === mirrorEntry &&
      isContextMirror(entry.data)
    ) {
      mirror = { id: entry.id, ...entry.data };
    } else if (
      entry.type === 'custom' &&
      entry.customType === acceptedEntry &&
      isAcceptedContextEdit(entry.data)
    ) {
      accepted = { id: entry.id, ...entry.data };
      rejectedHash = undefined;
    } else if (
      entry.type === 'custom' &&
      entry.customType === rejectedEntry &&
      typeof entry.data === 'string'
    ) {
      rejectedHash = entry.data;
    }
  }
  return { mirror, accepted, rejectedHash, branch };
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

function messagesAfter(
  entries: ProjectedSessionEntry[],
  branch: SessionEntry[],
  entryId: string,
  settings: FreeHandSettings,
): ConversationMessage[] {
  // Anchoring to a branch entry survives omitted messages and native Pi context edits.
  const index = branch.findIndex((entry) => entry.id === entryId);
  const newer = new Set(branch.slice(index + 1).map((entry) => entry.id));
  return convertToLlm(
    entries.flatMap((entry) =>
      newer.has(entry.sourceEntry.id)
        ? entry.messages.filter(
            (message) =>
              message.role !== 'custom' ||
              ((settings.prompt || message.customType !== freehandProjectEntry) &&
                (settings.meter || message.customType !== freehandMeterEntry)),
          )
        : [],
    ),
  ).filter(isConversationMessage);
}

function readMirror(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function writeMirror(pi: ExtensionAPI, path: string, view: ContextView): void {
  const raw =
    JSON.stringify({ system: view.system ?? null, messages: view.messages }, null, 2) + '\n';
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, raw, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporaryPath, path);
  pi.appendEntry(mirrorEntry, { hash: hashContextFile(raw), count: view.messages.length });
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

function handledHash(state: ContextState): string | undefined {
  return state.rejectedHash ?? state.accepted?.hash;
}

/** Mirrors Pi's request conversation and commits accepted edits to the active session branch. */
export function registerFreeHandContext(
  pi: ExtensionAPI,
  getSettings: () => FreeHandSettings,
): void {
  let pendingEdit: ContextFileEdit | undefined;
  let badRequest = false;
  let retryAcceptedContext = false;

  function refreshSettledMirror(ctx: ExtensionContext, reset: boolean): void {
    const settings = getSettings();
    if (!settings.enabled || !settings.context) {
      return;
    }
    const path = freehandContextPath(ctx);
    const state = readContextState(ctx.sessionManager.getBranch());
    const raw = readMirror(path);
    if (!reset && raw !== undefined && state.mirror) {
      const hash = hashContextFile(raw);
      if (hash !== state.mirror.hash && hash !== handledHash(state)) {
        // A pending disk edit survives a final response, a transient error, or a restart.
        return;
      }
    }
    const projection = ctx.sessionManager.buildSessionProjection();
    const messages = convertToLlm(projection.messages);
    const conversation = state.accepted
      ? [
          ...state.accepted.messages,
          ...messagesAfter(projection.entries, state.branch, state.accepted.id, settings),
        ]
      : messages.filter(isConversationMessage);
    writeMirror(pi, path, {
      system: currentSystem(messages, path, settings),
      messages: conversation,
    });
  }

  pi.on('context_with_system', (event, ctx) => {
    const settings = getSettings();
    if (!settings.enabled || !settings.context) {
      return;
    }
    const path = freehandContextPath(ctx);
    const state = readContextState(ctx.sessionManager.getBranch());
    const projection = ctx.sessionManager.buildSessionProjection();
    const messages = convertToLlm(event.messages);
    const conversation = state.accepted
      ? [
          ...state.accepted.messages,
          ...messagesAfter(projection.entries, state.branch, state.accepted.id, settings),
        ]
      : messages.filter(isConversationMessage);
    const system = currentSystem(messages, path, settings);
    const raw = readMirror(path);
    badRequest = false;
    pendingEdit =
      state.mirror && raw !== undefined
        ? readContextEdit(
            raw,
            state.mirror,
            handledHash(state),
            conversation,
            messagesAfter(projection.entries, state.branch, state.mirror.id, settings),
            Date.now(),
          )
        : undefined;
    const outgoing = pendingEdit?.messages ?? conversation;
    if (!pendingEdit) {
      writeMirror(pi, path, { system, messages: outgoing });
    }
    return { messages: system ? [system, ...outgoing] : outgoing };
  });

  pi.on('after_provider_response', (event) => {
    if (pendingEdit) {
      badRequest = event.status === 400;
    }
  });

  // Pi emits this before adding the assistant message to the session. This entry
  // therefore marks the exact prefix the completed request accepted.
  pi.on('message_end', (event) => {
    if (
      pendingEdit &&
      event.message.role === 'assistant' &&
      event.message.stopReason !== 'error' &&
      event.message.stopReason !== 'aborted'
    ) {
      const { hash, messages } = pendingEdit;
      pi.appendEntry(acceptedEntry, { hash, messages });
      pendingEdit = undefined;
    }
  });

  pi.on('turn_end', (event) => {
    if (event.outcome !== 'error' || pendingEdit?.kind !== 'edited' || !badRequest) {
      return;
    }
    const entries: SessionBoundaryDraft[] = [
      ...event.entries,
      { type: 'custom', customType: rejectedEntry, data: pendingEdit.hash },
      { type: 'context_edit', targetId: event.messageEntryId, replacement: null },
      {
        type: 'custom_message',
        customType: rejectedEntry,
        content:
          '[harness] the API rejected your edited context.json (HTTP 400). The last accepted context was restored.',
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
    refreshSettledMirror(ctx, false);
  });
  pi.on('session_tree', (_event, ctx) => refreshSettledMirror(ctx, true));
  pi.on('session_compact', (_event, ctx) => refreshSettledMirror(ctx, true));
}
