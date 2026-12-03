import { isDeepStrictEqual } from 'node:util';

import type { AssistantMessage, ImageContent, TextContent } from '@earendil-works/pi-ai';
import { convertToLlm } from '@earendil-works/pi-coding-agent';
import type {
  ContextEditEntryDraft,
  CustomMessageEntryDraft,
  ContextEditableContent,
  ProjectedSessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

/** Identifies new user messages added through the context file. */
export const freehandContextAddition = 'freehand-context-addition';

const textPart = Type.Object({ type: Type.Literal('text'), text: Type.String() });
const imagePart = Type.Object({
  type: Type.Literal('image'),
  mimeType: Type.String({ pattern: '^image/(png|jpeg|gif|webp)$' }),
  data: Type.String({ minLength: 1 }),
});
const document = Type.Object({
  leafId: Type.String(),
  messages: Type.Array(
    Type.Object({
      id: Type.Optional(Type.String()),
      role: Type.String(),
      content: Type.Array(Type.Object({ type: Type.String() })),
    }),
  ),
});
type FileMessage = Type.Static<typeof document>['messages'][number];

interface ProjectedMessage {
  id: string;
  role: string;
  content: Exclude<ContextEditableContent, string>;
  editable: boolean;
}

/** A single projection of Pi's visible conversation, retaining source entry IDs. */
export function contextFileMessages(entries: ProjectedSessionEntry[]): ProjectedMessage[] {
  return entries.flatMap(({ sourceEntry, messages }) =>
    messages.flatMap((message) => {
      const [visible] = convertToLlm([message]);
      if (!visible || visible.role === 'system') {
        return [];
      }
      const content = Array.isArray(visible.content)
        ? visible.content
        : [{ type: 'text', text: visible.content } satisfies TextContent];
      const editable =
        sourceEntry.type === 'custom_message' ||
        ['user', 'assistant', 'toolResult'].includes(message.role);
      return [{ id: sourceEntry.id, role: message.role, content, editable }];
    }),
  );
}

/** Reads JSON written by the editor. Schema mismatches and duplicate IDs are malformed edits. */
export function parseContextFile(raw: string): Type.Static<typeof document> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch /* Stryker disable next-line BlockStatement: A failed parse leaves value undefined, which the schema also rejects. */ {
    return undefined;
  }
  if (!Check(document, value)) {
    return undefined;
  }
  const ids = value.messages.flatMap(({ id }) => (id === undefined ? [] : [id]));
  return new Set(ids).size === ids.length ? value : undefined;
}

function textAndImage(
  part: FileMessage['content'][number],
): TextContent | ImageContent | undefined {
  if (Check(textPart, part)) {
    return { type: 'text', text: part.text };
  }
  if (Check(imagePart, part) && Buffer.from(part.data, 'base64').toString('base64') === part.data) {
    return { type: 'image', mimeType: part.mimeType, data: part.data };
  }
}

function newContextMessage(content: FileMessage['content']): CustomMessageEntryDraft | undefined {
  const parts = content.map(textAndImage);
  if (parts.every((part) => part !== undefined)) {
    return {
      type: 'custom_message',
      customType: freehandContextAddition,
      content: parts,
      display: false,
    };
  }
}

function equalFileContent(
  original: ProjectedMessage['content'],
  saved: FileMessage['content'],
): boolean {
  const normalized: unknown = JSON.parse(JSON.stringify(original));
  return isDeepStrictEqual(normalized, saved);
}

function replacementContent(original: ProjectedMessage, edited: FileMessage) {
  if (original.role !== 'assistant') {
    const parts = edited.content.map(textAndImage);
    return parts.every((part) => part !== undefined) ? parts : undefined;
  }

  const content: AssistantMessage['content'] = [];
  // Match the saved JSON representation. Provider fields set to undefined are omitted.
  // SAFETY: The assistant role in Pi's native transcript has text, tool calls, and reasoning.
  const providerParts = original.content as AssistantMessage['content'];
  const originalParts: unknown[] = [];
  for (const block of providerParts) {
    const normalized: unknown = JSON.parse(JSON.stringify(block));
    originalParts.push(normalized);
  }
  let trustedThrough = -1;
  for (const part of edited.content) {
    // Replay each original provider block at most once and in its original order.
    const index = originalParts.findIndex(
      (block, position) => position > trustedThrough && isDeepStrictEqual(block, part),
    );
    const trusted = providerParts[index];
    if (trusted) {
      trustedThrough = index;
      content.push(trusted);
    } else if (Check(textPart, part)) {
      content.push({ type: 'text', text: part.text });
    } else {
      return undefined;
    }
  }
  return content;
}

/** Translates file differences into native edits to entries that are still visible. */
export function diffContextFile(
  baseline: ProjectedMessage[],
  current: ProjectedMessage[],
  edited: FileMessage[],
) {
  const originalIds = new Set<string | undefined>(baseline.map(({ id }) => id));
  const requested = new Map(edited.map((item) => [item.id, item]));
  const actual = new Map(current.map((item) => [item.id, item]));
  const retainedOrder = baseline.filter(({ id }) => requested.has(id)).map(({ id }) => id);
  const requestedOrder = edited.map(({ id }) => id).filter((id) => originalIds.has(id));
  const additions: CustomMessageEntryDraft[] = [];
  const lastExisting = edited.findLastIndex(({ id }) => id !== undefined);
  let ambiguousDeletion = false;
  for (const [index, item] of edited.entries()) {
    if (originalIds.has(item.id)) {
      continue;
    }
    const addition =
      index > lastExisting && item.role === 'user' ? newContextMessage(item.content) : undefined;
    if (addition) {
      additions.push(addition);
    } else {
      ambiguousDeletion = true;
    }
  }
  const changes: ContextEditEntryDraft[] = [];
  let skipped = ambiguousDeletion || !isDeepStrictEqual(retainedOrder, requestedOrder);
  for (const item of baseline) {
    const updated = requested.get(item.id);
    if (!updated && ambiguousDeletion) {
      continue;
    }
    if (updated?.role === item.role && equalFileContent(item.content, updated.content)) {
      continue;
    }
    const visible = actual.get(item.id);
    if (
      !visible ||
      !visible.editable ||
      (updated && updated.role !== visible.role) ||
      !isDeepStrictEqual(item.content, visible.content)
    ) {
      skipped = true;
      continue;
    }
    const content = updated && replacementContent(visible, updated);
    if (updated && !content) {
      skipped = true;
      continue;
    }
    if (!isDeepStrictEqual(content, visible.content)) {
      const edit: ContextEditEntryDraft = {
        type: 'context_edit',
        targetId: item.id,
        replacement: content ? { content } : null,
      };
      changes.push(edit);
    }
  }

  return { changes: [...changes, ...additions], skipped };
}
