import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';

import { formatFreeHandMeter, measureFreeHandTurn } from './freehand-meter.ts';

const timestamp = '2026-12-03T00:00:00.000Z';
const response = {
  role: 'assistant',
  api: 'openai-responses',
  provider: 'openai',
  model: 'fixture',
  stopReason: 'stop',
  timestamp: 1000,
  content: [{ type: 'text', text: 'Done' }],
  usage: {
    input: 300,
    cacheRead: 1400,
    cacheWrite: 600,
    output: 108,
    reasoning: 13,
    totalTokens: 2408,
    cost: { input: 0.01, cacheRead: 0.01, cacheWrite: 0.02, output: 0.03, total: 0.07 },
  },
} satisfies AssistantMessage;

it('counts raw assistant usage even if the model removed a response from context', () => {
  const branch: SessionEntry[] = [
    {
      type: 'message',
      message: { role: 'user', content: 'Start', timestamp: 500 },
      id: '1',
      parentId: null,
      timestamp,
    },
    { type: 'message', message: response, id: '2', parentId: '1', timestamp },
    { type: 'context_edit', targetId: '2', replacement: null, id: '3', parentId: '2', timestamp },
    {
      type: 'message',
      message: { ...response, timestamp: 2000 },
      id: '4',
      parentId: '3',
      timestamp,
    },
  ];
  const meter = measureFreeHandTurn(
    branch,
    { tokens: 3030, contextWindow: 128_000, percent: 2.37 },
    95_000,
  );
  expect(formatFreeHandMeter(meter)).toBe(
    '[harness] turn 2 | context 3,030 / 128,000 tokens | total in 4,600 (cached 2,800) out 216 | $0.14 | 1.6 min elapsed',
  );
});

it('renders missing context usage without confusing it with zero context tokens', () => {
  expect(formatFreeHandMeter(measureFreeHandTurn([], undefined, 0))).toBe(
    '[harness] turn 0 | context ? tokens | total in 0 (cached 0) out 0 | $0.00 | 0.0 min elapsed',
  );
  expect(
    formatFreeHandMeter(measureFreeHandTurn([], { tokens: 0, contextWindow: 100, percent: 0 }, 0)),
  ).toContain('context 0 / 100 tokens');
});
