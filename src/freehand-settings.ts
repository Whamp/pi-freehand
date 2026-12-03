import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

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
