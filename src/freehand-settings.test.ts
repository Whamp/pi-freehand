import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';

import {
  defaultFreeHandSettings,
  freehandSettingsEntry,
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
