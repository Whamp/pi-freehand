import { describe, expect, it } from 'vitest';

import {
  hashContextFile,
  isAcceptedContextEdit,
  isContextMirror,
  readContextEdit,
} from './context-document.ts';
import type { ConversationMessage } from './context-document.ts';

const request = {
  role: 'user',
  content: 'Read the file',
  timestamp: 1,
} satisfies ConversationMessage;
const oldOutput = {
  role: 'toolResult',
  toolCallId: 'read-1',
  toolName: 'bash',
  content: [{ type: 'text', text: 'Large output' }],
  isError: false,
  timestamp: 2,
} satisfies ConversationMessage;
const laterRequest = {
  role: 'user',
  content: 'Run the changed version',
  timestamp: 3,
} satisfies ConversationMessage;
const original = JSON.stringify({ messages: [request, oldOutput] });
const mirror = {
  ownerId: '266424ef-d0f2-4b20-af61-6cf6460c93dd',
  hash: hashContextFile(original),
  count: 2,
};
const conversation = [request, oldOutput, laterRequest];
const now = 4;

describe('readContextEdit', () => {
  it('recognizes the exact bytes of an unchanged mirror and a handled edit', () => {
    expect(readContextEdit(original, mirror, undefined, conversation, [], now)).toBeUndefined();
    const edited = JSON.stringify({ messages: [request] });
    expect(
      readContextEdit(edited, mirror, hashContextFile(edited), conversation, [], now),
    ).toBeUndefined();
    expect(hashContextFile('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('keeps only the edited prefix and newer messages in that order', () => {
    const revised = { ...request, content: 'Keep the answer concise' };
    const edited = JSON.stringify({ messages: [revised] });
    const result = readContextEdit(edited, mirror, undefined, conversation, [laterRequest], now);
    expect(result).toEqual({
      kind: 'edited',
      hash: hashContextFile(edited),
      messages: [
        revised,
        laterRequest,
        {
          role: 'user',
          content:
            '[harness] loaded your edited context.json (2 -> 1 items; kept 1 newer items after the edit).',
          timestamp: now,
        },
      ],
    });
  });

  it('retries an unaccepted mirror without duplicating the adoption note', () => {
    const written = JSON.stringify({ messages: [request] });
    const pending = {
      ...mirror,
      hash: hashContextFile(written),
      count: 1,
      pending: 'edited',
    } as const;
    expect(readContextEdit(written, pending, undefined, conversation, [laterRequest], now)).toEqual(
      { kind: 'edited', hash: pending.hash, messages: [request, laterRequest] },
    );
    expect(readContextEdit(written, pending, pending.hash, conversation, [], now)).toBeUndefined();
  });

  it('uses a fresh external edit in place of an unfinished candidate', () => {
    const candidate = JSON.stringify({ messages: [request] });
    const revised = JSON.stringify({ messages: [laterRequest] });
    const pending = { ...mirror, hash: hashContextFile(candidate), pending: 'edited' } as const;
    const result = readContextEdit(revised, pending, undefined, conversation, [], now);
    expect(result?.messages[0]).toEqual(laterRequest);
    expect(result?.messages[1]?.content).toContain('loaded your edited context.json');
  });

  it('supports removing the full prefix and reordering messages', () => {
    const empty = readContextEdit('{"messages":[]}', mirror, undefined, conversation, [], now);
    expect(empty?.messages).toEqual([
      {
        role: 'user',
        content: '[harness] loaded your edited context.json (2 -> 0 items).',
        timestamp: now,
      },
    ]);
    const reordered = JSON.stringify({ messages: [laterRequest, request] });
    expect(
      readContextEdit(reordered, mirror, undefined, conversation, [], now)?.messages.slice(0, 2),
    ).toEqual([laterRequest, request]);
  });

  it('accepts image parts and keeps stored assistant metadata intact', () => {
    const pictured = {
      ...request,
      content: [
        { type: 'text', text: 'See the image' },
        { type: 'image', data: 'eA==', mimeType: 'image/png' },
      ],
    } satisfies ConversationMessage;
    const assistant = {
      role: 'assistant',
      api: 'openai-responses',
      provider: 'openai',
      model: 'fixture',
      stopReason: 'toolUse',
      usage: {
        input: 5,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 7,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: [
        { type: 'thinking', thinking: 'Inspect', thinkingSignature: 'opaque', redacted: false },
        { type: 'text', text: 'Checking', textSignature: 'opaque' },
        {
          type: 'toolCall',
          id: 'read-1',
          name: 'bash',
          arguments: { command: 'ls' },
          thoughtSignature: 'opaque',
        },
      ],
      responseId: 'opaque',
      timestamp: 2,
    } satisfies ConversationMessage;
    const input = JSON.stringify({
      system: { content: 'Ignored change' },
      messages: [pictured, assistant, oldOutput],
    });
    expect(
      readContextEdit(input, mirror, undefined, conversation, [], now)?.messages.slice(0, 3),
    ).toEqual([pictured, assistant, oldOutput]);
  });

  it.each([
    {
      stopReason: 'length',
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      valid: true,
    },
    {
      stopReason: 'deferred',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      valid: true,
    },
    {
      stopReason: 'stop',
      usage: {
        input: 'wrong',
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      valid: false,
    },
    {
      stopReason: 'stop',
      usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: {} },
      valid: false,
    },
  ])(
    'validates stored assistant usage and the $stopReason stop reason',
    ({ stopReason, usage, valid }) => {
      const message = {
        role: 'assistant',
        api: 'openai-responses',
        provider: 'openai',
        model: 'fixture',
        content: [],
        stopReason,
        usage,
        timestamp: 1,
      };
      const result = readContextEdit(
        JSON.stringify({ messages: [message] }),
        mirror,
        undefined,
        conversation,
        [],
        now,
      );
      expect(result?.kind).toBe(valid ? 'edited' : 'malformed');
      if (valid) {
        expect(result?.messages[0]).toEqual(message);
      }
    },
  );

  it.each([
    { type: 'thinking', thinking: false },
    { type: 'thinking', thinking: 'Plan', redacted: 'yes' },
    { type: 'thinking', thinking: 'Plan', thinkingSignature: 42 },
    { type: 'toolCall', id: 'one', name: 'bash', arguments: null },
    { type: 'toolCall', id: 'one', name: 'bash', arguments: {}, namespace: true },
    { type: 'text', text: 5 },
    { type: 'unsupported', text: 'Not a recognized block' },
  ])('rejects invalid assistant blocks in an edited file (%j)', (block) => {
    const edited = JSON.stringify({
      messages: [
        {
          role: 'assistant',
          api: 'openai-responses',
          provider: 'openai',
          model: 'fixture',
          content: [block],
          stopReason: 'stop',
          timestamp: 1,
          usage: {
            input: 1,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 3,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      ],
    });
    const result = readContextEdit(edited, mirror, undefined, conversation, [laterRequest], now);
    expect(result?.kind).toBe('malformed');
    expect(result?.messages.slice(0, -1)).toEqual(conversation);
  });

  it.each([
    '{',
    '[]',
    '{"messages":[null]}',
    '{"messages":[{"role":"system","content":"wrong role","timestamp":1}]}',
    '{"messages":[{"role":"user","content":"missing timestamp"}]}',
    '{"messages":[{"role":"user","content":[{"type":"image","mimeType":"text/plain","data":"eA=="}],"timestamp":1}]}',
    '{"messages":[{"role":"user","content":[{"type":"image","mimeType":"image/png","data":""}],"timestamp":1}]}',
  ])('retains the previous conversation and notes invalid input %s', (raw) => {
    const result = readContextEdit(raw, mirror, undefined, conversation, [laterRequest], now);
    expect(result).toEqual({
      kind: 'malformed',
      hash: hashContextFile(raw),
      messages: [
        ...conversation,
        {
          role: 'user',
          content:
            '[harness] context.json could not be loaded. The previous context is used. Expected an object with a messages array of valid Pi conversation messages.',
          timestamp: now,
        },
      ],
    });
  });
});

describe('persisted context entries', () => {
  it('validates mirror metadata before trusting a hash or count', () => {
    expect(isContextMirror(mirror)).toBe(true);
    expect(isContextMirror({ ...mirror, count: -1 })).toBe(false);
    expect(isContextMirror({ ...mirror, count: 0.5 })).toBe(false);
    expect(isContextMirror({ count: 0 })).toBe(false);
    expect(isContextMirror({ ...mirror, ownerId: 'a different file owner' })).toBe(false);
    expect(isContextMirror({ ...mirror, hash: 'a name outside the mirror' })).toBe(false);
    expect(isContextMirror({ ...mirror, pending: 'accepted' })).toBe(false);
    expect(isContextMirror({ ...mirror, pending: 'malformed' })).toBe(true);
  });

  it('validates complete accepted edits from the session', () => {
    expect(isAcceptedContextEdit({ hash: 'accepted', messages: conversation })).toBe(true);
    expect(isAcceptedContextEdit({ hash: 'accepted', messages: [null] })).toBe(false);
    expect(isAcceptedContextEdit({ messages: conversation })).toBe(false);
    expect(isAcceptedContextEdit({ hash: 123, messages: conversation })).toBe(false);
  });
});
