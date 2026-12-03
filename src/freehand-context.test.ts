import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { expect, it, vi } from 'vitest';

import { freehandContextPath } from './freehand-context.ts';

it('keeps distinct session files with a shared header ID in separate private directories', () => {
  const agentDir = join(tmpdir(), 'pi-agent-for-context-tests');
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  try {
    const first = freehandContextPath('../outside', '/session/one.jsonl');
    const second = freehandContextPath('../outside', '/session/two.jsonl');
    expect(first).not.toBe(second);
    expect(dirname(dirname(first))).toBe(join(agentDir, 'freehand'));
    expect(basename(dirname(first))).toMatch(/^session-\.\.%2Foutside-/);
    expect(basename(first)).toBe('context.json');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('places an ephemeral session under the OS temporary directory', () => {
  expect(freehandContextPath('ephemeral')).toBe(
    join(tmpdir(), 'pi-freehand-session-ephemeral', 'context.json'),
  );
});
