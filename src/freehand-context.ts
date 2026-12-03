import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { buildSessionProjection } from '@earendil-works/pi-coding-agent';
import type {
  CustomMessageEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

import { contextFileMessages, diffContextFile, parseContextFile } from './context-document.ts';
import {
  currentFreeHandDirectory,
  disposeFreeHandEphemeralState,
  freehandSessionDirectory,
  localFreeHandBranch,
} from './freehand-settings.ts';
import type { FreeHandSettings } from './freehand-settings.ts';

const pendingEntry = 'freehand-context-pending-v3';
const resolvedEntry = 'freehand-context-resolved';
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
  Type.Object({ validationException: Type.Object({ message: Type.Optional(Type.String()) }) }),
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
  const directory = mkdtempSync(join(dirname(path), '.write-'));
  try {
    const temporary = join(directory, 'content');
    writeFileSync(temporary, raw, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

function contextJson(leafId: string, messages: ReturnType<typeof contextFileMessages>): string {
  const items = messages.map(({ id, role, content }) => ({ id, role, content }));
  return JSON.stringify({ leafId, messages: items }, null, 2) + '\n';
}

function contextHash(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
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
  if (contextHash(raw) !== contextHash(contextJson(leafId, baseline))) {
    return { kind: 'edited', baseline, messages: edited.messages } as const;
  }
}

/** Identifies FreeHand's model-visible status notes in Pi's native context. */
export const freehandContextNote = 'freehand-context-note';

function contextNote(content: string): CustomMessageEntryDraft {
  return { type: 'custom_message', customType: freehandContextNote, content, display: false };
}

function contextDraftHash(entry: SessionBoundaryDraft | SessionEntry): string | undefined {
  if (entry.type === 'context_edit') {
    return contextHash(JSON.stringify([entry.type, entry.targetId, entry.replacement]));
  }
  if (entry.type === 'custom_message') {
    return contextHash(
      JSON.stringify([entry.type, entry.customType, entry.content, entry.display]),
    );
  }
}

function pendingAdoption(branch: SessionEntry[]) {
  const index = branch.findLastIndex(
    (entry) => entry.type === 'custom' && [pendingEntry, resolvedEntry].includes(entry.customType),
  );
  const marker = branch[index];
  if (
    marker?.type !== 'custom' ||
    marker.customType !== pendingEntry ||
    !Check(Type.Array(Type.String()), marker.data)
  ) {
    return;
  }
  const changes: SessionEntry[] = [];
  // Pi persists each draft independently. A partial branch can only own a matching prefix.
  for (const [offset, hash] of marker.data.entries()) {
    const entry = branch[index + 1 + offset];
    if (!entry || contextDraftHash(entry) !== hash) {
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
  drafts: SessionBoundaryDraft[],
): SessionBoundaryDraft[] {
  const original = new Map(
    contextFileMessages(buildSessionProjection(branch, adoption.previousLeaf).entries).map(
      ({ id, content }) => [id, content],
    ),
  );
  const laterDrafts = new Set(
    drafts.filter((draft) => draft.type === 'context_edit').map(({ targetId }) => targetId),
  );
  const latest = new Map(
    branch
      .filter((entry) => entry.type === 'context_edit')
      .map((entry) => [entry.targetId, entry.id]),
  );
  return adoption.changes.flatMap((entry): SessionBoundaryDraft[] => {
    if (entry.type === 'custom_message' && !latest.has(entry.id) && !laterDrafts.has(entry.id)) {
      return [{ type: 'context_edit', targetId: entry.id, replacement: null }];
    }
    if (
      entry.type === 'context_edit' &&
      latest.get(entry.targetId) === entry.id &&
      !laterDrafts.has(entry.targetId)
    ) {
      const content = original.get(entry.targetId);
      return [
        {
          type: 'context_edit',
          targetId: entry.targetId,
          replacement: content ? { content } : null,
        },
      ];
    }
    return [];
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
  } catch (cause) {
    if (cause instanceof SyntaxError) {
      return false;
    }
    throw cause;
  }
  return Check(anthropicStreamError, error);
}

/** Connects the editable context file to Pi's session projection and native turn drafts. */
export function registerFreeHandContext(pi: ExtensionAPI, getSettings: () => FreeHandSettings) {
  let fileHandled = false;
  let responseStatus: number | undefined;
  let invalidStream = false;
  let retry = false;

  function contextEnabled(): boolean {
    const settings = getSettings();
    return settings.enabled && settings.context;
  }

  function publishContext(ctx: ExtensionContext, refresh = false): void {
    if (!contextEnabled() || (!refresh && readContextChange(ctx))) {
      return;
    }
    const leaf = ctx.sessionManager.getLeafId();
    if (leaf === null) {
      return;
    }
    const directory = currentFreeHandDirectory(ctx);
    const messages = contextFileMessages(ctx.sessionManager.buildSessionProjection().entries);
    writePrivateFile(join(directory, 'context.json'), contextJson(leaf, messages));
  }

  pi.on('session_start', (_event, ctx) => publishContext(ctx));
  pi.on('session_tree', ({ oldLeafId, newLeafId }, ctx) => {
    if (oldLeafId !== newLeafId) {
      publishContext(ctx, true);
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
    responseStatus = undefined;
    invalidStream = false;
    publishContext(ctx, fileHandled);
    fileHandled = false;
  });

  pi.on('after_provider_response', ({ status }) => {
    responseStatus = status;
    invalidStream = false;
  });
  pi.on('provider_stream_event', ({ data }) => {
    invalidStream ||= Check(invalidStreamEvent, data);
  });

  pi.on('turn_end', (event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const pending = pendingAdoption(localFreeHandBranch(ctx.sessionManager, branch));
    const entries = [...event.entries];
    if (event.outcome === 'error' && pending && event.message.role === 'assistant') {
      const failure = event.message.diagnostics?.find((entry) => Check(bedrockFailure, entry));
      const status = failure?.details.status ?? responseStatus;
      const reason =
        status !== undefined && rejectedStatuses.includes(status)
          ? `HTTP ${status}`
          : (status ?? 200) < 300 &&
              (invalidStream || isTerminalRejection(event.message.errorMessage ?? ''))
            ? 'invalid request'
            : undefined;
      if (reason) {
        entries.push(
          ...restoreContextEdit(branch, pending, entries),
          { type: 'context_edit', targetId: event.messageEntryId, replacement: null },
          { type: 'custom', customType: resolvedEntry },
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
      entries.push({ type: 'custom', customType: resolvedEntry });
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
            { type: 'custom', customType: pendingEntry, data: changes.map(contextDraftHash) },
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
      retry = false;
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
  function deferWhileUnsaved(ctx: ExtensionContext) {
    if (contextEnabled() && readContextChange(ctx)) {
      ctx.ui.notify(
        'FreeHand has a saved context.json change. Send a prompt to adopt it, or undo the save to discard it.',
        'warning',
      );
      return { cancel: true };
    }
  }

  pi.on('session_before_tree', ({ preparation }, ctx) => {
    const unsaved = deferWhileUnsaved(ctx);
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
    return deferWhileUnsaved(ctx) ?? deferWhilePending(ctx, 'compacting');
  });
  return publishContext;
}
