import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

import type { AssistantMessage } from '@earendil-works/pi-ai';
import { buildSessionProjection } from '@earendil-works/pi-coding-agent';
import type {
  CustomEntryDraft,
  CustomMessageEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

import {
  contextFileMessages,
  diffContextFile,
  freehandContextAddition,
  parseContextFile,
} from './context-document.ts';
import {
  currentFreeHandDirectory,
  disposeFreeHandEphemeralState,
  freehandSessionDirectory,
  localFreeHandBranch,
} from './freehand-settings.ts';
import type { FreeHandSettings } from './freehand-settings.ts';

const pendingEntry = 'freehand-context-pending-v4';
const legacyPendingEntry = 'freehand-context-pending-v3';
const resolvedEntry = 'freehand-context-resolved';
const resolvedAdoption: CustomEntryDraft = { type: 'custom', customType: resolvedEntry };

interface ProviderResponseEvidence {
  status?: number;
  invalid?: boolean;
}

const rejectedStatuses = [400, 413, 415, 422];
const bedrockFailure = Type.Object({
  type: Type.Literal('bedrock_response_failure'),
  details: Type.Object({ status: Type.Number() }),
});
const invalidRequestCode = Type.Union([
  Type.Literal('invalid_request_error'),
  Type.Literal('invalid_request'),
  Type.Literal('invalid_prompt'),
  Type.Literal('invalid_image'),
  Type.Literal('context_length_exceeded'),
]);
const anthropicStreamError = Type.Object({
  type: Type.Literal('error'),
  error: Type.Object({ type: Type.Literal('invalid_request_error') }),
});
const invalidStreamEvent = Type.Union([
  Type.Object({ validationException: Type.Object({}) }),
  anthropicStreamError,
  Type.Object({ type: Type.Literal('error'), code: invalidRequestCode }),
  Type.Object({ type: Type.Literal('error'), error: Type.Object({ code: invalidRequestCode }) }),
  Type.Object({
    type: Type.Literal('response.failed'),
    response: Type.Object({ error: Type.Object({ code: invalidRequestCode }) }),
  }),
]);

/** Resolves the private context file for a persisted or ephemeral Pi session. */
export function freehandContextPath(sessionId: string, sessionFile?: string): string {
  return join(freehandSessionDirectory(sessionId, sessionFile), 'context.json');
}

function readPrivateFile(path: string): string | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info) {
    if (!info.isFile()) {
      throw new Error(`FreeHand state path must be a regular file: ${path}`);
    }
    return readFileSync(path, 'utf8');
  }
}

