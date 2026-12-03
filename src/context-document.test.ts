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
