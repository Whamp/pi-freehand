import { expect, it } from 'vitest';

import { parseContextFile } from './context-document.ts';

it.each([
  '{',
  '{"leafId":"leaf","messages":null}',
  '{"leafId":"leaf","messages":[{"role":"user","content":"plain string"}]}',
  '{"leafId":"leaf","messages":[{"id":"same","role":"user","content":[]},{"id":"same","role":"user","content":[]}]}',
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
  const document = { leafId: 'leaf', messages };
  expect(parseContextFile(JSON.stringify(document))).toEqual(document);
});

it.each([
  { id: 8, role: 'user', content: [] },
  { role: 5, content: [] },
  { role: 'user', content: [null] },
  { role: 'user', content: [{}] },
  { content: [] },
])('rejects items outside the file format (%j)', (item) => {
  expect(parseContextFile(JSON.stringify({ leafId: 'leaf', messages: [item] }))).toBeUndefined();
});
