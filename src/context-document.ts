import { createHash } from 'node:crypto';

import type { JsonValue, Message, SystemMessage } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

const text = Type.Object({
  type: Type.Literal('text'),
  text: Type.String(),
  textSignature: Type.Optional(Type.String()),
});
const image = Type.Object({
  type: Type.Literal('image'),
  mimeType: Type.String({ pattern: '^image/' }),
  data: Type.String({ minLength: 1 }),
});
const content = Type.Array(Type.Union([text, image]));
const thinking = Type.Object({
  type: Type.Literal('thinking'),
  thinking: Type.String(),
  thinkingSignature: Type.Optional(Type.String()),
  redacted: Type.Optional(Type.Boolean()),
});
const toolCall = Type.Object({
  type: Type.Literal('toolCall'),
  id: Type.String(),
  name: Type.String(),
  // JSON.parse has already restricted every argument value to JSON.
  arguments: Type.Record(Type.String(), Type.Unsafe<JsonValue>({})),
  thoughtSignature: Type.Optional(Type.String()),
  namespace: Type.Optional(Type.String()),
});
const usageCounts = {
  input: Type.Number(),
  output: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
};
const usage = Type.Object({
  ...usageCounts,
  totalTokens: Type.Number(),
  cost: Type.Object({ ...usageCounts, total: Type.Number() }),
});
const messagesSchema = Type.Array(
  Type.Union([
    Type.Object({
      role: Type.Literal('user'),
      content: Type.Union([Type.String(), content]),
      timestamp: Type.Number(),
    }),
    Type.Object({
      role: Type.Literal('assistant'),
      content: Type.Array(Type.Union([text, thinking, toolCall])),
      api: Type.String(),
      provider: Type.String(),
      model: Type.String(),
      stopReason: Type.Union([
        Type.Literal('stop'),
        Type.Literal('toolUse'),
        Type.Literal('length'),
        Type.Literal('deferred'),
      ]),
      usage,
      timestamp: Type.Number(),
    }),
    Type.Object({
      role: Type.Literal('toolResult'),
      content,
      toolCallId: Type.String(),
      toolName: Type.String(),
      isError: Type.Boolean(),
      timestamp: Type.Number(),
    }),
  ]),
);

const documentSchema = Type.Object({ messages: messagesSchema });
const contextEditSchema = Type.Object({ hash: Type.String(), messages: messagesSchema });
const contextMirrorSchema = Type.Object({
  ownerId: Type.String({ pattern: '^[a-f0-9-]{36}$' }),
  hash: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  count: Type.Integer({ minimum: 0 }),
  pending: Type.Optional(Type.Union([Type.Literal('edited'), Type.Literal('malformed')])),
});

/** The conversation roles Pi can send without changing its system prompt or tool declarations. */
export type ConversationMessage = Exclude<Message, SystemMessage>;

/** The hash and message count of the last context file written by the extension. */
export type ContextMirror = Type.Static<typeof contextMirrorSchema>;

/** The model-visible prefix accepted by the provider and saved in the session. */
export interface AcceptedContextEdit {
  hash: string;
  messages: ConversationMessage[];
}

/** A file edit and the conversation to send while the provider validates it. */
export interface ContextFileEdit extends AcceptedContextEdit {
  kind: 'edited' | 'malformed';
}

/** Identifies exact file contents, including whitespace edits. */
export function hashContextFile(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Validates the last mirror metadata restored from the Pi session. */
export function isContextMirror(value: unknown): value is ContextMirror {
  return Check(contextMirrorSchema, value);
}

/** Validates an accepted edit restored from the Pi session. */
export function isAcceptedContextEdit(value: unknown): value is AcceptedContextEdit {
  return Check(contextEditSchema, value);
}

/** Parses the editable conversation, returning no messages for malformed JSON or invalid content. */
export function parseContextMessages(raw: string): ConversationMessage[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  return Check(documentSchema, value) ? value.messages : undefined;
}

/** Appends the live tail to an edited prefix, or retains the unedited conversation on bad JSON. */
export function readContextEdit(
  raw: string,
  mirror: ContextMirror,
  handledHash: string | undefined,
  conversation: ConversationMessage[],
  tail: ConversationMessage[],
  timestamp: number,
  noteIndex = tail.length,
): ContextFileEdit | undefined {
  const hash = hashContextFile(raw);
  if (hash === handledHash || (hash === mirror.hash && !mirror.pending)) {
    return undefined;
  }

  const messages = parseContextMessages(raw);
  if (!messages) {
    return {
      kind: 'malformed',
      hash,
      messages: [
        ...conversation,
        {
          role: 'user',
          content:
            '[harness] context.json could not be loaded. The previous context is used. Expected an object with a messages array of valid Pi conversation messages.',
          timestamp,
        },
      ],
    };
  }

  if (hash === mirror.hash && mirror.pending) {
    // The last request never finished. Keep its edit and note for the retry.
    return { kind: mirror.pending, hash, messages: [...messages, ...tail] };
  }

  const kept = tail.length > 0 ? `; kept ${tail.length} newer items after the edit` : '';
  return {
    kind: 'edited',
    hash,
    messages: [
      ...messages,
      ...tail.slice(0, noteIndex),
      {
        role: 'user',
        content: `[harness] loaded your edited context.json (${mirror.count} -> ${messages.length} items${kept}).`,
        timestamp,
      },
      ...tail.slice(noteIndex),
    ],
  };
}
