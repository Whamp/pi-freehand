import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { getAgentDir, parseSessionEntries } from '@earendil-works/pi-coding-agent';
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

function sessionDirectoryId(sessionId: string): string {
  try {
    const encoded = encodeURIComponent(sessionId);
    if (encoded.length <= 180) {
      return encoded;
    }
  } catch (error) {
    if (!(error instanceof URIError)) {
      throw error;
    }
  }
  // Hash the original code units so an ill-formed ID cannot alias a valid session.
  return createHash('sha256').update(sessionId, 'utf16le').digest('hex');
}

/** Namespaces the mirror by session ID and Pi's session file. Ephemeral sessions use a process-specific directory. */
export function freehandSessionDirectory(sessionId: string, sessionFile?: string): string {
  const id = sessionDirectoryId(sessionId);
  if (!sessionFile) {
    return join(getAgentDir(), 'freehand', `temporary-${process.pid}-${id}`);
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

function checkFreeHandAncestors(directory: string): void {
  checkFreeHandDirectory(getAgentDir(), true);
  checkFreeHandDirectory(join(getAgentDir(), 'freehand'));
  checkFreeHandDirectory(directory);
}

/** Finds locally activated entries, optionally matching a new fork against its parent session. */
export function localFreeHandBranch(
  session: ExtensionContext['sessionManager'],
  branch = session.getBranch(),
): SessionEntry[] {
  const directory = freehandSessionDirectory(session.getSessionId(), session.getSessionFile());
  return approvedFreeHandBranch(directory, branch);
}

function approvedFreeHandBranch(directory: string, branch: SessionEntry[]): SessionEntry[] {
  const marker = join(directory, activationFile);
  let approvals: string;
  try {
    if (!lstatSync(marker).isFile()) {
      throw new Error('FreeHand local activation must be a regular file');
    }
    checkFreeHandAncestors(directory);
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

function readForkHeader(source: string) {
  const fd = openSync(source, 'r');
  try {
    // Match Pi's one-megabyte limit for scanning a session header.
    const buffer = Buffer.alloc(1024 * 1024);
    const size = readSync(fd, buffer);
    const bytes = buffer.subarray(0, size);
    // Ignore an incomplete trailing line when the bounded read fills its buffer.
    const end = size === buffer.length ? bytes.lastIndexOf(0x0a) + 1 : size;
    return parseSessionEntries(bytes.toString('utf8', 0, end))[0];
  } finally {
    closeSync(fd);
  }
}

/** Reads locally approved settings from a regular fork source without opening it as a session. */
export function restoreForkFreeHandSettings(
  source: string,
  branch: SessionEntry[],
): FreeHandSettings {
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
    return defaultFreeHandSettings;
  }
  const header = readForkHeader(source);
  if (header?.type !== 'session' || !Check(Type.String(), header.id)) {
    return defaultFreeHandSettings;
  }
  const directory = freehandSessionDirectory(header.id, source);
  return restoreFreeHandSettings(approvedFreeHandBranch(directory, branch));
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
  checkFreeHandAncestors(directory);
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
