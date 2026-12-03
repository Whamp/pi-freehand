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
  const meter = measureFreeHandTurn(branch, 128_000, 95_000);
  expect(formatFreeHandMeter(meter)).toBe(
    '[harness] turn 2 | context 2,300 / 128,000 tokens | total in 4,600 (cached 2,800) out 216 | $0.14 | 1.6 min elapsed',
  );
});

it('renders the window before the model has reported any input tokens', () => {
  expect(formatFreeHandMeter(measureFreeHandTurn([], undefined, 0))).toBe(
    '[harness] turn 0 | context ? tokens | total in 0 (cached 0) out 0 | $0.00 | 0.0 min elapsed',
  );
  expect(formatFreeHandMeter(measureFreeHandTurn([], 100, 0))).toContain('context ? / 100 tokens');
});

it('includes summarization and tool usage in totals while measuring the last model request', () => {
  const branch: SessionEntry[] = [
    { type: 'message', message: response, id: '1', parentId: null, timestamp },
    {
      type: 'message',
      id: '2',
      parentId: '1',
      timestamp,
      message: {
        role: 'toolResult',
        content: [],
        toolCallId: 'call',
        toolName: 'recorder',
        isError: false,
        timestamp: 1200,
        usage: response.usage,
      },
    },
    {
      type: 'usage',
      usage: response.usage,
      kind: 'other',
      provider: 'openai',
      model: 'fixture',
      id: '3',
      parentId: '2',
      timestamp,
    },
    {
      type: 'branch_summary',
      summary: 'Earlier branch',
      fromId: '1',
      id: '4',
      parentId: '3',
      timestamp,
      usage: response.usage,
    },
    {
      type: 'compaction',
      summary: 'Compacted',
      firstKeptEntryId: '1',
      tokensBefore: 3000,
      id: '5',
      parentId: '4',
      timestamp,
      usage: response.usage,
    },
  ];
  expect(formatFreeHandMeter(measureFreeHandTurn(branch, 128_000, 95_000))).toBe(
    '[harness] turn 1 | context 2,300 / 128,000 tokens | total in 11,500 (cached 7,000) out 540 | $0.35 | 1.6 min elapsed',
  );
});

it('distinguishes an actual zero-input request from missing usage', () => {
  const zero = {
    ...response,
    usage: { ...response.usage, input: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const branch: SessionEntry[] = [
    { type: 'message', message: zero, id: '1', parentId: null, timestamp },
  ];
  expect(formatFreeHandMeter(measureFreeHandTurn(branch, 128_000, 0))).toContain(
    'context 0 / 128,000 tokens',
  );
});

it('reports unavailable context size for a failed request with no usage', () => {
  const failed = {
    ...response,
    stopReason: 'error',
    usage: {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      totalTokens: 0,
      cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
    },
  } satisfies AssistantMessage;
  const branch: SessionEntry[] = [
    { type: 'message', message: response, id: '1', parentId: null, timestamp },
    { type: 'message', message: failed, id: '2', parentId: '1', timestamp },
  ];
  expect(formatFreeHandMeter(measureFreeHandTurn(branch, 128_000, 0))).toContain(
    'context ? / 128,000 tokens | total in 2,300 (cached 1,400) out 108',
  );
});

it.each([
  { stopReason: 'error' as const, input: 2300, totalTokens: 2408, expected: 4300 },
  { stopReason: 'aborted' as const, input: 0, totalTokens: 0, expected: null },
  { stopReason: 'aborted' as const, input: 2300, totalTokens: 2408, expected: 4300 },
  { stopReason: 'stop' as const, input: 0, totalTokens: 0, expected: 0 },
])(
  'reports context tokens for a $stopReason response with $input input tokens',
  ({ stopReason, input, totalTokens, expected }) => {
    const usage =
      totalTokens === 0
        ? { ...response.usage, input, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens }
        : { ...response.usage, input, totalTokens };
    const message = { ...response, stopReason, usage };
    expect(
      measureFreeHandTurn(
        [{ type: 'message', message, id: '1', parentId: null, timestamp }],
        4096,
        0,
      ).contextTokens,
    ).toBe(expected);
  },
);
