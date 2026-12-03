import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import { freehandContextPath, registerFreeHandContext } from './freehand-context.ts';
import { formatFreeHandMeter, freehandMeterEntry, measureFreeHandTurn } from './freehand-meter.ts';
import {
  describeFreeHandProject,
  freehandProjectEntry,
  renderFreeHandPrompt,
} from './freehand-prompt.ts';
import {
  defaultFreeHandSettings,
  freehandFeatures,
  freehandSettingsEntry,
  isFreeHandFeature,
  restoreFreeHandSettings,
} from './freehand-settings.ts';
import type { FreeHandSettings } from './freehand-settings.ts';

const statusKey = 'freehand';
const commandUsage =
  '/freehand [on|off|status] or /freehand <prompt|bash|meter|context|compaction> <on|off>';

/** Registers the opt-in FreeHand mode and its session controls. */
export default function installFreeHandExtension(pi: ExtensionAPI): void {
  let settings = defaultFreeHandSettings;

  function updateStatus(ctx: ExtensionContext): void {
    const lastMeter = ctx.sessionManager
      .getBranch()
      .findLast(
        (entry) => entry.type === 'custom_message' && entry.customType === freehandMeterEntry,
      );
    const text =
      lastMeter?.type === 'custom_message' && typeof lastMeter.content === 'string'
        ? lastMeter.content
        : 'FreeHand';
    ctx.ui.setStatus(
      statusKey,
      settings.enabled ? (settings.meter ? text : 'FreeHand') : undefined,
    );
  }

  function changeSettings(next: FreeHandSettings, ctx: ExtensionContext): void {
    const usedBashOnly = settings.enabled && settings.bash;
    const useBashOnly = next.enabled && next.bash;
    if (!usedBashOnly && useBashOnly) {
      settings = { ...next, normalTools: pi.getActiveTools() };
      pi.setActiveTools(['bash']);
    } else {
      if (usedBashOnly && !useBashOnly && settings.normalTools) {
        pi.setActiveTools(settings.normalTools);
      }
      settings = next;
    }
    pi.appendEntry(freehandSettingsEntry, settings);
    updateStatus(ctx);
  }

  pi.registerFlag('freehand', {
    description: 'Enable FreeHand mode in this session',
    type: 'boolean',
  });
  pi.registerCommand('freehand', {
    description: 'Enable, disable, or configure FreeHand for this session',
    handler: async (args, ctx) => {
      const action = args.trim();
      if (!action || action === 'status') {
        const options = freehandFeatures.map(
          (feature) => `${feature}=${settings[feature] ? 'on' : 'off'}`,
        );
        const path = settings.enabled && settings.context ? `\n${freehandContextPath(ctx)}` : '';
        ctx.ui.notify(
          `FreeHand ${settings.enabled ? 'on' : 'off'} (${options.join(', ')})${path}`,
          'info',
        );
        return;
      }
      const [feature, choice, extra] = action.split(/\s+/);
      if (
        action !== 'on' &&
        action !== 'off' &&
        (!isFreeHandFeature(feature) ||
          (choice !== 'on' && choice !== 'off') ||
          extra !== undefined)
      ) {
        ctx.ui.notify(commandUsage, 'warning');
        return;
      }
      await ctx.waitForIdle();
      if (isFreeHandFeature(feature)) {
        changeSettings({ ...settings, [feature]: choice === 'on' }, ctx);
      } else {
        changeSettings({ ...settings, enabled: action === 'on' }, ctx);
      }
      ctx.ui.notify(`FreeHand ${action}`, 'info');
    },
  });

  pi.on('session_start', (event, ctx) => {
    settings = restoreFreeHandSettings(ctx.sessionManager.getBranch());
    if (event.reason === 'startup' && pi.getFlag('freehand') === true && !settings.enabled) {
      changeSettings({ ...settings, enabled: true }, ctx);
      return;
    }
    if (settings.enabled && settings.bash) {
      pi.setActiveTools(['bash']);
    } else if (settings.normalTools && pi.getActiveTools().join(',') === 'bash') {
      // Pi can restore the previous prompt's bash loadout even if the mode was
      // switched off just before quitting.
      pi.setActiveTools(settings.normalTools);
    }
    updateStatus(ctx);
  });

  pi.on('before_agent_start', (event, ctx) => {
    if (settings.enabled && settings.bash) {
      pi.setActiveTools(['bash']);
    }
    if (!settings.enabled || !settings.prompt) {
      return;
    }
    event.systemPromptOptions.forceSystemPrompt = renderFreeHandPrompt(
      freehandContextPath(ctx),
      settings.bash,
      settings.context,
      settings.meter,
    );
    const projectContextPresent = ctx.sessionManager
      .buildSessionProjection()
      .messages.some(
        (message) => message.role === 'custom' && message.customType === freehandProjectEntry,
      );
    if (!projectContextPresent) {
      return {
        message: {
          customType: freehandProjectEntry,
          content: describeFreeHandProject(event.systemPromptOptions),
          display: false,
        },
      };
    }
  });

  pi.on('context', (event) => {
    const messages = event.messages.filter(
      (message) =>
        message.role !== 'custom' ||
        ((message.customType !== freehandProjectEntry || (settings.enabled && settings.prompt)) &&
          (message.customType !== freehandMeterEntry || (settings.enabled && settings.meter))),
    );
    if (messages.length !== event.messages.length) {
      return { messages };
    }
  });

  registerFreeHandContext(pi, () => settings);

  pi.on('turn_end', (event, ctx) => {
    if (!settings.enabled || !settings.meter) {
      return;
    }
    const startedAt = Date.parse(
      ctx.sessionManager.getHeader()?.timestamp ?? event.message.timestamp.toString(),
    );
    const elapsed = Number.isFinite(startedAt)
      ? Date.now() - startedAt
      : Date.now() - event.message.timestamp;
    const meter = formatFreeHandMeter(
      measureFreeHandTurn(ctx.sessionManager.getBranch(), ctx.getContextUsage(), elapsed),
    );
    ctx.ui.setStatus(statusKey, meter);
    return {
      entries: [
        ...event.entries,
        { type: 'custom_message', customType: freehandMeterEntry, content: meter, display: false },
      ],
    };
  });

  pi.on('session_before_compact', (event) => {
    if (settings.enabled && settings.compaction && event.reason !== 'manual') {
      return { cancel: true };
    }
  });
}
