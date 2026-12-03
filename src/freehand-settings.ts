import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

export const freehandActivationEntry = 'freehand-local-activation';
export const freehandSettingsEntry = 'freehand-settings';
export const freehandFeatures = ['prompt', 'bash', 'meter', 'context', 'compaction'] as const;
type FreeHandFeature = (typeof freehandFeatures)[number];

const settingsSchema = Type.Object({
  enabled: Type.Boolean(),
  prompt: Type.Boolean(),
  bash: Type.Boolean(),
  meter: Type.Boolean(),
  context: Type.Boolean(),
  compaction: Type.Boolean(),
  normalTools: Type.Optional(Type.Array(Type.String())),
  bashLoadoutEntryId: Type.Optional(Type.String()),
});

/** A session's mode, individual feature choices, and the loadout before bash-only mode. */
export type FreeHandSettings = Type.Static<typeof settingsSchema>;

/** Default feature choices for a session that has never used FreeHand. */
export const defaultFreeHandSettings: FreeHandSettings = {
  enabled: false,
  prompt: true,
  bash: true,
  meter: true,
  context: true,
  compaction: true,
};

/** Reads the mode saved on the active branch. */
export function restoreFreeHandSettings(branch: SessionEntry[]): FreeHandSettings {
  const entry = branch.findLast(
    (item) => item.type === 'custom' && item.customType === freehandSettingsEntry,
  );
  return entry?.type === 'custom' && Check(settingsSchema, entry.data)
    ? entry.data
    : defaultFreeHandSettings;
}

/** Tests whether a command argument names a FreeHand feature. */
export function isFreeHandFeature(value: string | undefined): value is FreeHandFeature {
  return freehandFeatures.some((feature) => feature === value);
}

const activationFile = 'local-activation';

/** Namespaces the mirror by session ID and Pi's session file. Ephemeral sessions live under the OS temp directory. */
export function freehandSessionDirectory(sessionId: string, sessionFile?: string): string {
  const id = encodeURIComponent(sessionId);
  if (!sessionFile) {
    return join(tmpdir(), `pi-freehand-session-${id}`);
  }
  const fileKey = createHash('sha256').update(resolve(sessionFile)).digest('hex');
  return join(getAgentDir(), 'freehand', `session-${id}-${fileKey}`);
}

/** Finds this Pi session's directory, including the transient directory for --no-session. */
export function currentFreeHandDirectory(ctx: ExtensionContext): string {
  return freehandSessionDirectory(
    ctx.sessionManager.getSessionId(),
    ctx.sessionManager.getSessionFile(),
  );
}

/** Resolves a state directory only if entries cannot be replaced by another local user. */
function checkFreeHandDirectory(path: string, followLink = false): void {
  const info = followLink ? statSync(path) : lstatSync(path);
  const uid = process.getuid?.();
  if (
    !info.isDirectory() ||
    (uid !== undefined && (info.uid !== uid || (info.mode & 0o022) !== 0))
  ) {
    throw new Error(
      `FreeHand state directory must be owned and writable only by the Pi user: ${path}`,
    );
  }
}

function checkFreeHandAncestors(sessionFile: string | undefined, directory: string): void {
  if (sessionFile) {
    checkFreeHandDirectory(getAgentDir(), true);
    checkFreeHandDirectory(join(getAgentDir(), 'freehand'));
  }
  checkFreeHandDirectory(directory);
}

/** Finds locally activated entries, optionally matching a new fork against its parent session. */
export function localFreeHandBranch(
  session: ExtensionContext['sessionManager'],
  branch = session.getBranch(),
): SessionEntry[] {
  const sessionFile = session.getSessionFile();
  const directory = freehandSessionDirectory(session.getSessionId(), sessionFile);
  const marker = join(directory, activationFile);
  let approvals: string;
  try {
    if (!lstatSync(marker).isFile()) {
      throw new Error('FreeHand local activation must be a regular file');
    }
    checkFreeHandAncestors(sessionFile, directory);
    approvals = readFileSync(marker, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const approvedIds = new Set(approvals.split('\n'));
  const start = branch.findLastIndex(
    (entry) =>
      entry.type === 'custom' &&
      entry.customType === freehandActivationEntry &&
      approvedIds.has(entry.id),
  );
  return start < 0 ? [] : branch.slice(start);
}

/** Records explicit local activation so an imported JSONL cannot opt itself in. */
export function activateFreeHandBranch(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (localFreeHandBranch(ctx.sessionManager).length > 0) {
    return;
  }
  pi.appendEntry(freehandActivationEntry);
  const entryId = ctx.sessionManager.getLeafId();
  if (!entryId) {
    throw new Error('FreeHand activation entry was not created');
  }
  const directory = currentFreeHandDirectory(ctx);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkFreeHandAncestors(ctx.sessionManager.getSessionFile(), directory);
  appendFileSync(join(directory, activationFile), `${entryId}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/** Removes state created by an ephemeral run after Pi closes or replaces it. */
export function disposeFreeHandEphemeralState(ctx: ExtensionContext): void {
  const directory = currentFreeHandDirectory(ctx);
  const marker = join(directory, activationFile);
  if (existsSync(marker)) {
    checkFreeHandDirectory(directory);
    if (lstatSync(marker).isFile()) {
      rmSync(directory, { recursive: true });
    }
  }
}
