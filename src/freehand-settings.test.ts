import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import {
  defaultFreeHandSettings,
  freehandSessionDirectory,
  freehandSettingsEntry,
  localFreeHandBranch,
  isFreeHandFeature,
  restoreFreeHandSettings,
} from './freehand-settings.ts';

it('starts in normal Pi with all FreeHand features ready to enable', () => {
  expect(restoreFreeHandSettings([])).toEqual({
    enabled: false,
    prompt: true,
    bash: true,
    meter: true,
    context: true,
    compaction: true,
  });
});

it('restores the latest settings entry from the active session branch', () => {
  const current = {
    ...defaultFreeHandSettings,
    enabled: true,
    bash: false,
    normalTools: ['read', 'bash'],
  };
  const branch: SessionEntry[] = [
    {
      type: 'custom',
      customType: freehandSettingsEntry,
      data: defaultFreeHandSettings,
      id: '1',
      parentId: null,
      timestamp: '2026-12-03',
    },
    {
      type: 'custom',
      customType: freehandSettingsEntry,
      data: current,
      id: '2',
      parentId: '1',
      timestamp: '2026-12-03',
    },
    {
      type: 'custom',
      customType: 'another-extension',
      data: defaultFreeHandSettings,
      id: '3',
      parentId: '2',
      timestamp: '2026-12-03',
    },
  ];
  expect(restoreFreeHandSettings(branch)).toEqual(current);
  expect(isFreeHandFeature('meter')).toBe(true);
  expect(isFreeHandFeature('other')).toBe(false);
});

it('treats incomplete saved settings as disabled', () => {
  expect(
    restoreFreeHandSettings([
      {
        type: 'custom',
        customType: freehandSettingsEntry,
        data: { enabled: true },
        id: '1',
        parentId: null,
        timestamp: '2026-12-03',
      },
    ]),
  ).toEqual(defaultFreeHandSettings);
});

it('requires the active history entry to match a private local activation marker', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-freehand-activation-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const manager = SessionManager.inMemory(agentDir);
  try {
    const trusted = manager.appendCustomEntry('freehand-local-activation');
    const enabled = { ...defaultFreeHandSettings, enabled: true };
    manager.appendCustomEntry('freehand-settings', enabled);
    expect(localFreeHandBranch(manager)).toEqual([]);
    const directory = freehandSessionDirectory(manager.getSessionId());
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const marker = join(directory, 'local-activation');
    writeFileSync(marker, `${trusted}\n`, { mode: 0o600 });

    const unapproved = manager.appendCustomEntry('freehand-local-activation');
    const approvedHistory = localFreeHandBranch(manager);
    expect(approvedHistory.map((entry) => entry.id)[0]).toBe(trusted);
    expect(restoreFreeHandSettings(approvedHistory)).toEqual(enabled);

    writeFileSync(marker, `${unapproved}\n`);
    const latestHistory = localFreeHandBranch(manager);
    expect(latestHistory.map((entry) => entry.id)).toEqual([unapproved]);
    expect(restoreFreeHandSettings(latestHistory)).toEqual(defaultFreeHandSettings);

    chmodSync(directory, 0o770);
    expect(() => localFreeHandBranch(manager)).toThrow(
      'must be owned and writable only by the Pi user',
    );
  } finally {
    vi.unstubAllEnvs();
    rmSync(agentDir, { recursive: true });
  }
});

it('rejects a local activation marker that is a directory', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-freehand-activation-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const manager = SessionManager.inMemory(agentDir);
  try {
    const directory = freehandSessionDirectory(manager.getSessionId());
    mkdirSync(join(directory, 'local-activation'), { recursive: true, mode: 0o700 });
    expect(() => localFreeHandBranch(manager)).toThrow('must be a regular file');
  } finally {
    vi.unstubAllEnvs();
    rmSync(agentDir, { recursive: true });
  }
});

it('keeps valid long Pi IDs within filesystem component limits', () => {
  const source = '/sessions/long-id.jsonl';
  const first = freehandSessionDirectory('a'.repeat(200), source);
  const second = freehandSessionDirectory('b'.repeat(200), source);
  expect(first).not.toBe(second);
  expect(basename(first).length).toBeLessThanOrEqual(255);
  expect(basename(freehandSessionDirectory('a'.repeat(200))).length).toBeLessThanOrEqual(255);
});

it('does not confuse malformed Unicode session IDs with their replacement character', () => {
  const wellFormed = freehandSessionDirectory('broken\uFFFD', '/sessions/example.jsonl');
  const malformed = freehandSessionDirectory('broken\uD800', '/sessions/example.jsonl');
  expect(wellFormed).not.toBe(malformed);
});
