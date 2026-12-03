import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
  restoreForkFreeHandSettings,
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

    manager.appendCustomMessageEntry(
      'freehand-settings',
      'A message with a settings label.',
      false,
    );
    writeFileSync(marker, `${trusted}\n`);
    expect(restoreFreeHandSettings(localFreeHandBranch(manager))).toEqual(enabled);
    const unrelated = manager.appendCustomMessageEntry(
      'freehand-local-activation',
      'A message with an activation label.',
      false,
    );
    writeFileSync(marker, `${unrelated}\n`);
    expect(localFreeHandBranch(manager)).toEqual([]);
    const nativeState = manager.appendCustomEntry('companion-state');
    writeFileSync(marker, `${nativeState}\n`);
    expect(localFreeHandBranch(manager)).toEqual([]);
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

it('isolates unusual session IDs in bounded directory names', () => {
  const source = '/sessions/example.jsonl';
  const paths = ['broken\uFFFD', 'broken\uD800', 'a'.repeat(200), 'b'.repeat(200)].map((id) =>
    freehandSessionDirectory(id, source),
  );
  expect(new Set(paths).size).toBe(4);
  for (const path of paths) {
    expect(basename(path).length).toBeLessThanOrEqual(255);
  }
});

it('keeps the existing state directory name for a standard Pi session ID', () => {
  const id = '01a23cec-b69f-763d-ad74-239968bdec44';
  expect(basename(freehandSessionDirectory(id, '/sessions/example.jsonl'))).toMatch(
    /^session-01a23cec-b69f-763d-ad74-239968bdec44-[a-f0-9]{64}$/,
  );
});

it('accepts a linked Pi agent directory and rejects a linked FreeHand data directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-freehand-activation-'));
  const actual = join(root, 'actual');
  const link = join(root, 'agent');
  mkdirSync(actual, { mode: 0o700 });
  symlinkSync(actual, link);
  vi.stubEnv('PI_CODING_AGENT_DIR', link);
  const manager = SessionManager.inMemory(root);
  try {
    const activation = manager.appendCustomEntry('freehand-local-activation');
    const directory = freehandSessionDirectory(manager.getSessionId());
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, 'local-activation'), `${activation}\n`, { mode: 0o600 });
    expect(localFreeHandBranch(manager).map(({ id }) => id)).toEqual([activation]);
    vi.stubGlobal('process', Object.create(process, { getuid: { value: undefined } }));
    expect(localFreeHandBranch(manager).map(({ id }) => id)).toEqual([activation]);
    vi.unstubAllGlobals();

    // A different user owning a private-looking directory must not authorize a branch.
    const owner = process.getuid?.();
    if (owner !== undefined) {
      const uid = vi.spyOn(process, 'getuid').mockReturnValue(owner + 1);
      expect(() => localFreeHandBranch(manager)).toThrow('must be owned and writable');
      uid.mockRestore();
    }

    const state = join(actual, 'freehand');
    const moved = join(actual, 'state-transferred');
    renameSync(state, moved);
    symlinkSync(moved, state);
    expect(() => localFreeHandBranch(manager)).toThrow('must be owned and writable');
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true });
  }
});

it('restores only a regular fork source with a valid first session record', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-freehand-fork-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const manager = SessionManager.inMemory(agentDir);
  const source = join(agentDir, 'source.jsonl');
  const enabled = { ...defaultFreeHandSettings, enabled: true, normalTools: ['bash', 'read'] };
  const id = '01a23cec-b69f-763d-ad74-239968bdec44';
  const header = { type: 'session', id, timestamp: '2026-12-03T17:00:00.000Z', cwd: agentDir };
  try {
    const activation = manager.appendCustomEntry('freehand-local-activation');
    manager.appendCustomEntry('freehand-settings', enabled);
    for (const key of [id, '123']) {
      const directory = freehandSessionDirectory(key, source);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(join(directory, 'local-activation'), `${activation}\n`, { mode: 0o600 });
    }
    const branch = manager.getBranch();
    expect(restoreForkFreeHandSettings(source, branch)).toEqual(defaultFreeHandSettings);
    expect(restoreForkFreeHandSettings(agentDir, branch)).toEqual(defaultFreeHandSettings);
    for (const record of [{ ...header, type: 'message' }, { ...header, id: 123 }, null]) {
      writeFileSync(source, `${JSON.stringify(record)}\n`);
      expect(restoreForkFreeHandSettings(source, branch)).toEqual(defaultFreeHandSettings);
    }
    writeFileSync(source, `${JSON.stringify(header)}\n${' '.repeat(32_768)}`);
    expect(restoreForkFreeHandSettings(source, branch)).toEqual(enabled);
    if (process.platform === 'linux') {
      // Check the OS view of the process after restoring the source.
      const sourceHandles = readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return readlinkSync(join('/proc/self/fd', fd)) === source;
        } catch {
          return false;
        }
      });
      expect(sourceHandles).toEqual([]);
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(agentDir, { recursive: true });
  }
});