function writePrivateFile(path: string, raw: string): void {
  const directory = mkdtempSync(`${dirname(path)}${sep}`);
  try {
    const temporary = join(directory, 'content');
    writeFileSync(temporary, raw, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

function contextJson(leafId: string, messages: ReturnType<typeof contextFileMessages>): string {
  const items = messages.map(({ id, role, content }) => ({ id, role, content }));
  return JSON.stringify({ leafId, messages: items }, null, 2) + '\n';
}

function readContextChange(ctx: ExtensionContext) {
  const raw = readPrivateFile(join(currentFreeHandDirectory(ctx), 'context.json'));
  if (raw === undefined) {
    return;
  }
  const edited = parseContextFile(raw);
  if (!edited) {
    return { kind: 'malformed' } as const;
  }
  // Keep the snapshot with its provenance in one atomic file replacement.
  const branch = ctx.sessionManager.getBranch();
  const { leafId } = edited;
  if (!branch.some(({ id }) => id === leafId)) {
    return;
  }
  const baseline = contextFileMessages(buildSessionProjection(branch, leafId).entries);
  if (raw !== contextJson(leafId, baseline)) {
    return { kind: 'edited', baseline, messages: edited.messages } as const;
  }
}

/** Identifies FreeHand's model-visible status notes in Pi's native context. */
export const freehandContextNote = 'freehand-context-note';

function contextNote(content: string): CustomMessageEntryDraft {
  return { type: 'custom_message', customType: freehandContextNote, content, display: false };
}

function pendingAdoption(branch: SessionEntry[]) {
  const marker = branch.findLast(
    (entry) =>
      entry.type === 'custom' &&
      [pendingEntry, legacyPendingEntry, resolvedEntry].includes(entry.customType),
  );
  if (
    marker?.type !== 'custom' ||
    // Stryker disable next-line ConditionalExpression: Native resolution markers carry no data and also fail the pending data schema.
    marker.customType === resolvedEntry ||
    !Check(Type.Array(Type.String()), marker.data)
  ) {
    return;
  }
  const changes: Array<Extract<SessionEntry, { type: 'context_edit' | 'custom_message' }>> = [];
  const start = branch.indexOf(marker) + 1;
  // Pi persists each draft separately. Own only the contiguous prefix of this batch.
  for (const [offset, expected] of marker.data.entries()) {
    const entry = branch[start + offset];
    if (
      entry?.type !== 'context_edit' &&
      !(entry?.type === 'custom_message' && entry.customType === freehandContextAddition)
    ) {
      break;
    }
    // v3 stored hashes. Its count and the native draft types locate the same prefix.
    const target = entry.type === 'context_edit' ? entry.targetId : entry.customType;
    if (marker.customType === pendingEntry && target !== expected) {
      break;
    }
    changes.push(entry);
  }
  if (changes.length > 0) {
    return { previousLeaf: marker.parentId, changes };
  }
}

function restoreContextEdit(
  branch: SessionEntry[],
  adoption: NonNullable<ReturnType<typeof pendingAdoption>>,
): SessionBoundaryDraft[] {
  const original = new Map(
    contextFileMessages(buildSessionProjection(branch, adoption.previousLeaf).entries).map(
      ({ id, content }) => [id, content],
    ),
  );
  return adoption.changes.map((entry) => {
    const targetId = entry.type === 'context_edit' ? entry.targetId : entry.id;
    const content = original.get(targetId);
    return { type: 'context_edit', targetId, replacement: content ? { content } : null };
  });
}

function isTerminalRejection(message: string): boolean {
  // Some gateways reject an input image after opening the HTTP stream.
  if (
    /\binput_image image_url (?:normalization error|unsupported image format)\b|\binvalid_image(?:_[a-z]+)?\b/i.test(
      message,
    )
  ) {
    return true;
  }
  // Pi's Anthropic transport throws SSE error frames before dispatching the stream hook.
  let error: unknown;
  try {
    error = JSON.parse(message);
  } catch /* Stryker disable next-line BlockStatement: Invalid JSON leaves error undefined, which the Anthropic envelope rejects. */ {
    return false;
  }
  return Check(anthropicStreamError, error);
}

/** Connects the editable context file to Pi's session projection and native turn drafts. */
export function registerFreeHandContext(pi: ExtensionAPI, getSettings: () => FreeHandSettings) {
  let fileHandled = false;
  let response: ProviderResponseEvidence = {};
  let retry: boolean;
  let pending: ReturnType<typeof pendingAdoption>;

  function contextEnabled(): boolean {
    const settings = getSettings();
    return settings.enabled && settings.context;
  }

  function publishContext(ctx: ExtensionContext, refresh = false): void {
    if (!contextEnabled() || (!refresh && readContextChange(ctx))) {
      return;
    }
    // SAFETY: A locally active branch already has its activation and settings entries.
    const leaf = ctx.sessionManager.getLeafId() as string;
    const directory = currentFreeHandDirectory(ctx);
    const messages = contextFileMessages(ctx.sessionManager.buildSessionProjection().entries);
    writePrivateFile(join(directory, 'context.json'), contextJson(leaf, messages));
  }

  pi.on('session_start', (_event, ctx) => publishContext(ctx));
  pi.on('session_tree', ({ oldLeafId, newLeafId }, ctx) => {
    if (oldLeafId !== newLeafId) {
      publishContext(ctx);
    }
  });
  pi.on('session_compact', (_event, ctx) => publishContext(ctx));
  pi.on('session_shutdown', (event, ctx) => {
    if (event.reason !== 'reload' && !ctx.sessionManager.getSessionFile()) {
      disposeFreeHandEphemeralState(ctx);
    }
  });

  pi.on('turn_start', (_event, ctx) => {
    retry = false;
    pending = pendingAdoption(localFreeHandBranch(ctx.sessionManager));
    response = {};
    publishContext(ctx, fileHandled);
    fileHandled = false;
  });

  pi.on('after_provider_response', ({ status }) => {
    response = { status };
  });
  pi.on('provider_stream_event', ({ data }) => {
    // Stryker disable next-line ConditionalExpression: Checking frames with no pending adoption can only set unused evidence.
    if (pending) {
      response.invalid ||= Check(invalidStreamEvent, data);
    }
  });

  pi.on('turn_end', (event, ctx) => {
    const entries = [...event.entries];
    if (event.outcome === 'error' && pending) {
      // SAFETY: Pi dispatches turn_end only for the assistant response.
      const assistant = event.message as AssistantMessage;
      const failure = assistant.diagnostics?.find((entry) => Check(bedrockFailure, entry));
      const status = failure?.details.status ?? response.status;
      // Stryker disable next-line StringLiteral: Both fallback strings fail the terminal image pattern and JSON envelope check.
      const errorMessage = assistant.errorMessage ?? '';
      const reason = rejectedStatuses.some((rejected) => rejected === status)
        ? `HTTP ${status}`
        : (status === undefined || status < 300) &&
            (response.invalid || isTerminalRejection(errorMessage))
          ? 'invalid request'
          : undefined;
      if (reason) {
        entries.push(
          ...restoreContextEdit(ctx.sessionManager.getBranch(), pending),
          { type: 'context_edit', targetId: event.messageEntryId, replacement: null },
          resolvedAdoption,
          contextNote(
            `[harness] the API rejected your edited context.json (${reason}). Restored the previous context.`,
          ),
        );
        retry = true;
        return { entries };
      }
    }
    if (event.outcome !== 'completed' && (pending || event.outcome !== 'error')) {
      return;
    }
    if (pending) {
      entries.push(resolvedAdoption);
    }
    const change = contextEnabled() ? readContextChange(ctx) : undefined;
    if (change) {
      fileHandled = true;
      if (change.kind === 'malformed') {
        entries.push(contextNote('[harness] ignored malformed context.json.'));
      } else {
        const current = contextFileMessages(event.context.contextEntries);
        const { changes, skipped } = diffContextFile(change.baseline, current, change.messages);
        if (changes.length > 0) {
          entries.push(
            {
              type: 'custom',
              customType: pendingEntry,
              data: changes.map((draft) =>
                draft.type === 'context_edit' ? draft.targetId : draft.customType,
              ),
            },
            ...changes,
            contextNote(
              `[harness] loaded your edited context.json (${change.baseline.length} -> ${change.messages.length} items).`,
            ),
          );
        }
        if (skipped) {
          entries.push(
            contextNote(
              '[harness] skipped unsupported context.json edits. Keep entry IDs, roles and order. Append new user messages at the end.',
            ),
          );
        }
      }
    }
    return { entries };
  });

  pi.on('agent_before_settle', () => {
    if (retry) {
      return { continue: true };
    }
  });
  pi.on('agent_settled', (_event, ctx) => {
    publishContext(ctx, fileHandled);
    fileHandled = false;
  });
  function deferWhilePending(ctx: ExtensionContext, action: string, leaf?: string) {
    const branch = ctx.sessionManager.getBranch(leaf);
    if (pendingAdoption(localFreeHandBranch(ctx.sessionManager, branch))) {
      ctx.ui.notify(
        `FreeHand's latest context edit has not been accepted yet. Send a prompt before ${action}.`,
        'warning',
      );
      return { cancel: true };
    }
  }

  pi.on('session_before_fork', ({ entryId, position }, ctx) => {
    const leaf = position === 'at' ? entryId : ctx.sessionManager.getEntry(entryId)?.parentId;
    if (leaf) {
      return deferWhilePending(ctx, 'forking', leaf);
    }
  });
  function deferUnadoptedSave(ctx: ExtensionContext) {
    if (contextEnabled() && readContextChange(ctx)) {
      ctx.ui.notify(
        'FreeHand has a saved context.json change. Send a prompt to adopt it, or undo the save to discard it.',
        'warning',
      );
      return { cancel: true };
    }
  }

  pi.on('session_before_tree', ({ preparation }, ctx) => {
    // Selecting a user or custom message immediately after the current leaf
    // opens its text in the editor without leaving the current branch.
    const target = ctx.sessionManager.getEntry(preparation.targetId);
    const opensDraft =
      // Stryker disable next-line OptionalChaining: Pi rejects a missing target before emitting session_before_tree.
      target?.parentId === preparation.oldLeafId &&
      (target.type === 'custom_message' ||
        (target.type === 'message' && target.message.role === 'user'));
    const unsaved = opensDraft ? undefined : deferUnadoptedSave(ctx);
    if (unsaved) {
      return unsaved;
    }
    if (preparation.userWantsSummary) {
      return deferWhilePending(ctx, 'summarizing this branch');
    }
  });
  pi.on('session_before_compact', ({ reason }, ctx) => {
    const settings = getSettings();
    if (reason !== 'manual' && settings.enabled && settings.compaction) {
      return { cancel: true };
    }
    return deferUnadoptedSave(ctx) ?? deferWhilePending(ctx, 'compacting');
  });
  return publishContext;
}
