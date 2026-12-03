import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { ContextUsage, SessionEntry } from '@earendil-works/pi-coding-agent';

export const freehandMeterEntry = 'freehand-meter';

/** Usage on the active branch, including turns removed from model context. */
export interface FreeHandMeter {
  turns: number;
  contextTokens: number | null;
  contextWindow: number | undefined;
  input: number;
  cached: number;
  output: number;
  cost: number;
  elapsedMs: number;
}

function isAssistantEntry(
  entry: SessionEntry,
): entry is SessionEntry & { message: AssistantMessage } {
  return entry.type === 'message' && entry.message.role === 'assistant';
}

function entryUsage(entry: SessionEntry): Usage | undefined {
  if (entry.type === 'usage' || entry.type === 'branch_summary' || entry.type === 'compaction') {
    return entry.usage;
  }
  if (
    entry.type === 'message' &&
    // Stryker disable next-line ConditionalExpression: Other native roles have no usage and contribute no tokens.
    (entry.message.role === 'assistant' || entry.message.role === 'toolResult')
  ) {
    return entry.message.usage;
  }
  return undefined;
}

/** Totals provider usage from Pi's raw branch, counting cache reads and writes as input. */
export function measureFreeHandTurn(
  branch: SessionEntry[],
  contextWindow: ContextUsage['contextWindow'] | undefined,
  elapsedMs: number,
): FreeHandMeter {
  let turns = 0;
  let contextTokens: number | null = null;
  let input = 0;
  let cached = 0;
  let output = 0;
  let cost = 0;
  for (const entry of branch) {
    if (isAssistantEntry(entry)) {
      turns += 1;
      const { input, cacheRead, cacheWrite, totalTokens } = entry.message.usage;
      const { stopReason } = entry.message;
      contextTokens =
        totalTokens === 0 && (stopReason === 'error' || stopReason === 'aborted')
          ? null
          : input + cacheRead + cacheWrite;
    }
    const usage = entryUsage(entry);
    if (usage) {
      input += usage.input + usage.cacheRead + usage.cacheWrite;
      cached += usage.cacheRead;
      output += usage.output;
      cost += usage.cost.total;
    }
  }
  return {
    turns,
    contextTokens,
    contextWindow,
    input,
    cached,
    output,
    cost,
    elapsedMs,
  };
}

/** Formats the same one-line meter for model context and Pi's status bar. */
export function formatFreeHandMeter(meter: FreeHandMeter): string {
  const formatTokens = new Intl.NumberFormat('en-US');
  const context = meter.contextTokens === null ? '?' : formatTokens.format(meter.contextTokens);
  const window =
    meter.contextWindow === undefined ? '' : ` / ${formatTokens.format(meter.contextWindow)}`;
  return `[harness] turn ${meter.turns} | context ${context}${window} tokens | total in ${formatTokens.format(meter.input)} (cached ${formatTokens.format(meter.cached)}) out ${formatTokens.format(meter.output)} | $${meter.cost.toFixed(2)} | ${(meter.elapsedMs / 60_000).toFixed(1)} min elapsed`;
}
