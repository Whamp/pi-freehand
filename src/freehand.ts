import { getCurrentTools } from '@earendil-works/pi-ai';
import { parseArgs } from '@earendil-works/pi-coding-agent';
import type {
  ContextEditEntry,
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';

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

function isBashOnly(names: string[]): boolean {
  return names.length === 1 && names[0] === 'bash';
}

function lastSystemEntryId(branch: SessionEntry[]): string | undefined {
  return branch.findLast((entry) => entry.type === 'message' && entry.message.role === 'system')
    ?.id;
}

function contextMessageType(message: ContextEvent['messages'][number]): string {
  return 'customType' in message ? message.customType : message.role;
}

/** Registers the opt-in FreeHand mode and its session controls. */
// oxlint-disable-next-line import/no-default-export -- Pi loads the extension factory as a default export.
export default function installFreeHandExtension(pi: ExtensionAPI): void {
  let settings = defaultFreeHandSettings;
  let bashExcludedAtStart: boolean;
  let supersededProjectId: string | undefined;
  // Stryker disable next-line MethodExpression: Pi parses the executable and script paths as unused positional arguments.
  const flags = parseArgs(process.argv.slice(2));
  // Pi rejects mixing plain tool names with modifiers.
  const toolModifiers = flags.tools?.[0]?.match(/^[+-]/) ? flags.tools : undefined;
  const hasToolAllowlist = flags.tools !== undefined && !toolModifiers;

  function restoreNormalTools(names: string[]): void {
    if (flags.noTools || flags.noBuiltinTools) {
      return;
    }
    const restored = new Set(names);
    toolModifiers?.forEach((modifier) => {
      const name = modifier.slice(1);
      if (modifier.startsWith('+')) {
        restored.add(name);
      } else {
        restored.delete(name);
      }
    });
    if (bashExcludedAtStart) {
      restored.delete('bash');
    }
    pi.setActiveTools([...restored]);
  }

  function captureNormalTools(saved?: string[]): string[] {
    const normal = new Set(saved);
    for (const tool of pi.getActiveTools()) {
      normal.add(tool);
    }
    return [...normal];
  }

  function canSelectBash(): boolean {
    return pi.getActiveTools().includes('bash');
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
    const wasBashMode = settings.enabled && settings.bash;
    if (next.enabled && next.bash && canSelectBash()) {
      const normalTools = captureNormalTools(wasBashMode ? settings.normalTools : undefined);
      settings = { ...next, normalTools, bashLoadoutEntryId: undefined };
      pi.setActiveTools(['bash']);
    } else if (wasBashMode && settings.normalTools) {
      restoreNormalTools(captureNormalTools(settings.normalTools));
      settings = { ...next, bashLoadoutEntryId: lastSystemEntryId(ctx.sessionManager.getBranch()) };
    } else {
      settings = next;
    }
    pi.appendEntry(freehandSettingsEntry, settings);
    publishContext(ctx);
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
    if (previous && (previous.enabled || settings.enabled)) {
      // Pi's tree restores the recorded tools before FreeHand reapplies invocation restrictions.
      restoreNormalTools(pi.getActiveTools());
    }
    const systemEntryId = lastSystemEntryId(ctx.sessionManager.getBranch());
    if (settings.enabled && settings.bash) {
      if (canSelectBash()) {
        if (hasToolAllowlist && !previous) {
          settings = { ...settings, normalTools: pi.getActiveTools() };
        }
        pi.setActiveTools(['bash']);
      } else {
        restoreNormalTools(captureNormalTools(settings.normalTools));
      }
    } else if (!systemEntryId && previous?.enabled && previous.bash && previous.normalTools) {
      // Pi keeps the existing tools when the destination has no recorded loadout.
      restoreNormalTools(previous.normalTools);
    } else if (systemEntryId && systemEntryId === settings.bashLoadoutEntryId) {
      // A quit immediately after switching off can leave Bash as the most recent
      // recorded loadout. Pi's tool registry enforces the current allowlist.
      restoreNormalTools(captureNormalTools(settings.normalTools));
    }
    updateStatus(ctx);
  }

  pi.on('session_start', (event, ctx) => {
    const recordedTools = getCurrentTools(ctx.sessionManager.buildSessionProjection().messages);
    bashExcludedAtStart =
      recordedTools.some(({ name }) => name === 'bash') && !pi.getActiveTools().includes('bash');
    settings = restoreFreeHandSettings(localFreeHandBranch(ctx.sessionManager));
    restoreMode(ctx);
    const parentSession =
      event.reason === 'fork'
        ? event.previousSessionFile
        : event.reason === 'startup' && flags.fork
          ? // Stryker disable next-line OptionalChaining: A Pi session has a header when startup is dispatched.
            ctx.sessionManager.getHeader()?.parentSession
          : undefined;
    if (
      parentSession &&
      !hasToolAllowlist &&
      !flags.noTools &&
      !flags.noBuiltinTools &&
      !settings.enabled &&
      isBashOnly(recordedTools.map(({ name }) => name))
    ) {
      const forkSettings = restoreForkFreeHandSettings(
        parentSession,
        ctx.sessionManager.getBranch(),
      );
      const inheritedBash = forkSettings.enabled && forkSettings.bash;
      const inheritedPendingRestore =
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
    const previous = settings;
    // Reopening a draft on the same leaf keeps the invocation's saved normal tools.
    if (oldLeafId !== newLeafId) {
      settings = restoreFreeHandSettings(localFreeHandBranch(ctx.sessionManager));
    }
    restoreMode(ctx, previous);
  });

  pi.on('before_agent_start', (event, ctx) => {
    if (settings.enabled && settings.bash && canSelectBash()) {
      const normalTools = captureNormalTools(settings.normalTools);
      if (normalTools.length !== settings.normalTools?.length) {
        settings = { ...settings, normalTools };
        pi.appendEntry(freehandSettingsEntry, settings);
      }
      pi.setActiveTools(['bash']);
    }
    if (!settings.enabled || !settings.prompt) {
      return;
    }
    event.systemPromptOptions.forceSystemPrompt = renderFreeHandPrompt(
      freehandContextPath(ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile()),
      settings.bash && isBashOnly(pi.getActiveTools()),
      settings.context,
      settings.meter,
    );
    const project = describeFreeHandProject(event.systemPromptOptions);
    const branch = ctx.sessionManager.getBranch();
    const previous = branch.findLast(
      (entry) => entry.type === 'custom_message' && entry.customType === freehandProjectEntry,
    );
    // The date describes the snapshot, and does not by itself change the project resources.
    const snapshotDate = /\ndate: \d{4}-\d{2}-\d{2}\n/;
    if (
      previous?.type === 'custom_message' &&
      !Array.isArray(previous.content) &&
      previous.content.replace(snapshotDate, '') === project.replace(snapshotDate, '')
    ) {
      const retained = ctx.sessionManager
        .buildContextEntries()
        .some(({ id }) => id === previous.id);
      const latestEdit = branch.findLast(
        (entry): entry is ContextEditEntry =>
          entry.type === 'context_edit' && entry.targetId === previous.id,
      );
      if (retained || latestEdit?.replacement === null) {
        return;
      }
    }
    supersededProjectId = previous?.id;
    return { message: { customType: freehandProjectEntry, content: project, display: false } };
  });

  pi.on('context', (event) => {
    if (supersededProjectId) {
      const latest = event.messages.findLastIndex(
        (message) => contextMessageType(message) === freehandProjectEntry,
      );
      return {
        messages: event.messages.filter(
          (message, index) =>
            index === latest || contextMessageType(message) !== freehandProjectEntry,
        ),
      };
    }
    if (!settings.enabled) {
      const messages = event.messages.filter(
        (message) =>
          ![freehandProjectEntry, freehandMeterEntry, freehandContextNote].includes(
            contextMessageType(message),
          ),
      );
      return { messages };
    }
  });

  const publishContext = registerFreeHandContext(pi, () => settings);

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
    // Stryker disable next-line OptionalChaining: Pi selects a model before the request that emits turn_end.
    const contextWindow = ctx.model?.contextWindow;
    const meter = formatFreeHandMeter(
      measureFreeHandTurn(ctx.sessionManager.getBranch(), contextWindow, elapsed),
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
