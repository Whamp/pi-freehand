import { getCurrentTools } from '@earendil-works/pi-ai';
import { parseArgs } from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';

import {
  freehandContextNote,
  freehandContextPath,
  registerFreeHandContext,
} from './freehand-context.ts';
import { formatFreeHandMeter, freehandMeterEntry, measureFreeHandTurn } from './freehand-meter.ts';
import {
  describeFreeHandProject,
  freehandProjectEntry,
  renderFreeHandPrompt,
} from './freehand-prompt.ts';
import {
  activateFreeHandBranch,
  defaultFreeHandSettings,
  freehandFeatures,
  freehandSettingsEntry,
  isFreeHandFeature,
  localFreeHandBranch,
  restoreFreeHandSettings,
  restoreForkFreeHandSettings,
} from './freehand-settings.ts';
import type { FreeHandSettings } from './freehand-settings.ts';

const statusKey = 'freehand';
const commandUsage =
  '/freehand [on|off|status] or /freehand <prompt|bash|meter|context|compaction> <on|off>';

function lastSystemEntryId(branch: SessionEntry[]): string | undefined {
  return branch.findLast((entry) => entry.type === 'message' && entry.message.role === 'system')
    ?.id;
}

/** Registers the opt-in FreeHand mode and its session controls. */
// oxlint-disable-next-line import/no-default-export -- Pi loads the extension factory as a default export.
export default function installFreeHandExtension(pi: ExtensionAPI): void {
  let settings = defaultFreeHandSettings;
  let bashOnlyTools: Set<string> | undefined;
  let bashExcludedAtStart = false;
  let supersededProjectId: string | undefined;
  const flags = parseArgs(process.argv.slice(2));
  const toolModifiers =
    flags.tools?.filter((name) => name.startsWith('+') || name.startsWith('-')) ?? [];
  const hasToolAllowlist = flags.tools !== undefined && toolModifiers.length === 0;

  function restoreNormalTools(names: string[]): void {
    if (flags.noTools || flags.noBuiltinTools) {
      return;
    }
    const restored = new Set(names);
    for (const modifier of toolModifiers) {
      const name = modifier.slice(1);
      if (modifier.startsWith('+')) {
        restored.add(name);
      } else {
        restored.delete(name);
      }
    }
    if (bashExcludedAtStart) {
      restored.delete('bash');
    }
    pi.setActiveTools([...restored]);
  }

  function rememberNewActiveTools(): void {
    if (bashOnlyTools) {
      for (const name of pi.getActiveTools()) {
        if (name !== 'bash') {
          bashOnlyTools.add(name);
        }
      }
    }
  }

  function selectBashOnly(): void {
    bashOnlyTools ??= new Set();
    rememberNewActiveTools();
    pi.setActiveTools(['bash']);
  }

  function releaseBashOnly(names: string[]): void {
    rememberNewActiveTools();
    const added = bashOnlyTools ?? [];
    bashOnlyTools = undefined;
    restoreNormalTools([...names, ...added]);
  }

  function canSelectBash(): boolean {
    const bashModifier = toolModifiers.findLast((modifier) => modifier.slice(1) === 'bash');
    return (
      !flags.noTools &&
      !flags.noBuiltinTools &&
      bashModifier !== '-bash' &&
      !bashExcludedAtStart &&
      (bashOnlyTools !== undefined || pi.getActiveTools().includes('bash')) &&
      pi
        .getAllTools()
        .some(
          (tool) =>
            tool.name === 'bash' && (tool.exposure === 'direct' || tool.exposure === 'model-only'),
        )
    );
  }

  function bashOnlyIsActive(): boolean {
    return settings.bash && pi.getActiveTools().join(',') === 'bash';
  }

  function updateStatus(ctx: ExtensionContext): void {
    const lastMeter = localFreeHandBranch(ctx.sessionManager).findLast(
      (entry) => entry.type === 'custom_message' && entry.customType === freehandMeterEntry,
    );
    const text =
      lastMeter?.type === 'custom_message' && !Array.isArray(lastMeter.content)
        ? lastMeter.content
        : 'FreeHand';
    ctx.ui.setStatus(
      statusKey,
      settings.enabled ? (settings.meter ? text : 'FreeHand') : undefined,
    );
  }

  function changeSettings(next: FreeHandSettings, ctx: ExtensionContext): void {
    activateFreeHandBranch(pi, ctx);
    const usedBashOnly = bashOnlyTools !== undefined;
    const useBashOnly = next.enabled && next.bash && canSelectBash();
    if (!usedBashOnly && useBashOnly) {
      settings = { ...next, normalTools: pi.getActiveTools(), bashLoadoutEntryId: undefined };
      selectBashOnly();
    } else if (settings.enabled && settings.bash && !useBashOnly && settings.normalTools) {
      if (usedBashOnly) {
        releaseBashOnly(settings.normalTools);
      }
      settings = { ...next, bashLoadoutEntryId: lastSystemEntryId(ctx.sessionManager.getBranch()) };
    } else {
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
        const options = freehandFeatures.map((feature) => {
          const state = settings[feature] ? 'on' : 'off';
          return feature === 'bash' && settings.enabled && settings.bash && !canSelectBash()
            ? 'bash=unavailable (Pi tool selection excludes bash)'
            : `${feature}=${state}`;
        });
        const path =
          settings.enabled && settings.context
            ? `\n${freehandContextPath(ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile())}`
            : '';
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

  function restoreMode(ctx: ExtensionContext, previous?: FreeHandSettings): void {
    settings = restoreFreeHandSettings(localFreeHandBranch(ctx.sessionManager));
    if (previous && (previous.enabled || settings.enabled) && toolModifiers.length > 0) {
      // Pi's tree restores the recorded tools without the startup modifiers.
      restoreNormalTools(pi.getActiveTools());
    }
    const systemEntryId = lastSystemEntryId(ctx.sessionManager.getBranch());
    if (settings.enabled && settings.bash) {
      if (canSelectBash()) {
        if (hasToolAllowlist && !previous) {
          settings = { ...settings, normalTools: pi.getActiveTools() };
        }
        selectBashOnly();
      } else if (settings.normalTools) {
        releaseBashOnly(settings.normalTools);
      }
    } else if (!systemEntryId && previous?.enabled && previous.bash && previous.normalTools) {
      // Pi keeps the existing tools when the destination has no recorded loadout.
      releaseBashOnly(previous.normalTools);
    } else if (
      settings.normalTools &&
      settings.bashLoadoutEntryId &&
      systemEntryId === settings.bashLoadoutEntryId
    ) {
      // A quit immediately after switching off can leave Bash as the most recent
      // recorded loadout. Explicit tool flags in this invocation take precedence.
      if (!hasToolAllowlist) {
        const additionalTools = pi.getActiveTools().filter((name) => name !== 'bash');
        releaseBashOnly([...settings.normalTools, ...additionalTools]);
      }
    } else {
      bashOnlyTools = undefined;
    }
    updateStatus(ctx);
  }

  pi.on('session_start', (event, ctx) => {
    const recordedTools = getCurrentTools(ctx.sessionManager.buildSessionProjection().messages);
    bashExcludedAtStart =
      recordedTools.some(({ name }) => name === 'bash') && !pi.getActiveTools().includes('bash');
    restoreMode(ctx);
    const parentSession =
      event.reason === 'fork'
        ? event.previousSessionFile
        : event.reason === 'startup' && flags.fork
          ? ctx.sessionManager.getHeader()?.parentSession
          : undefined;
    if (
      parentSession &&
      !hasToolAllowlist &&
      !flags.noTools &&
      !flags.noBuiltinTools &&
      !settings.enabled &&
      recordedTools.map((tool) => tool.name).join(',') === 'bash'
    ) {
      const forkSettings = restoreForkFreeHandSettings(
        parentSession,
        ctx.sessionManager.getBranch(),
      );
      const inheritedBash = forkSettings.enabled && forkSettings.bash;
      const inheritedPendingRestore =
        forkSettings.bashLoadoutEntryId !== undefined &&
        forkSettings.bashLoadoutEntryId === lastSystemEntryId(ctx.sessionManager.getBranch());
      if ((inheritedBash || inheritedPendingRestore) && forkSettings.normalTools) {
        restoreNormalTools(forkSettings.normalTools);
      }
    }
    if (event.reason === 'startup' && pi.getFlag('freehand') === true && !settings.enabled) {
      changeSettings({ ...settings, enabled: true }, ctx);
    }
  });
  pi.on('session_tree', ({ oldLeafId, newLeafId }, ctx) => {
    if (oldLeafId !== newLeafId) {
      bashOnlyTools = undefined;
    }
    restoreMode(ctx, settings);
  });

  pi.on('before_agent_start', (event, ctx) => {
    if (settings.enabled && settings.bash && canSelectBash()) {
      selectBashOnly();
    }
    if (!settings.enabled || !settings.prompt) {
      return;
    }
    event.systemPromptOptions.forceSystemPrompt = renderFreeHandPrompt(
      freehandContextPath(ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile()),
      bashOnlyIsActive(),
      settings.context,
      settings.meter,
    );
    const project = describeFreeHandProject(event.systemPromptOptions);
    const previous = ctx.sessionManager
      .getBranch()
      .findLast(
        (entry) => entry.type === 'custom_message' && entry.customType === freehandProjectEntry,
      );
    // The date describes the snapshot, and does not by itself change the project resources.
    const snapshotDate = /^date: \d{4}-\d{2}-\d{2}$/m;
    if (
      previous?.type === 'custom_message' &&
      !Array.isArray(previous.content) &&
      previous.content.replace(snapshotDate, '') === project.replace(snapshotDate, '')
    ) {
      return;
    }
    supersededProjectId = previous?.id;
    return { message: { customType: freehandProjectEntry, content: project, display: false } };
  });

  pi.on('context', (event) => {
    if (supersededProjectId) {
      const latest = event.messages.findLastIndex(
        (message) => message.role === 'custom' && message.customType === freehandProjectEntry,
      );
      return {
        messages: event.messages.filter(
          (message, index) =>
            index === latest ||
            message.role !== 'custom' ||
            message.customType !== freehandProjectEntry,
        ),
      };
    }
    if (!settings.enabled) {
      const messages = event.messages.filter(
        (message) =>
          message.role !== 'custom' ||
          ![freehandProjectEntry, freehandMeterEntry, freehandContextNote].includes(
            message.customType,
          ),
      );
      if (messages.length !== event.messages.length) {
        return { messages };
      }
    }
  });

  registerFreeHandContext(pi, () => settings);

  pi.on('turn_end', (event) => {
    if (supersededProjectId) {
      const targetId = supersededProjectId;
      supersededProjectId = undefined;
      return {
        entries: [...event.entries, { type: 'context_edit', targetId, replacement: null }],
      };
    }
  });

  pi.on('turn_end', (event, ctx) => {
    if (!settings.enabled || !settings.meter) {
      return;
    }
    const header = ctx.sessionManager.getHeader();
    const startedAt = header ? Date.parse(header.timestamp) : event.message.timestamp;
    const elapsed = Date.now() - startedAt;
    const meter = formatFreeHandMeter(
      measureFreeHandTurn(ctx.sessionManager.getBranch(), ctx.model?.contextWindow, elapsed),
    );
    ctx.ui.setStatus(statusKey, meter);
    return {
      entries: [
        ...event.entries,
        { type: 'custom_message', customType: freehandMeterEntry, content: meter, display: false },
      ],
    };
  });
}
