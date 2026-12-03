import { expect, it } from 'vitest';

import { parseContextFile } from './context-document.ts';

it.each([
  '{',
  '{"messages":null}',
  '{"messages":[{"role":"user","content":"plain string"}]}',
  '{"messages":[{"id":"same","role":"user","content":[]},{"id":"same","role":"user","content":[]}]}',
])('rejects malformed or ambiguous context documents (%s)', (raw) => {
  expect(parseContextFile(raw)).toBeUndefined();
});

it('accepts native content blocks and IDs with appended user messages', () => {
  const messages = [
    {
      id: 'one',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'Provider reasoning' }],
    },
    { role: 'user', content: [{ type: 'text', text: 'Additional information' }] },
    { role: 'user', content: [{ type: 'image', data: 'eA==', mimeType: 'image/png' }] },
  ];
  expect(parseContextFile(JSON.stringify({ messages }))).toEqual(messages);
});

it.each([
  { id: 8, role: 'user', content: [] },
  { role: 5, content: [] },
  { role: 'user', content: [null] },
  { role: 'user', content: [{}] },
  { content: [] },
])('rejects items outside the file format (%j)', (item) => {
  expect(parseContextFile(JSON.stringify({ messages: [item] }))).toBeUndefined();
});
