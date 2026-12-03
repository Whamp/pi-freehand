import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  InMemoryCredentialStore,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';

import type { TranscriptContext } from '@earendil-works/pi-ai';
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import { parseContextFile } from './context-document.ts';
import { freehandContextPath } from './freehand-context.ts';
import {
  freehandActivationEntry,
  defaultFreeHandSettings,
  freehandSettingsEntry,
} from './freehand-settings.ts';
import installFreeHandExtension from './freehand.ts';

interface TestToolOptions {
  noTools?: 'all' | 'builtin';
  tools?: string[];
  excludeTools?: string[];
}

/** Runs the same Pi session and extension lifecycle as the CLI, using Pi's scripted test provider. */
async function createFreeHandTestSession(
  automaticCompaction = false,
  seed?: (manager: SessionManager) => void,
  companion?: ExtensionFactory,
  toolOptions?: TestToolOptions,
  persisted = false,
  startWithFreeHand = false,
  companionFirst = false,
) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-freehand-test-'));
  const agentDir = join(cwd, 'agent');
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const harness = fauxProvider({
    models: [
      { id: 'freehand-test', input: ['text', 'image'], contextWindow: 4096, maxTokens: 512 },
    ],
  });
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: automaticCompaction, reserveTokens: 3072, keepRecentTokens: 45 },
    retry: { enabled: false },
  });
  const sessionManager = persisted
    ? SessionManager.create(cwd, join(cwd, 'sessions'))
    : SessionManager.inMemory(cwd);
  seed?.(sessionManager);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(cwd, 'models-cache'),
    refreshOnCreate: false,
  });
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          noSkills: true,
          noContextFiles: false,
          systemPrompt: 'Use the standard test prompt.',
          extensionFactories: [
            ...(companionFirst && companion ? [companion] : []),
            installFreeHandExtension,
            async (pi) => {
              pi.registerProvider({
                ...harness.provider,
                streamSimple(model, context, options) {
                  let defaultsToOk = true;
                  return harness.provider.streamSimple(model, context, {
                    ...options,
                    onResponse: (response, actualModel) => {
                      // Ignore Faux's implicit 200 so that a scripted network failure can have no response.
                      if (defaultsToOk) {
                        defaultsToOk = false;
                        return;
                      }
                      return options?.onResponse?.(response, actualModel);
                    },
                  });
                },
              });
              if (!companionFirst) {
                await companion?.(pi);
              }
            },
          ],
        },
      });
      const result = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model: harness.getModel(),
        thinkingLevel: 'off',
        ...toolOptions,
      });
      return { ...result, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir, sessionManager },
  );
  const errors: string[] = [];
  runtime.setRebindSession(async (session) => {
    await session.bindExtensions({ onError: (event) => errors.push(event.error) });
  });
  const session = runtime.session;
  if (startWithFreeHand) {
    session.extensionRunner.setFlagValue('freehand', true);
  }
  await session.bindExtensions({ onError: (event) => errors.push(event.error) });
  const mirror = freehandContextPath(
    sessionManager.getSessionId(),
    sessionManager.getSessionFile(),
  );
  return {
    runtime,
    session,
    mirror,
    harness,
    errors,
    close: () => {
      runtime.session.dispose();
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true });
      if (existsSync(dirname(mirror))) {
        rmSync(dirname(mirror), { recursive: true });
      }
    },
  };
}

it('changes the live request only after enabling the mode and restores Pi when disabled', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: TranscriptContext[] = [];
  function record(context: TranscriptContext) {
    requests.push(context);
    return fauxAssistantMessage('Completed.');
  }
  try {
    harness.setResponses([record, record, record, record]);
    await session.prompt('Use the regular tools.');
    expect(session.sessionManager.getBranch()).not.toContainEqual(
      expect.objectContaining({ customType: 'freehand-context-resolved' }),
    );
    await session.prompt('/freehand on');
    await session.prompt('Use FreeHand.');
    await session.prompt('Continue in FreeHand.');
    await session.prompt('/freehand off');
    await session.prompt('Use the regular tools again.');

    expect(
      requests.map((request) =>
        getCurrentTools(request.messages)
          .map((tool) => tool.name)
          .sort(),
      ),
    ).toEqual([
      ['bash', 'edit', 'read', 'write'],
      ['bash'],
      ['bash'],
      ['bash', 'edit', 'read', 'write'],
    ]);
    expect(getCurrentSystemPrompt(requests[0]?.messages ?? [])).toMatch(
      /^Use the standard test prompt\./,
    );
    expect(getCurrentSystemPrompt(requests[1]?.messages ?? [])).toContain(mirror);
    expect(getCurrentSystemPrompt(requests[3]?.messages ?? [])).toMatch(
      /^Use the standard test prompt\./,
    );
    expect(JSON.stringify(requests[2]?.messages)).toContain('[harness] turn 2');
    expect(JSON.stringify(requests[3]?.messages)).not.toContain('[harness]');
    expect(readFileSync(mirror, 'utf8')).toContain('[harness] turn 3');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('cancels threshold compaction while allowing manual compaction', async () => {
  const { session, harness, errors, close } = await createFreeHandTestSession(true);
  const thresholdResults: boolean[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage('First answer.'),
      fauxAssistantMessage('Second answer.'),
      fauxAssistantMessage('Manual summary.'),
    ]);
    session.subscribe((event) => {
      if (event.type === 'compaction_end' && event.reason === 'threshold') {
        thresholdResults.push(event.aborted);
      }
    });
    await session.prompt('/freehand on');
    await session.prompt('Earlier conversation. '.repeat(250));
    await session.prompt('Later conversation. '.repeat(250));

    expect(thresholdResults).toContain(true);
    expect(session.messages.some((message) => message.role === 'compactionSummary')).toBe(false);

    await session.compact('Summarize the earlier conversation.');
    expect(session.messages.some((message) => message.role === 'compactionSummary')).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it.each([
  { projectMessage: 'unchanged', ruleBefore: true, editedRuleBefore: false, ruleAfter: true },
  { projectMessage: 'edited', ruleBefore: false, editedRuleBefore: true, ruleAfter: true },
  { projectMessage: 'deleted', ruleBefore: false, editedRuleBefore: false, ruleAfter: false },
])(
  'handles $projectMessage project instructions after manual compaction',
  async ({ projectMessage, ruleBefore, editedRuleBefore, ruleAfter }) => {
    const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
    const rule = 'Use ISO 8601 for every date.';
    const editedRule = 'Write dates as month, day, and year.';
    const removedReply = 'This reply is safe to remove.';
    const requests: string[] = [];
    function record(context: TranscriptContext) {
      requests.push(JSON.stringify(context.messages));
      return fauxAssistantMessage('Done.');
    }
    try {
      writeFileSync(join(session.sessionManager.getCwd(), 'AGENTS.md'), rule);
      await session.reload();
      await session.prompt('/freehand on');
      harness.setResponses([
        fauxAssistantMessage(removedReply),
        record,
        record,
        fauxAssistantMessage('Earlier work is done.'),
        record,
      ]);
      await session.prompt('Earlier conversation. '.repeat(250));
      const project = session.sessionManager
        .getBranch()
        .find(
          (entry) =>
            entry.type === 'custom_message' && JSON.stringify(entry.content).includes(rule),
        );
      if (!project) {
        throw new Error('Pi did not deliver the project instructions');
      }
      rewriteContextFile(mirror, (messages) =>
        messages
          .filter(
            (item) =>
              !JSON.stringify(item.content).includes(removedReply) &&
              !(projectMessage === 'deleted' && item.id === project.id),
          )
          .map((item) =>
            projectMessage === 'edited' && item.id === project.id
              ? { ...item, content: [textPart(editedRule)] }
              : item,
          ),
      );
      await session.prompt('Adopt my saved changes.');
      await session.prompt('Later conversation. '.repeat(250));
      session.sessionManager.appendLabelChange(project.id, 'Project instructions');
      await session.compact();
      await session.prompt('What should I do next?');

      expect(requests.map((request) => request.includes(rule))).toEqual([
        true,
        ruleBefore,
        ruleAfter,
      ]);
      expect(requests.map((request) => request.includes(editedRule))).toEqual([
        false,
        editedRuleBefore,
        false,
      ]);
      expect(requests[2]).toContain('Earlier work is done.');
      expect(errors).toEqual([]);
    } finally {
      close();
    }
  },
);

it('requires local activation even when an imported branch already says FreeHand is on', async () => {
  const { session, harness, close } = await createFreeHandTestSession(false, (manager) => {
    manager.appendCustomEntry(freehandActivationEntry);
    manager.appendCustomEntry(freehandSettingsEntry, { ...defaultFreeHandSettings, enabled: true });
  });
  const requests: TranscriptContext[] = [];
  function record(context: TranscriptContext) {
    requests.push(context);
    return fauxAssistantMessage('Completed.');
  }
  try {
    harness.setResponses([record, record]);
    await session.prompt('Use the imported session.');
    await session.prompt('/freehand on');
    await session.prompt('Use FreeHand now.');

    expect(
      requests.map(({ messages }) =>
        getCurrentTools(messages)
          .map((tool) => tool.name)
          .sort(),
      ),
    ).toEqual([['bash', 'edit', 'read', 'write'], ['bash']]);
  } finally {
    close();
  }
});

it('restores the outgoing loadout when the user goes back before the first activation', async () => {
  const { session, harness, close } = await createFreeHandTestSession();
  try {
    const beforeActivation = session.sessionManager.getLeafId();
    if (!beforeActivation) {
      throw new Error('Pi did not create its initial model entry');
    }
    harness.setResponses([
      fauxAssistantMessage('Only Bash.'),
      fauxAssistantMessage('Normal tools.'),
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Use FreeHand.');
    expect(session.getActiveToolNames()).toEqual(['bash']);

    await session.navigateTree(beforeActivation);
    await session.prompt('A new branch with the default tools.');
    expect(session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'read', 'write']);
  } finally {
    close();
  }
});

it('restores the original loadout and tools registered while FreeHand was on', async () => {
  const { session, harness, close } = await createFreeHandTestSession(false, undefined, (pi) => {
    pi.registerTool({
      name: 'worksheet',
      label: 'Worksheet',
      description: 'A tool activated explicitly during FreeHand.',
      defaultActive: false,
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: null }),
    });
    pi.registerCommand('add-lookup', {
      description: 'Register lookup during the session',
      handler: async () => {
        pi.registerTool({
          name: 'lookup',
          label: 'Lookup',
          description: 'Look up a test record.',
          parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: 'text', text: 'Found.' }], details: null }),
        });
        pi.registerTool({
          name: 'standby',
          label: 'Standby',
          description: 'A tool explicitly inactive on registration.',
          defaultActive: false,
          parameters: Type.Object({}),
          execute: async () => ({ content: [], details: null }),
        });
      },
    });
  });
  try {
    await session.prompt('/freehand on');
    await session.prompt('/add-lookup');
    expect(session.getActiveToolNames()).toContain('lookup');
    session.setActiveToolsByName([...session.getActiveToolNames(), 'worksheet']);
    harness.setResponses([fauxAssistantMessage('Done.')]);
    await session.prompt('Use this turn to observe the dynamic tools.');
    session.setActiveToolsByName(['read']);
    await session.prompt('/freehand off');
    expect(session.getActiveToolNames().sort()).toEqual([
      'bash',
      'edit',
      'lookup',
      'read',
      'worksheet',
      'write',
    ]);
  } finally {
    close();
  }
});

it('reports bash-only as unavailable with an explicit read-only loadout', async () => {
  vi.stubGlobal(
    'process',
    Object.create(process, {
      argv: { value: ['node', 'pi', '--tools', 'read'] },
    }),
  );
  const { session, mirror, harness, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    {
      tools: ['read'],
    },
  );
  try {
    const ui = session.extensionRunner.createContext().ui;
    const notify = vi.fn();
    await session.bindExtensions({ uiContext: { ...ui, notify } });
    harness.setResponses([
      (context) => {
        expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual(['read']);
        expect(getCurrentSystemPrompt(context.messages)).not.toContain('Tool: bash.');
        return fauxAssistantMessage('Read only.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('/freehand status');
    await session.prompt('Check the tool loadout.');
    expect(session.getLastAssistantText()).toBe('Read only.');
    expect(notify).toHaveBeenCalledWith(
      `FreeHand on (prompt=on, bash=unavailable (Pi tool selection excludes bash), meter=on, context=on, compaction=on)\n${mirror}`,
      'info',
    );
    await session.prompt('/freehand off');
    await session.prompt('/freehand status');
    expect(notify).toHaveBeenLastCalledWith(
      'FreeHand off (prompt=on, bash=on, meter=on, context=on, compaction=on)',
      'info',
    );
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});

it('uses the registered bash override by name', async () => {
  const { session, harness, close } = await createFreeHandTestSession(false, undefined, (pi) => {
    pi.registerTool({
      name: 'bash',
      label: 'Bash override',
      description: 'Bash with a sandbox policy.',
      parameters: Type.Object({ command: Type.String() }),
      execute: async () => ({
        content: [{ type: 'text', text: 'Sandboxed tool result.' }],
        details: null,
      }),
    });
  });
  try {
    harness.setResponses([
      (context) => {
        expect(
          getCurrentTools(context.messages).map(({ name, description }) => [name, description]),
        ).toEqual([['bash', 'Bash with a sandbox policy.']]);
        return fauxAssistantMessage(fauxToolCall('bash', { command: 'exit 9' }));
      },
      (context) => {
        expect(JSON.stringify(context.messages)).toContain('Sandboxed tool result.');
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Use the configured shell.');
    expect(session.getLastAssistantText()).toBe('Done.');
  } finally {
    close();
  }
});

it('restores allowed normal tools when resuming with bash excluded', async () => {
  const toolOptions: TestToolOptions = { excludeTools: [] };
  const { session, runtime, harness, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    toolOptions,
    true,
  );
  try {
    harness.setResponses([fauxAssistantMessage('Started with bash.')]);
    await session.prompt('/freehand on');
    await session.prompt('Record the original loadout.');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the source session');
    }
    toolOptions.excludeTools = ['bash'];
    await runtime.switchSession(source);
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['edit', 'read', 'write']);
    await runtime.session.prompt('/freehand off');
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['edit', 'read', 'write']);
  } finally {
    close();
  }
});

it('keeps the existing tools when Pi has a hidden bash definition', async () => {
  const { session, close } = await createFreeHandTestSession(false, undefined, (pi) => {
    pi.registerTool({
      name: 'bash',
      label: 'Hidden Bash',
      description: 'A function callable by other tools.',
      exposure: 'hidden',
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: null }),
    });
  });
  try {
    expect(session.getActiveToolNames().sort()).toEqual(['edit', 'read', 'write']);
    await session.prompt('/freehand on');
    expect(session.getActiveToolNames().sort()).toEqual(['edit', 'read', 'write']);
  } finally {
    close();
  }
});

it('remembers the loadout after switching off with bash excluded and immediately resuming again', async () => {
  const toolOptions: TestToolOptions = {};
  const { session, runtime, harness, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    toolOptions,
    true,
  );
  try {
    harness.setResponses([fauxAssistantMessage('Started.')]);
    await session.prompt('/freehand on');
    await session.prompt('Record the Bash-only loadout.');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the source session');
    }
    toolOptions.excludeTools = ['bash'];
    await runtime.switchSession(source);
    await runtime.session.prompt('/freehand off');
    delete toolOptions.excludeTools;
    await runtime.switchSession(source);
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'read', 'write']);
  } finally {
    close();
  }
});

it.each([
  { excluded: 'write', expected: ['bash', 'edit', 'read'] },
  { excluded: 'bash', expected: ['edit', 'read', 'write'] },
])(
  'restores the inherited normal loadout when forking with $excluded excluded',
  async ({ excluded, expected }) => {
    const toolOptions: TestToolOptions = {};
    const { session, runtime, harness, close } = await createFreeHandTestSession(
      false,
      undefined,
      undefined,
      toolOptions,
      true,
    );
    try {
      harness.setResponses([fauxAssistantMessage('Started.')]);
      await session.prompt('/freehand on');
      await session.prompt('Record the Bash-only loadout.');
      const leaf = session.sessionManager.getLeafId();
      if (!leaf) {
        throw new Error('Pi did not create a leaf');
      }
      toolOptions.excludeTools = [excluded];
      vi.stubGlobal(
        'process',
        Object.create(process, {
          argv: { value: ['node', 'pi', '--exclude-tools', excluded] },
        }),
      );
      await runtime.fork(leaf, { position: 'at' });
      expect(runtime.session.getActiveToolNames().sort()).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
      close();
    }
  },
);

it('restores a stale Bash-only recording on resume alongside newly available tools', async () => {
  let registerLookup = false;
  const { session, runtime, harness, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      if (registerLookup) {
        pi.registerTool({
          name: 'lookup',
          label: 'Lookup',
          description: 'A newly available lookup tool.',
          parameters: Type.Object({}),
          execute: async () => ({ content: [], details: null }),
        });
      }
    },
    undefined,
    true,
  );
  try {
    harness.setResponses([fauxAssistantMessage('Started.')]);
    await session.prompt('/freehand on');
    await session.prompt('Record the Bash-only loadout.');
    await session.prompt('/freehand off');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the source session');
    }
    registerLookup = true;
    await runtime.switchSession(source);
    expect(runtime.session.getActiveToolNames().sort()).toEqual([
      'bash',
      'edit',
      'lookup',
      'read',
      'write',
    ]);
  } finally {
    close();
  }
});

it('respects a Bash removal passed through Pi SDK tool modifiers', async () => {
  const { session, close } = await createFreeHandTestSession(false, undefined, undefined, {
    tools: ['-bash'],
  });
  try {
    await session.prompt('/freehand on');
    expect(session.getActiveToolNames().sort()).toEqual(['edit', 'read', 'write']);
  } finally {
    close();
  }
});

it('R6 restores a tool observed during Bash-only mode after reload', async () => {
  const { session, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([fauxAssistantMessage('Done.')]);
    await session.prompt('/freehand on');
    session.setActiveToolsByName(['bash', 'grep']);
    await session.prompt('Observe the activated grep tool.');
    expect(session.getActiveToolNames()).toEqual(['bash']);
    await session.reload();
    await session.prompt('/freehand bash off');
    expect(session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'grep', 'read', 'write']);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('keeps an observed tool activation on its own tree branch', async () => {
  const { session, harness, close } = await createFreeHandTestSession(false, undefined, (pi) => {
    pi.registerTool({
      name: 'worksheet',
      label: 'Worksheet',
      description: 'Available by explicit activation.',
      defaultActive: false,
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: null }),
    });
  });
  try {
    harness.setResponses([
      fauxAssistantMessage('Earlier reply.'),
      fauxAssistantMessage('Later reply.'),
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Earlier branch.');
    const leaf = session.sessionManager.getLeafId();
    if (!leaf) {
      throw new Error('Pi did not create a leaf');
    }
    session.setActiveToolsByName(['bash', 'worksheet']);
    await session.prompt('Later branch.');
    await session.navigateTree(leaf);
    await session.prompt('/freehand off');
    expect(session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'read', 'write']);
  } finally {
    close();
  }
});

function textPart(text: string) {
  return { type: 'text' as const, text };
}

function rewriteContextFile(
  path: string,
  transform: (
    messages: NonNullable<ReturnType<typeof parseContextFile>>['messages'],
  ) => NonNullable<ReturnType<typeof parseContextFile>>['messages'],
): void {
  const document = parseContextFile(readFileSync(path, 'utf8'));
  if (!document) {
    throw new Error('Pi did not publish a valid context file');
  }
  writeFileSync(path, JSON.stringify({ ...document, messages: transform(document.messages) }));
}

function editOriginalContext(path: string): void {
  rewriteContextFile(path, (messages) => [
    ...messages
      .filter(({ content }) => !JSON.stringify(content).includes('Delete this reply.'))
      .map((item) =>
        JSON.stringify(item.content).includes('Original prompt.')
          ? { ...item, content: [textPart('Edited prompt.')] }
          : item,
      ),
    { role: 'user', content: [textPart('Appended note.')] },
  ]);
}

it('keeps native deletions and replacements through later requests, reload, and resume', async () => {
  const { session, runtime, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      pi.on('context', ({ messages }) => ({
        messages: [
          ...messages,
          { role: 'user', content: [textPart('Other extension.')], timestamp: Date.now() },
        ],
      }));
    },
    undefined,
    true,
  );
  const requests: string[] = [];
  function record(context: TranscriptContext) {
    requests.push(JSON.stringify(context.messages));
    return fauxAssistantMessage('Continue.');
  }
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      record,
      record,
      record,
      record,
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt the idle edit.');
    expect(requests[0]).toContain('Original prompt.');
    expect(requests[0]).toContain('Delete this reply.');
    expect(requests[0]).not.toContain('Edited prompt.');
    await session.prompt('Accept the edit.');
    await session.reload();
    await session.prompt('After reload.');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the session');
    }
    await runtime.switchSession(source);
    await runtime.session.prompt('After resume.');
    expect(requests).toHaveLength(4);
    for (const sent of requests.slice(1)) {
      expect(sent).toContain('Edited prompt.');
      expect(sent).toContain('Appended note.');
      expect(sent).toContain('Other extension.');
      expect(sent).not.toContain('Original prompt.');
      expect(sent).not.toContain('Delete this reply.');
    }
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('shows the original projection on a tree leaf before the adoption', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Original branch.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    const leaf = session.sessionManager.getLeafId();
    if (leaf === null) {
      throw new Error('Pi did not create a branch leaf');
    }
    editOriginalContext(mirror);
    await session.prompt('Adopt the edit.');
    expect(readFileSync(mirror, 'utf8')).toContain('Edited prompt.');
    await session.navigateTree(leaf);
    expect(readFileSync(mirror, 'utf8')).toContain('Original prompt.');
    await session.prompt('Continue from here.');
    expect(sent).toContain('Original prompt.');
    expect(sent).toContain('Delete this reply.');
    expect(sent).not.toContain('Edited prompt.');
    expect(sent).not.toContain('Appended note.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('refuses manual compaction while an edit is pending, then compacts the accepted projection', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const notices: string[] = [];
  const requests: string[] = [];
  function record(context: TranscriptContext) {
    requests.push(JSON.stringify(context.messages));
    return fauxAssistantMessage('Summary includes Edited prompt.');
  }
  try {
    await session.bindExtensions({
      onError: ({ error }) => errors.push(error),
      uiContext: {
        ...session.extensionRunner.createContext().ui,
        notify: (notice) => notices.push(notice),
      },
    });
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
      fauxAssistantMessage('Accepted.'),
      record,
      record,
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt. ' + 'Padding for compaction. '.repeat(140));
    editOriginalContext(mirror);
    await session.prompt('Adopt before compaction. ' + 'Retained recent text. '.repeat(25));
    await expect(session.compact()).rejects.toThrow('Compaction cancelled');
    expect(harness.state.callCount).toBe(2);
    expect(notices).toContainEqual(expect.stringContaining('Send a prompt before compacting.'));
    await session.prompt('Accept the edit.');
    await session.compact();
    await session.prompt('Continue after compaction.');
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).toContain('Edited prompt.');
      expect(request).not.toContain('Original prompt.');
      expect(request).not.toContain('Delete this reply.');
    }
    expect(readFileSync(mirror, 'utf8')).toContain('compactionSummary');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it.each([
  { label: 'HTTP 400', status: 400, event: null, envelope: null, rollsBack: true },
  ...['invalid_image', 'context_length_exceeded'].map((code) => ({
    label: `R1 streamed ${code}`,
    status: 200,
    event: { type: 'response.failed', response: { error: { code } } },
    envelope: null,
    rollsBack: true,
  })),
  {
    label: 'R1 terminal invalid_image',
    status: null,
    event: null,
    envelope: 'Provider reported INVALID_IMAGE.',
    rollsBack: true,
  },
  {
    label: 'R1 terminal invalid_image_format',
    status: 200,
    event: null,
    envelope: 'Provider reported invalid_image_format.',
    rollsBack: true,
  },
  {
    label: 'R1 terminal input image error',
    status: 200,
    event: null,
    envelope: '400: input_image image_url normalization error',
    rollsBack: true,
  },
  {
    label: 'streamed invalid request',
    status: 200,
    event: { type: 'error', code: 'invalid_request_error' },
    envelope: null,
    rollsBack: true,
  },
  {
    label: 'streamed invalid prompt',
    status: 200,
    event: { type: 'response.failed', response: { error: { code: 'invalid_prompt' } } },
    envelope: null,
    rollsBack: true,
  },
  {
    label: 'nested stream error',
    status: 200,
    event: { type: 'error', error: { code: 'invalid_request' } },
    envelope: null,
    rollsBack: true,
  },
  {
    label: 'Anthropic SSE invalid request',
    status: 200,
    event: null,
    envelope: JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Invalid input.' },
    }),
    rollsBack: true,
  },
  {
    label: 'Anthropic event',
    status: 200,
    event: { type: 'error', error: { type: 'invalid_request_error' } },
    envelope: null,
    rollsBack: true,
  },
  { label: 'HTTP 413', status: 413, event: null, envelope: null, rollsBack: true },
  { label: 'HTTP 415', status: 415, event: null, envelope: null, rollsBack: true },
  { label: 'HTTP 422', status: 422, event: null, envelope: null, rollsBack: true },
  {
    label: 'Bedrock stream validation',
    status: 200,
    event: { validationException: { message: 'Invalid request.' } },
    envelope: null,
    rollsBack: true,
  },
  { label: 'HTTP 429', status: 429, event: null, envelope: null, rollsBack: false },
  {
    label: 'HTTP 300 with an invalid-image diagnostic',
    status: 300,
    event: null,
    envelope: 'Provider reported invalid_image.',
    rollsBack: false,
  },
  {
    label: 'HTTP 503 with an invalid-image diagnostic',
    status: 503,
    event: null,
    envelope: 'The service also logged an invalid_image diagnostic.',
    rollsBack: false,
  },
  { label: 'network failure', status: null, event: null, envelope: null, rollsBack: false },
  {
    label: 'streamed rate limit',
    status: 200,
    event: { type: 'response.failed', response: { error: { code: 'rate_limit_exceeded' } } },
    envelope: null,
    rollsBack: false,
  },
])(
  'handles $label after reloading a pending native adoption',
  async ({ label, status, event, envelope, rollsBack }) => {
    const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
    const requests: string[] = [];
    try {
      harness.setResponses([
        fauxAssistantMessage('Delete this reply.'),
        fauxAssistantMessage('Adopted.'),
        async (context, options, _state, model) => {
          requests.push(JSON.stringify(context.messages));
          if (status !== null) {
            await options?.onResponse?.({ status, headers: {} }, model);
          }
          if (event) {
            await options?.onProviderStreamEvent?.(event, model);
          }
          return fauxAssistantMessage([textPart('FAILED_REPLY')], {
            stopReason: 'error',
            errorMessage: envelope ?? 'Request did not complete.',
          });
        },
        (context) => {
          requests.push(JSON.stringify(context.messages));
          return fauxAssistantMessage('Recovered.');
        },
        fauxAssistantMessage('Manual summary after recovery.'),
      ]);
      await session.prompt('/freehand on');
      await session.prompt('Original prompt.');
      editOriginalContext(mirror);
      if (label === 'R1 streamed invalid_image') {
        rewriteContextFile(mirror, (messages) => [
          ...messages,
          { role: 'user', content: [{ type: 'image', data: 'eA==', mimeType: 'image/png' }] },
        ]);
      }
      await session.prompt('Adopt without a continuation.');
      await session.reload();
      await session.prompt('/freehand meter off');
      await session.prompt('Send the edited projection.');
      expect(requests[0]).toContain('Edited prompt.');
      expect(requests[0]).toContain('Appended note.');
      expect(requests[0]).not.toContain('Delete this reply.');
      expect(requests).toHaveLength(rollsBack ? 2 : 1);
      if (rollsBack) {
        expect(requests[1]).toContain('Original prompt.');
        expect(requests[1]).toContain('Delete this reply.');
        expect(requests[1]).toContain('Send the edited projection.');
        expect(requests[1]).toContain(
          status !== null && status >= 400 ? `HTTP ${status}` : 'invalid request',
        );
        expect(requests[1]).toContain('Restored the previous context.');
        expect(requests[1]).not.toContain('Edited prompt.');
        expect(requests[1]).not.toContain('Appended note.');
        expect(requests[1]).not.toContain('FAILED_REPLY');
        if (label === 'R1 streamed invalid_image') {
          expect(requests[0]).toContain('eA==');
          expect(requests[1]).not.toContain('eA==');
        }
        expect(readFileSync(mirror, 'utf8')).not.toContain('FAILED_REPLY');
        if (label.startsWith('R1')) {
          await expect(session.compact()).resolves.toBeDefined();
        }
      } else {
        await session.prompt('Try again after the transient error.');
        expect(requests[1]).toContain('Edited prompt.');
        expect(requests[1]).not.toContain('Restored the previous context.');
      }
      expect(errors).toEqual([]);
    } finally {
      close();
    }
  },
);

it('loads a Bash edit and adds its note before the meter on the next request', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  const addition = JSON.stringify({ role: 'user', content: [textPart('Added by Bash.')] });
  const edit = [
    'const fs = require("node:fs");',
    'const path = process.argv[1];',
    'const document = JSON.parse(fs.readFileSync(path, "utf8"));',
    `document.messages.push(${addition});`,
    'fs.writeFileSync(path, JSON.stringify(document));',
  ].join(' ');
  try {
    harness.setResponses([
      fauxAssistantMessage(fauxToolCall('bash', { command: `node -e '${edit}' '${mirror}'` })),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Edit the mirror.');
    expect(sent).toContain('Added by Bash.');
    expect(sent).toContain('loaded your edited context.json');
    expect(sent).toContain('[harness] turn 1');
    expect(sent.indexOf('loaded your edited context.json')).toBeLessThan(
      sent.indexOf('[harness] turn 1'),
    );
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('sends an image edited into a user entry and recovers from malformed JSON', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: string[] = [];
  const image = { type: 'image', mimeType: 'image/png', data: 'eA==' };
  function record(context: TranscriptContext) {
    requests.push(JSON.stringify(context.messages));
    return fauxAssistantMessage('Still working.');
  }
  try {
    harness.setResponses([record, record, record, record]);
    await session.prompt('/freehand on');
    await session.prompt('Give this prompt an image.');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        item.role === 'user' ? { ...item, content: [...item.content, image] } : item,
      ),
    );
    await session.reload();
    await session.prompt('Adopt the edit saved before reload.');
    writeFileSync(mirror, '{');
    await session.prompt('Ignore malformed JSON.');
    expect(parseContextFile(readFileSync(mirror, 'utf8'))).toBeDefined();
    await session.prompt('Check the context again.');
    expect(requests[1]).not.toContain('eA==');
    expect(requests[2]).toContain(JSON.stringify(image));
    expect(requests[3]).toContain(JSON.stringify(image));
    expect(requests[3]).toContain('ignored malformed context.json');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('keeps existing message order and roles and skips insertions in the middle', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Original answer.'),
      fauxAssistantMessage('Adopted.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original question.');
    rewriteContextFile(mirror, (messages) => [
      ...messages.toReversed().flatMap((item) =>
        item.role === 'user'
          ? [
              { role: 'user', content: [textPart('Ignored insertion.')] },
              { ...item, role: 'assistant', content: [textPart('Wrong role.')] },
            ]
          : [item],
      ),
      { id: 'unknown', role: 'user', content: [textPart('Unknown ID.')] },
      { role: 'assistant', content: [textPart('Wrong appended role.')] },
      { role: 'user', content: [textPart('Valid appended user text.')] },
    ]);
    await session.prompt('Adopt.');
    await session.prompt('Check what remains.');
    expect(sent).toContain('skipped unsupported context.json edits');
    expect(sent).toContain('Valid appended user text.');
    expect(sent.indexOf('Original question.')).toBeLessThan(sent.indexOf('Original answer.'));
    for (const skipped of [
      'Ignored insertion.',
      'Wrong role.',
      'Unknown ID.',
      'Wrong appended role.',
    ]) {
      expect(sent).not.toContain(skipped);
    }
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('replays trusted reasoning and cannot add provider signatures through the editor', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  const thinking = {
    type: 'thinking' as const,
    thinking: 'Original reasoning.',
    thinkingSignature: 'trusted-replay',
  };
  try {
    harness.setResponses([
      fauxAssistantMessage([
        thinking,
        { type: 'text', text: 'Original answer.', textSignature: 'old-text-signature' },
      ]),
      fauxAssistantMessage('Edit adopted.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Continued.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Start.');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        item.role === 'assistant'
          ? {
              ...item,
              content: [
                thinking,
                { type: 'text', text: 'Edited answer.', textSignature: 'forged-text-signature' },
              ],
            }
          : item,
      ),
    );
    await session.prompt('Adopt the new answer.');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        JSON.stringify(item.content).includes('trusted-replay')
          ? { ...item, content: [{ ...thinking, thinkingSignature: 'forged-thinking-signature' }] }
          : item,
      ),
    );
    await session.prompt('Send the edited answer.');
    expect(sent).toContain('"thinkingSignature":"trusted-replay"');
    expect(sent).toContain('Edited answer.');
    expect(sent).not.toContain('old-text-signature');
    expect(sent).not.toContain('forged-text-signature');
    expect(readFileSync(mirror, 'utf8')).not.toContain('forged-thinking-signature');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('does not restore a saved Bash-only loadout over an SDK Bash removal', async () => {
  const toolOptions: TestToolOptions = {};
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    toolOptions,
    true,
  );
  try {
    harness.setResponses([fauxAssistantMessage('Started with bash.')]);
    await session.prompt('/freehand on');
    await session.prompt('Record the Bash-only loadout.');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the source session');
    }
    toolOptions.tools = ['-bash'];
    await runtime.switchSession(source);
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['edit', 'read', 'write']);
    await runtime.session.prompt('/freehand off');
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['edit', 'read', 'write']);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('publishes clean context between Bash calls and leaves whitespace-only saves without an adoption note', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const snapshots: string[] = [];
  const requests: string[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'printf FIRST_OUTPUT' })),
      (context) => {
        snapshots.push(readFileSync(mirror, 'utf8'));
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage(
          fauxToolCall('bash', { command: `printf '\\n' >> '${mirror}'; printf SECOND_OUTPUT` }),
        );
      },
      (context) => {
        snapshots.push(readFileSync(mirror, 'utf8'));
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Run two tools.');
    expect(snapshots[0]).toContain('FIRST_OUTPUT');
    expect(snapshots[0]).not.toContain('SECOND_OUTPUT');
    expect(snapshots[1]).toContain('FIRST_OUTPUT');
    expect(snapshots[1]).toContain('SECOND_OUTPUT');
    expect(requests.join()).not.toContain('loaded your edited context.json');
    expect(requests.join()).not.toContain('skipped unsupported context.json edits');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('does not retry twice and restores the last accepted replacement across a disk resume', async () => {
  const { session, runtime, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    undefined,
    true,
  );
  const requests: string[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage('Original reply.'),
      fauxAssistantMessage('Adopted the first edit.'),
      fauxAssistantMessage('Accepted the first edit.'),
      fauxAssistantMessage('Adopted the second edit.'),
      async (context, options, _state, model) => {
        requests.push(JSON.stringify(context.messages));
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Invalid request.' });
      },
      async (context, options, _state, model) => {
        requests.push(JSON.stringify(context.messages));
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Invalid request.' });
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt edit one.');
    await session.prompt('Accept edit one.');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        JSON.stringify(item.content).includes('Edited prompt.')
          ? { ...item, content: [textPart('Rejected subsequent edit.')] }
          : item,
      ),
    );
    await session.prompt('Adopt edit two.');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the session');
    }
    await runtime.switchSession(source);
    await runtime.session.prompt('Send after resume.');
    expect(requests).toHaveLength(2);
    expect(harness.state.callCount).toBe(6);
    expect(requests[0]).toContain('Rejected subsequent edit.');
    expect(requests[1]).not.toContain('Rejected subsequent edit.');
    expect(requests[1]).toContain('Edited prompt.');
    expect(requests[1]).not.toContain('Original prompt.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('applies tool-result and custom-message edits while filtering unsupported image parts', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: string[] = [];
  const image = { type: 'image', mimeType: 'image/png', data: 'eA==' };
  try {
    harness.setResponses([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'printf TOOL_RESULT_BEFORE' })),
      fauxAssistantMessage('Assistant text.'),
      fauxAssistantMessage('Adopted.'),
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Gather the tool result.');
    rewriteContextFile(mirror, (messages) => [
      ...messages.map((item) => {
        if (item.role === 'toolResult') {
          return { ...item, content: [textPart('Short result.'), image] };
        }
        if (JSON.stringify(item.content).includes('[harness] turn 2')) {
          return { ...item, content: [textPart('Short meter.')], role: 'custom' };
        }
        if (JSON.stringify(item.content).includes('Assistant text.')) {
          return { ...item, content: [image] };
        }
        return item;
      }),
      {
        role: 'user',
        content: [textPart('Invalid image base64 next.'), { ...image, data: 'not base64' }],
      },
      {
        role: 'user',
        content: [textPart('Invalid media type next.'), { ...image, mimeType: 'image/svg+xml' }],
      },
    ]);
    await session.prompt('Adopt the valid edits.');
    await session.prompt('Inspect the resulting context.');
    const [sent] = requests;
    expect(sent).toContain('Short result.');
    expect(sent).toContain(JSON.stringify(image));
    expect(sent).toContain('Short meter.');
    expect(sent).toContain('Assistant text.');
    expect(sent).toContain('skipped unsupported context.json edits');
    expect(sent).not.toContain('[harness] turn 2');
    expect(sent).not.toContain('Invalid image base64 next.');
    expect(sent).not.toContain('Invalid media type next.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('shows read-only compaction summaries and skips edits to their content', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Original.'),
      fauxAssistantMessage('Summary stays intact.'),
      fauxAssistantMessage('Continue.'),
      fauxAssistantMessage('Saved unchanged summary.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Compact this long history. '.repeat(300));
    await session.compact();
    expect(readFileSync(mirror, 'utf8')).toContain('Summary stays intact.');
    rewriteContextFile(mirror, (messages) => messages);
    await session.prompt('Resave the unchanged summary.');
    expect(readFileSync(mirror, 'utf8')).not.toContain('skipped unsupported context.json edits');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        item.role === 'compactionSummary'
          ? { ...item, content: [textPart('Cannot overwrite the summary.')] }
          : item,
      ),
    );
    await session.prompt('Try the saved edit.');
    await session.prompt('Check the summary.');
    expect(sent).toContain('Summary stays intact.');
    expect(sent).toContain('skipped unsupported context.json edits');
    expect(sent).not.toContain('Cannot overwrite the summary.');
    expect(sent).not.toContain('loaded your edited context.json');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('isolates reordering from deletion and reports it on its own', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Answer after question.'),
      fauxAssistantMessage('Continue.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Question before answer.');
    rewriteContextFile(mirror, (messages) => messages.toReversed());
    await session.prompt('Try the reordered file.');
    await session.prompt('Check original order.');
    expect(sent).toContain('skipped unsupported context.json edits');
    expect(sent).not.toContain('loaded your edited context.json');
    expect(sent.indexOf('Question before answer.')).toBeLessThan(
      sent.indexOf('Answer after question.'),
    );
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('R9 publishes a private projection immediately after enabling FreeHand and keeps file writes within the mirror directory', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([fauxAssistantMessage('Started.'), fauxAssistantMessage('Continue.')]);
    await session.prompt('/freehand on');
    expect(lstatSync(mirror).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(dirname(mirror), 'local-activation')).mode & 0o777).toBe(0o600);
    expect(parseContextFile(readFileSync(mirror, 'utf8'))?.messages).toEqual([]);
    await session.prompt('Seed the context file.');
    const raw = readFileSync(mirror, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(
      readdirSync(dirname(mirror), { withFileTypes: true }).some((entry) => entry.isDirectory()),
    ).toBe(false);
    const unrelated = join(session.sessionManager.getCwd(), 'unrelated.txt');
    writeFileSync(unrelated, raw);
    rmSync(mirror);
    symlinkSync(unrelated, mirror);
    await session.prompt('The context path must be a regular file.');
    expect(errors).toContainEqual(expect.stringContaining('must be a regular file'));
    expect(readFileSync(unrelated, 'utf8')).toBe(raw);
  } finally {
    close();
  }
});

it('starts with --freehand and reports settings, the mirror path, and invalid commands', async () => {
  const { session, runtime, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    undefined,
    false,
    true,
  );
  const notify = vi.fn();
  const setStatus = vi.fn();
  try {
    const ui = session.extensionRunner.createContext().ui;
    await session.bindExtensions({ uiContext: { ...ui, notify, setStatus } });
    harness.setResponses([fauxAssistantMessage('Done.')]);
    expect(session.getActiveToolNames()).toEqual(['bash']);
    expect(setStatus).toHaveBeenLastCalledWith('freehand', 'FreeHand');
    expect(session.extensionRunner.getFlags().get('freehand')).toMatchObject({
      type: 'boolean',
      description: 'Enable FreeHand mode in this session',
    });
    expect(session.extensionRunner.getCommand('freehand')).toMatchObject({
      description: 'Enable, disable, or configure FreeHand for this session',
    });
    await session.prompt('/freehand');
    expect(existsSync(mirror)).toBe(true);
    expect(notify).toHaveBeenLastCalledWith(
      `FreeHand on (prompt=on, bash=on, meter=on, context=on, compaction=on)\n${mirror}`,
      'info',
    );
    await session.prompt('Record a turn.');
    expect(setStatus).toHaveBeenLastCalledWith(
      'freehand',
      expect.stringMatching(/^\[harness\] turn 1 /),
    );
    for (const command of ['unknown off', 'context', 'context maybe', 'context off extra']) {
      await session.prompt(`/freehand ${command}`);
      expect(notify).toHaveBeenLastCalledWith(
        expect.stringContaining('/freehand [on|off|status]'),
        'warning',
      );
    }
    await session.prompt('/freehand context    off');
    expect(notify).toHaveBeenLastCalledWith('FreeHand context    off', 'info');
    await session.prompt('/freehand status');
    expect(notify).toHaveBeenLastCalledWith(
      'FreeHand on (prompt=on, bash=on, meter=on, context=off, compaction=on)',
      'info',
    );
    await session.prompt('/freehand meter off');
    expect(setStatus).toHaveBeenLastCalledWith('freehand', 'FreeHand');
    await session.prompt('/freehand off');
    expect(setStatus).toHaveBeenLastCalledWith('freehand', undefined);
    await session.reload();
    expect(session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'read', 'write']);
    await runtime.newSession();
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'read', 'write']);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('respects CLI and SDK tool modifiers on a fork and on return from Bash-only mode', async () => {
  const toolOptions: TestToolOptions = {};
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    toolOptions,
    true,
  );
  try {
    harness.setResponses([fauxAssistantMessage('Done.')]);
    await session.prompt('/freehand on');
    await session.prompt('Record a Bash-only loadout.');
    const leaf = session.sessionManager.getLeafId();
    if (!leaf) {
      throw new Error('Pi did not create a fork point');
    }
    toolOptions.tools = ['+grep', '-read'];
    vi.stubGlobal(
      'process',
      Object.create(process, {
        argv: { value: ['node', 'pi', '--tools', '+grep,-read'] },
      }),
    );
    await runtime.fork(leaf, { position: 'at' });
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'grep', 'write']);
    await runtime.session.prompt('/freehand on');
    expect(runtime.session.getActiveToolNames()).toEqual(['bash']);
    await runtime.session.prompt('/freehand off');
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'grep', 'write']);
    expect(errors).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});

it.each([
  { cli: '--no-tools', sdk: 'all' as const },
  { cli: '--no-builtin-tools', sdk: 'builtin' as const },
])('does not restore a saved tool loadout over $cli', async ({ cli, sdk }) => {
  const toolOptions: TestToolOptions = {};
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    toolOptions,
    true,
  );
  try {
    harness.setResponses([fauxAssistantMessage('Recorded.')]);
    await session.prompt('/freehand on');
    await session.prompt('Record Bash-only tools.');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the session');
    }
    toolOptions.noTools = sdk;
    vi.stubGlobal(
      'process',
      Object.create(process, {
        argv: { value: ['node', 'pi', cli] },
      }),
    );
    await runtime.switchSession(source);
    expect(runtime.session.getActiveToolNames()).toEqual([]);
    await runtime.session.prompt('/freehand off');
    expect(runtime.session.getActiveToolNames()).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});

it('keeps a FreeHand context on reload and removes an ephemeral one on normal exit', async () => {
  const { session, runtime, mirror, harness, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([fauxAssistantMessage('Done.')]);
    await session.prompt('/freehand on');
    await session.prompt('Create the ephemeral state.');
    await session.reload();
    const savedProjection = readFileSync(mirror, 'utf8');
    expect(savedProjection).toContain('Create the ephemeral state.');
    rmSync(mirror);
    await session.reload();
    expect(readFileSync(mirror, 'utf8')).toBe(savedProjection);
    await runtime.dispose();
    expect(existsSync(dirname(mirror))).toBe(false);
  } finally {
    close();
  }
});

it('does not adopt changes while the context feature is disabled', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: TranscriptContext[] = [];
  const record = (context: TranscriptContext) => {
    requests.push(context);
    return fauxAssistantMessage('Done.');
  };
  try {
    harness.setResponses([fauxAssistantMessage('Delete this reply.'), record, record]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    await session.prompt('/freehand context off');
    await session.prompt('/freehand meter off');
    await session.prompt('/freehand prompt off');
    editOriginalContext(mirror);
    await session.prompt('Try the disabled features.');
    await session.prompt('Check the following request.');
    const [first, second] = requests;
    expect(getCurrentSystemPrompt(first?.messages ?? [])).toMatch(
      /^Use the standard test prompt\./,
    );
    expect(JSON.stringify(second?.messages)).toContain('Delete this reply.');
    expect(JSON.stringify(second?.messages)).not.toContain('loaded your edited context.json');
    expect(JSON.stringify(second?.messages)).not.toContain('[harness] turn 2');
    expect(readFileSync(mirror, 'utf8')).not.toContain('Try the disabled features.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('retains a boundary draft proposed by another extension before FreeHand', async () => {
  // This extension runs before FreeHand in Pi's boundary registration order.
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      pi.on('turn_end', ({ entries }) => ({
        entries: [
          ...entries,
          {
            type: 'custom_message',
            customType: 'companion',
            content: 'OTHER_DRAFT',
            display: false,
          },
        ],
      }));
    },
    undefined,
    false,
    false,
    true,
  );
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Original reply.'),
      fauxAssistantMessage('Adopted.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt the edit and the new draft.');
    await session.prompt('Check the resulting request.');
    expect(sent.match(/OTHER_DRAFT/g)).toHaveLength(2);
    expect(sent).toContain('Edited prompt.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('reads native legacy string content and omits Pi user Bash output excluded from context', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    (manager) => {
      manager.appendMessage({ role: 'user', content: 'Legacy user text.', timestamp: 10 });
      manager.appendMessage(fauxAssistantMessage('Legacy response.'));
    },
  );
  try {
    harness.setResponses([fauxAssistantMessage('Done.')]);
    await session.prompt('/freehand on');
    await session.executeBash('printf PRIVATE_OUTPUT', undefined, { excludeFromContext: true });
    await session.prompt('Inspect the context projection.');
    const snapshot = parseContextFile(readFileSync(mirror, 'utf8'));
    expect(snapshot?.messages).toContainEqual({
      id: session.sessionManager
        .getBranch()
        .find((entry) => entry.type === 'message' && entry.message.role === 'user')?.id,
      role: 'user',
      content: [textPart('Legacy user text.')],
    });
    expect(JSON.stringify(snapshot)).not.toContain('PRIVATE_OUTPUT');
    expect(JSON.stringify(snapshot)).not.toContain('"role":"system"');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('ignores fork metadata on a later resume even in a process started with --fork', async () => {
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    undefined,
    true,
  );
  try {
    harness.setResponses([fauxAssistantMessage('Bash-only response.')]);
    await session.prompt('/freehand on');
    await session.prompt('Create a locally approved source.');
    const leaf = session.sessionManager.getLeafId();
    if (!leaf) {
      throw new Error('Pi did not create a fork point');
    }
    vi.stubGlobal(
      'process',
      Object.create(process, {
        argv: { value: ['node', 'pi', '--fork', 'source'] },
      }),
    );
    await runtime.fork(leaf, { position: 'at' });
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'read', 'write']);
    const copiedSession = runtime.session.sessionManager.getSessionFile();
    if (!copiedSession) {
      throw new Error('Pi did not persist the fork');
    }
    await runtime.switchSession(copiedSession);
    expect(runtime.session.getActiveToolNames().sort()).toEqual(['bash']);
    expect(errors).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});

it.each([
  {
    label: 'incomplete nested error',
    event: { type: 'error', error: { message: 'Missing error code.' } },
    errorMessage: 'Request ended.',
  },
  {
    label: 'Anthropic rate limit',
    event: null,
    errorMessage: JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }),
  },
])('does not classify $label as a context rejection', async ({ event, errorMessage }) => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
      async (_context, options, _state, model) => {
        await options?.onResponse?.({ status: 200, headers: {} }, model);
        if (event) {
          await options?.onProviderStreamEvent?.(event, model);
        }
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage });
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt.');
    await session.prompt('Send the edit.');
    expect(harness.state.callCount).toBe(3);
    expect(readFileSync(mirror, 'utf8')).toContain('Edited prompt.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it.each(['tree navigation', 'compaction'])(
  'R4 keeps an unadopted save during %s',
  async (action) => {
    const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
    try {
      const ui = session.extensionRunner.createContext().ui;
      const notify = vi.fn();
      await session.bindExtensions({ uiContext: { ...ui, notify } });
      harness.setResponses([
        fauxAssistantMessage('Original response.'),
        fauxAssistantMessage('Later response.'),
        fauxAssistantMessage('Adopted.'),
        fauxAssistantMessage('Accepted.'),
        fauxAssistantMessage('Manual summary.'),
      ]);
      await session.prompt('/freehand on');
      await session.prompt('Original prompt.');
      const leaf = session.sessionManager.getLeafId();
      if (!leaf) {
        throw new Error('Pi did not create a tree leaf');
      }
      await session.prompt('Later branch.');
      editOriginalContext(mirror);
      const saved = readFileSync(mirror, 'utf8');
      if (action === 'tree navigation') {
        await expect(session.navigateTree(leaf)).resolves.toMatchObject({ cancelled: true });
      } else {
        await expect(session.compact()).rejects.toThrow(/cancelled/i);
      }
      expect(harness.state.callCount).toBe(2);
      expect(notify).toHaveBeenCalledWith(
        expect.stringMatching(/saved context.json change.*Send a prompt.*undo the save/),
        'warning',
      );
      expect(readFileSync(mirror, 'utf8')).toBe(saved);
      await session.prompt('Adopt the save.');
      await session.prompt('Accept the save.');
      await session.compact();
      expect(harness.state.callCount).toBe(5);
      expect(errors).toEqual([]);
    } finally {
      close();
    }
  },
);

it('does not interpret a restored earlier snapshot as deletions from a newer turn', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Earlier reply.'),
      fauxAssistantMessage('Newer reply.'),
      fauxAssistantMessage('Resume.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Earlier turn.');
    const previousSnapshot = readFileSync(mirror, 'utf8');
    await session.prompt('Newer turn.');
    writeFileSync(mirror, previousSnapshot);
    await session.reload();
    await session.prompt('Recover with the older snapshot.');
    await session.prompt('Inspect the current history.');
    expect(sent).toContain('Earlier reply.');
    expect(sent).toContain('Newer turn.');
    expect(sent).toContain('Newer reply.');
    expect(sent).not.toContain('loaded your edited context.json');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('defers interactive forks and branch summaries while a native edit is pending', async () => {
  const { session, runtime, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    const ui = session.extensionRunner.createContext().ui;
    const notify = vi.fn();
    await session.bindExtensions({ uiContext: { ...ui, notify } });
    harness.setResponses([
      fauxAssistantMessage('Original reply.'),
      fauxAssistantMessage('Adopted.'),
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    const earlier = session.sessionManager.getLeafId();
    editOriginalContext(mirror);
    await session.prompt('Adopt without continuation.');
    const leaf = session.sessionManager.getLeafId();
    if (!leaf || !earlier) {
      throw new Error('Pi did not create branch leaves');
    }
    await expect(runtime.fork(leaf, { position: 'at' })).resolves.toMatchObject({
      cancelled: true,
    });
    await expect(session.navigateTree(earlier, { summarize: true })).resolves.toMatchObject({
      cancelled: true,
    });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('before forking'), 'warning');
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('before summarizing this branch'),
      'warning',
    );
    expect(harness.state.callCount).toBe(2);
    await expect(session.navigateTree(earlier)).resolves.toMatchObject({ cancelled: false });
    expect(readFileSync(mirror, 'utf8')).toContain('Original prompt.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('keeps a newer accepted edit when an older editor buffer is saved again', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Original answer.'),
      fauxAssistantMessage('Adopted.'),
      fauxAssistantMessage('Accepted.'),
      fauxAssistantMessage('Read the stale save.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    const olderSnapshot = readFileSync(mirror, 'utf8');
    editOriginalContext(mirror);
    await session.prompt('Adopt the latest edit.');
    await session.prompt('Accept the latest edit.');
    writeFileSync(mirror, olderSnapshot.replace('Original prompt.', 'Stale replacement.'));
    await session.prompt('Read the old editor buffer.');
    await session.prompt('Inspect the result.');
    expect(sent).toContain('Edited prompt.');
    expect(sent).toContain('skipped unsupported context.json edits');
    expect(sent).not.toContain('Stale replacement.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('does not let the editor duplicate provider-owned reasoning blocks', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const thinking = {
    type: 'thinking' as const,
    thinking: 'Reasoning.',
    thinkingSignature: 'SIGNED_BLOCK',
  };
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage([thinking, textPart('Answer.')]),
      fauxAssistantMessage('Read the edit.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Start.');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        item.role === 'assistant'
          ? { ...item, content: [thinking, thinking, ...item.content] }
          : item,
      ),
    );
    await session.prompt('Adopt if valid.');
    await session.prompt('Inspect the provider blocks.');
    expect(sent.match(/SIGNED_BLOCK/g)).toHaveLength(1);
    expect(sent).toContain('skipped unsupported context.json edits');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('persists feature choices made before enabling FreeHand', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([fauxAssistantMessage('Done.')]);
    await session.prompt('/freehand context off');
    await session.reload();
    expect(session.getActiveToolNames().sort()).toEqual(['bash', 'edit', 'read', 'write']);
    await session.prompt('/freehand on');
    await session.prompt('Use FreeHand without context editing.');
    expect(existsSync(mirror)).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('allows text replacements beside reasoning whose optional signature was omitted from JSON', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage([
        { type: 'thinking', thinking: 'Original reasoning.', thinkingSignature: undefined },
        textPart('Original answer.'),
      ]),
      fauxAssistantMessage('Adopted.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Start.');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        item.role === 'assistant'
          ? {
              ...item,
              content: item.content.map((part) =>
                part.type === 'text' ? textPart('Short answer.') : part,
              ),
            }
          : item,
      ),
    );
    await session.prompt('Adopt the shorter reply.');
    await session.prompt('Continue.');
    expect(sent).toContain('Short answer.');
    expect(sent).toContain('Original reasoning.');
    expect(sent).not.toContain('Original answer.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('skips legacy custom messages without rejecting valid native edits in the same batch', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    (manager) => {
      manager.appendMessage({
        role: 'custom',
        customType: 'legacy-hook',
        content: 'Migrated custom entry.',
        display: false,
        timestamp: 10,
      });
    },
  );
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    rewriteContextFile(mirror, (messages) =>
      messages.filter(
        ({ content }) =>
          !['Migrated custom entry.', 'Delete this reply.'].some((text) =>
            JSON.stringify(content).includes(text),
          ),
      ),
    );
    await session.prompt('Apply the supported edit.');
    await session.prompt('Inspect the context.');
    expect(sent).toContain('Migrated custom entry.');
    expect(sent).not.toContain('Delete this reply.');
    expect(sent).toContain('skipped unsupported context.json edits');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('rolls back only the persisted prefix when the tree stops inside an adoption batch', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      pi.on('turn_end', ({ entries }) => ({
        entries: [
          ...entries,
          {
            type: 'custom_message',
            customType: 'companion',
            content: 'OTHER_MESSAGE',
            display: false,
          },
        ],
      }));
    },
  );
  const requests: string[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adoption turn.'),
      async (context, options, _state, model) => {
        requests.push(JSON.stringify(context.messages));
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Invalid request.' });
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Recovered.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt the replacement, deletion, and addition.');
    const firstEdit = session.sessionManager
      .getBranch()
      .find((entry) => entry.type === 'context_edit');
    if (!firstEdit) {
      throw new Error('Pi did not persist the native edit');
    }
    await session.navigateTree(firstEdit.id);
    await session.prompt('Continue after the partially applied edit.');
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain('Edited prompt.');
    expect(requests[0]).toContain('Delete this reply.');
    expect(requests[0]).not.toContain('Appended note.');
    expect(requests[1]).toContain('Original prompt.');
    expect(requests[1]).toContain('Delete this reply.');
    expect(requests[1]).toContain('OTHER_MESSAGE');
    expect(requests[1]).not.toContain('Edited prompt.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it.each(['mistyped', undefined])(
  'R8 preserves the original when an assistant row loses its ID (%s)',
  async (id) => {
    const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
    let sent = '';
    try {
      harness.setResponses([
        fauxAssistantMessage('Original reply.'),
        fauxAssistantMessage('Read the changed ID.'),
        (context) => {
          sent = JSON.stringify(context.messages);
          return fauxAssistantMessage('Done.');
        },
      ]);
      await session.prompt('/freehand on');
      await session.prompt('Original prompt.');
      rewriteContextFile(mirror, (messages) =>
        messages.map((item) =>
          item.role === 'assistant' ? { ...item, id, content: [textPart('Skipped text.')] } : item,
        ),
      );
      await session.prompt('Try the edit.');
      await session.prompt('Inspect the resulting context.');
      expect(sent).toContain('Original reply.');
      expect(sent).toContain('skipped unsupported context.json edits');
      expect(sent).not.toContain('Skipped text.');
      expect(errors).toEqual([]);
    } finally {
      close();
    }
  },
);

it.each([
  { status: 400, retries: true },
  { status: 429, retries: false },
])('uses the Bedrock diagnostic for HTTP $status', async ({ status, retries }) => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  let sent = '';
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
      {
        ...fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Request failed.' }),
        diagnostics: [
          { type: 'bedrock_response_failure', timestamp: Date.now(), details: {} },
          { type: 'unrelated_response_failure', timestamp: Date.now(), details: { status: 418 } },
          { type: 'bedrock_response_failure', timestamp: Date.now(), details: { status } },
        ],
      },
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Recovered.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt the edit.');
    await session.prompt('Trigger the Bedrock error.');
    expect(harness.state.callCount).toBe(retries ? 4 : 3);
    if (retries) {
      expect(sent).toContain('Original prompt.');
      expect(sent).toContain('HTTP 400');
      expect(sent).not.toContain('Edited prompt.');
    } else {
      expect(readFileSync(mirror, 'utf8')).toContain('Edited prompt.');
    }
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('R2 adopts a saved repair when the next request fails on the old conversation', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: string[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage('Oversized reply.'),
      fauxAssistantMessage([], { stopReason: 'aborted', errorMessage: 'Cancelled.' }),
      async (context, options, _state, model) => {
        requests.push(JSON.stringify(context.messages));
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Too long.' });
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Recovered.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Start the conversation.');
    rewriteContextFile(mirror, (messages) =>
      messages.filter((item) => !JSON.stringify(item.content).includes('Oversized reply.')),
    );
    const savedRepair = readFileSync(mirror, 'utf8');
    await session.prompt('The request was aborted.');
    expect(readFileSync(mirror, 'utf8')).toBe(savedRepair);
    await session.prompt('Adopt my external repair.');
    await session.prompt('Use my repaired conversation.');
    expect(requests[0]).toContain('Oversized reply.');
    expect(requests[1]).not.toContain('Oversized reply.');
    expect(harness.state.callCount).toBe(4);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('R3 keeps deleted project instructions hidden until Pi loads a changed source', async () => {
  const { session, runtime, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      pi.on('before_agent_start', () => ({
        message: { customType: 'companion-context', content: 'COMPANION_CONTEXT', display: false },
      }));
    },
    undefined,
    true,
  );
  const secondProject = mkdtempSync(join(tmpdir(), 'pi-freehand-project-'));
  const requests: string[] = [];
  const file = join(session.sessionManager.getCwd(), 'AGENTS.md');
  function record(context: TranscriptContext) {
    requests.push(JSON.stringify(context.messages));
    return fauxAssistantMessage('Done.');
  }
  try {
    writeFileSync(file, 'FIRST_PROJECT_INSTRUCTIONS');
    await session.reload();
    harness.setResponses([record, record, record, record, record, record, record, record, record]);
    await session.prompt('/freehand on');
    await session.prompt('Load the project.');
    session.sessionManager.appendCustomEntry('freehand-project-context', { unrelated: true });
    await session.prompt('Keep using the project.');
    rewriteContextFile(mirror, (messages) =>
      messages.filter(
        (item) => !JSON.stringify(item.content).includes('FIRST_PROJECT_INSTRUCTIONS'),
      ),
    );
    await session.prompt('Adopt project context deletion.');
    await session.prompt('Use the deleted projection.');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 86_400_000);
    await session.reload();
    await session.prompt('Reload without a source change.');
    writeFileSync(file, 'RELOADED_PROJECT_INSTRUCTIONS');
    await session.reload();
    await session.prompt('Use the reloaded project.');
    writeFileSync(file, 'CURRENT_PROJECT_INSTRUCTIONS');
    await session.reload();
    await session.prompt('Replace the visible prior project instructions.');
    await session.prompt('Reuse the latest project instructions.');
    expect(
      requests.map((request) => request.match(/FIRST_PROJECT_INSTRUCTIONS/g)?.length ?? 0),
    ).toEqual([1, 1, 1, 0, 0, 0, 0, 0]);
    expect(
      requests.map((request) => request.match(/RELOADED_PROJECT_INSTRUCTIONS/g)?.length ?? 0),
    ).toEqual([0, 0, 0, 0, 0, 1, 0, 0]);
    expect(requests[6]).toContain('CURRENT_PROJECT_INSTRUCTIONS');
    expect(requests[6]).toContain('COMPANION_CONTEXT');
    expect(requests[6]).toContain('Replace the visible prior project instructions.');
    expect(requests[7]).toContain('CURRENT_PROJECT_INSTRUCTIONS');
    expect(readFileSync(mirror, 'utf8')).not.toContain('RELOADED_PROJECT_INSTRUCTIONS');
    const sessionFile = session.sessionManager.getSessionFile();
    if (!sessionFile) {
      throw new Error('Pi did not persist the session');
    }
    writeFileSync(join(secondProject, 'AGENTS.md'), 'SECOND_PROJECT_INSTRUCTIONS');
    await runtime.switchSession(sessionFile, { cwdOverride: secondProject });
    await runtime.session.prompt('Use the project in the new directory.');
    expect(requests[8]).toContain('SECOND_PROJECT_INSTRUCTIONS');
    expect(requests[8]).not.toContain('CURRENT_PROJECT_INSTRUCTIONS');
    expect(session.sessionManager.getBranch()).toContainEqual(
      expect.objectContaining({
        type: 'custom_message',
        customType: 'freehand-project-context',
        display: false,
      }),
    );
    expect(errors).toEqual([]);
  } finally {
    vi.useRealTimers();
    close();
    rmSync(secondProject, { recursive: true });
  }
});

it('R5 does not continue again after Pi answers a queued follow-up on restored context', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: string[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
      async (context, options, _state, model) => {
        requests.push(JSON.stringify(context.messages));
        await session.followUp('Queued follow-up.');
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Invalid.' });
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Answered on restored context.');
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Answered the queued follow-up.');
      },
      fauxAssistantMessage('Unwanted extra request.'),
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt the edit.');
    await session.prompt('Send the pending edit and queue a follow-up.');
    expect(requests[0]).toContain('Edited prompt.');
    expect(requests[1]).toContain('Original prompt.');
    expect(requests[1]).not.toContain('Edited prompt.');
    expect(requests[2]).toContain('Answered on restored context.');
    expect(requests[2]).toContain('Queued follow-up.');
    expect(readFileSync(mirror, 'utf8')).toContain('Answered the queued follow-up');
    expect(harness.state.callCount).toBe(5);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('restores the persisted meter before the first request after reload', async () => {
  const { session, harness, errors, close } = await createFreeHandTestSession();
  const line = '[harness] turn 7 | persisted meter';
  const setStatus = vi.fn();
  try {
    await session.prompt('/freehand on');
    session.sessionManager.appendCustomMessageEntry('freehand-meter', line, false);
    session.sessionManager.appendCustomEntry('freehand-meter', { unrelated: true });
    session.sessionManager.appendCustomMessageEntry(
      'companion-context',
      'Independent context.',
      true,
    );
    await session.reload();
    const ui = session.extensionRunner.createContext().ui;
    await session.bindExtensions({ uiContext: { ...ui, setStatus } });
    expect(setStatus).toHaveBeenLastCalledWith('freehand', line);
    expect(harness.state.callCount).toBe(0);

    harness.setResponses([
      (context) => {
        const sent = JSON.stringify(context.messages);
        expect(sent).toContain('Independent context.');
        expect(sent).not.toContain(line);
        expect(sent).not.toContain('Legacy editor note.');
        expect(sent).not.toContain('Legacy project context.');
        return fauxAssistantMessage('Done.');
      },
    ]);
    session.sessionManager.appendCustomMessageEntry(
      'freehand-context-note',
      'Legacy editor note.',
      false,
    );
    session.sessionManager.appendCustomMessageEntry(
      'freehand-project-context',
      'Legacy project context.',
      false,
    );
    await session.prompt('/freehand off');
    await session.prompt('Keep the companion extension context.');
    expect(session.getLastAssistantText()).toBe('Done.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('uses session age and keeps new meters hidden in the UI', async () => {
  const { session, harness, errors, close } = await createFreeHandTestSession();
  const setStatus = vi.fn();
  try {
    const header = session.sessionManager.getHeader();
    if (!header) {
      throw new Error('Pi did not create a session header');
    }
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(header.timestamp) + 90_000);
    const ui = session.extensionRunner.createContext().ui;
    await session.bindExtensions({ uiContext: { ...ui, setStatus } });
    harness.setResponses([fauxAssistantMessage('Meter recorded.')]);
    await session.prompt('/freehand on');
    await session.prompt('Check the session clock.');
    expect(setStatus).toHaveBeenLastCalledWith(
      'freehand',
      expect.stringContaining('1.5 min elapsed'),
    );
    expect(session.sessionManager.getBranch()).toContainEqual(
      expect.objectContaining({
        type: 'custom_message',
        customType: 'freehand-meter',
        display: false,
      }),
    );
    expect(errors).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    close();
  }
});

it('restores the CLI allowlist over history and applies feature switches in both directions', async () => {
  const toolOptions: TestToolOptions = {};
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      pi.registerTool({
        name: 'find-files',
        label: 'Find files',
        description: 'Find matching files.',
        defaultActive: false,
        parameters: Type.Object({}),
        execute: async () => ({ content: [], details: null }),
      });
    },
    toolOptions,
    true,
  );
  const declarations: string[][] = [];
  const prompts: Array<string | undefined> = [];
  function record(context: TranscriptContext) {
    declarations.push(
      getCurrentTools(context.messages)
        .map(({ name }) => name)
        .sort(),
    );
    prompts.push(getCurrentSystemPrompt(context.messages));
    return fauxAssistantMessage('Done.');
  }
  try {
    harness.setResponses([record, record, record, record, record]);
    await session.prompt('/freehand on');
    await session.prompt('Record a Bash-only loadout.');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist a session');
    }
    toolOptions.tools = ['find-files', 'bash'];
    vi.stubGlobal(
      'process',
      Object.create(process, {
        argv: { value: ['node', 'pi', '--tools', 'find-files,bash'] },
      }),
    );
    await runtime.switchSession(source);
    const resumed = runtime.session;
    expect(resumed.getActiveToolNames()).toEqual(['bash']);
    const manager = resumed.sessionManager;
    const leaf = manager.getLeafId();
    if (!leaf) {
      throw new Error('Pi did not restore the branch');
    }
    const child = manager.appendMessage({
      role: 'user',
      content: [textPart('Unselected child prompt.')],
      timestamp: Date.now(),
    });
    manager.branch(leaf);
    await expect(resumed.navigateTree(child)).resolves.toMatchObject({
      cancelled: false,
      editorText: 'Unselected child prompt.',
    });
    await resumed.prompt('/freehand   bash off  ');
    await resumed.prompt('Use both tools.');
    await resumed.prompt('/freehand bash on');
    await resumed.prompt('Use only Bash.');
    await resumed.prompt('/freehand prompt off');
    await resumed.prompt('Use Pi’s normal prompt with Bash.');
    await resumed.prompt('/freehand off');
    await resumed.prompt('Restore the explicit CLI selection.');
    expect(declarations).toEqual([
      ['bash'],
      ['bash', 'find-files'],
      ['bash'],
      ['bash'],
      ['bash', 'find-files'],
    ]);
    expect(prompts.map((prompt) => prompt?.includes('Tool: bash.'))).toEqual([
      true,
      false,
      true,
      false,
      false,
    ]);
    expect(errors).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});

it('keeps CLI tool modifiers when navigating from and back into FreeHand history', async () => {
  const toolOptions: TestToolOptions = {};
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    toolOptions,
    true,
  );
  const declarations: string[][] = [];
  function record(context: TranscriptContext) {
    declarations.push(
      getCurrentTools(context.messages)
        .map(({ name }) => name)
        .sort(),
    );
    return fauxAssistantMessage('Done.');
  }
  try {
    harness.setResponses([record, record, record, record]);
    await session.prompt('Record ordinary tools.');
    const normalLeaf = session.sessionManager.getLeafId();
    await session.prompt('/freehand on');
    await session.prompt('Record only Bash.');
    const bashLeaf = session.sessionManager.getLeafId();
    const source = session.sessionManager.getSessionFile();
    if (!source || !normalLeaf || !bashLeaf) {
      throw new Error('Pi did not persist both branches');
    }
    toolOptions.tools = ['+grep', '-read'];
    vi.stubGlobal(
      'process',
      Object.create(process, {
        argv: { value: ['node', 'pi', '--tools', '+grep,-read'] },
      }),
    );
    await runtime.switchSession(source);
    const resumed = runtime.session;
    await resumed.navigateTree(normalLeaf);
    await resumed.prompt('The normal branch still follows the CLI.');
    await resumed.navigateTree(bashLeaf);
    await resumed.prompt('/freehand off');
    await resumed.prompt('Leaving Bash-only still follows the CLI.');
    expect(declarations).toEqual([
      ['bash', 'edit', 'read', 'write'],
      ['bash'],
      ['bash', 'edit', 'grep', 'write'],
      ['bash', 'edit', 'grep', 'write'],
    ]);
    expect(errors).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});

it('keeps Bash excluded when reopening the same historical draft twice', async () => {
  const toolOptions: TestToolOptions = {};
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    toolOptions,
    true,
  );
  const declarations: string[][] = [];
  function record(context: TranscriptContext) {
    declarations.push(getCurrentTools(context.messages).map(({ name }) => name));
    return fauxAssistantMessage('Done.');
  }
  try {
    harness.setResponses([record, record, record]);
    await session.prompt('/freehand on');
    await session.prompt('First question.');
    await session.prompt('Second question.');
    const draft = session.sessionManager
      .getBranch()
      .findLast((entry) => entry.type === 'message' && entry.message.role === 'user');
    const source = session.sessionManager.getSessionFile();
    if (!source || !draft) {
      throw new Error('Pi did not persist the draft');
    }
    toolOptions.tools = ['-bash'];
    vi.stubGlobal(
      'process',
      Object.create(process, { argv: { value: ['node', 'pi', '--tools', '-bash'] } }),
    );
    await runtime.switchSession(source);
    const resumed = runtime.session;
    await resumed.navigateTree(draft.id);
    expect(resumed.getActiveToolNames()).not.toContain('bash');
    await resumed.navigateTree(draft.id);
    await resumed.prompt('Ask my edited question.');

    expect(declarations).toHaveLength(3);
    expect(declarations[1]).toEqual(['bash']);
    expect(declarations[2]).not.toContain('bash');
    expect(errors).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});

it.each([
  { label: 'an active approved source', approved: true, enabled: true, expected: ['bash', 'read'] },
  {
    label: 'an approved source just switched off',
    approved: true,
    enabled: false,
    expected: ['bash', 'read'],
  },
  { label: 'an unapproved source', approved: false, enabled: true, expected: ['bash'] },
  {
    label: 'a source with more than one declared tool',
    approved: true,
    enabled: true,
    recorded: ['bash', 'write'],
    expected: ['bash', 'write'],
  },
  {
    label: 'a source with a superseded restore point',
    approved: true,
    enabled: false,
    stale: true,
    expected: ['bash'],
  },
  {
    label: 'a normal Bash-only source',
    approved: true,
    enabled: false,
    expected: ['bash'],
    intentional: true,
  },
])(
  'uses the correct first declaration when --fork starts from $label',
  async ({ approved, enabled, expected, intentional, recorded, stale }) => {
    vi.stubGlobal(
      'process',
      Object.create(process, {
        argv: { value: ['node', 'pi', '--fork', 'source'] },
      }),
    );
    const { session, harness, errors, close } = await createFreeHandTestSession(
      false,
      (manager) => {
        const cwd = manager.getCwd();
        const source = SessionManager.create(cwd, manager.getSessionDir());
        const activation = source.appendCustomEntry('freehand-local-activation');
        const loadout = source.appendMessage({
          role: 'system',
          content: 'Ordinary Pi prompt.',
          toolsAdded: (recorded ?? ['bash']).map((name) => ({
            name,
            description: `Test tool ${name}`,
            parameters: { type: 'object' },
          })),
          timestamp: Date.now(),
        });
        source.appendCustomEntry('freehand-settings', {
          enabled,
          prompt: true,
          bash: true,
          meter: true,
          context: true,
          compaction: true,
          normalTools: ['bash', 'read'],
          bashLoadoutEntryId: enabled || intentional ? undefined : loadout,
        });
        if (stale) {
          source.appendMessage({
            role: 'system',
            content: 'A newer system message.',
            timestamp: Date.now(),
          });
        }
        source.appendMessage({
          role: 'user',
          content: [textPart('Fork this conversation.')],
          timestamp: Date.now(),
        });
        const sourcePath = source.getSessionFile();
        if (!sourcePath) {
          throw new Error('Pi did not persist the source file');
        }
        if (approved) {
          const directory = dirname(freehandContextPath(source.getSessionId(), sourcePath));
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          writeFileSync(join(directory, 'local-activation'), `${activation}\n`, { mode: 0o600 });
        }
        const forkFile = SessionManager.forkFrom(
          sourcePath,
          cwd,
          manager.getSessionDir(),
        ).getSessionFile();
        if (!forkFile) {
          throw new Error('Pi did not create the fork');
        }
        manager.setSessionFile(forkFile);
      },
      undefined,
      undefined,
      true,
    );
    try {
      harness.setResponses([
        (context) => {
          expect(
            getCurrentTools(context.messages)
              .map(({ name }) => name)
              .sort(),
          ).toEqual(expected);
          expect(getCurrentSystemPrompt(context.messages)).not.toContain('Your editable context');
          return fauxAssistantMessage('The fork answered.');
        },
      ]);
      await session.prompt('Inspect the tools on the new branch.');
      expect(session.getLastAssistantText()).toBe('The fork answered.');
      expect(errors).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      close();
    }
  },
);

it.each([
  { label: 'a v3 pending edit', version: 'v3', later: 'unrelated-marker', rollsBack: true },
  { label: 'a v4 pending edit', version: 'v4', later: 'unrelated-marker', rollsBack: true },
  { label: 'an already resolved edit', version: 'v4', later: 'resolved', rollsBack: false },
  {
    label: 'an edit to a different target',
    version: 'v4',
    later: 'other-target',
    rollsBack: false,
  },
  { label: 'a different custom message', version: 'v4', later: 'other-message', rollsBack: false },
  {
    label: 'an unrelated custom message after v3',
    version: 'v3',
    later: 'other-message',
    rollsBack: false,
  },
])('interprets $label in a saved session', async ({ version, later, rollsBack }) => {
  const { session, harness, errors, close } = await createFreeHandTestSession(
    false,
    (manager) => {
      const original = manager.appendMessage({
        role: 'user',
        content: [textPart('Original stored text.')],
        timestamp: Date.now(),
      });
      const activation = manager.appendCustomEntry('freehand-local-activation');
      manager.appendCustomEntry('freehand-settings', {
        enabled: false,
        prompt: true,
        context: true,
        bash: true,
        meter: true,
        compaction: true,
      });
      const replacement = { content: [textPart('Native replacement.')] };
      const legacyHash = createHash('sha256')
        .update(JSON.stringify(['context_edit', original, replacement]))
        .digest('hex');
      if (version === 'v3') {
        manager.appendCustomEntry('freehand-context-pending-v3', [legacyHash]);
      } else {
        manager.appendCustomEntry('freehand-context-pending-v4', [
          later === 'other-target'
            ? activation
            : later === 'other-message'
              ? 'freehand-context-addition'
              : original,
        ]);
      }
      if (later === 'other-message') {
        manager.appendCustomMessageEntry('companion-message', 'Companion text.', false);
      } else {
        manager.appendContextEdit(original, replacement);
      }
      manager.appendCustomMessageEntry(
        'freehand-context-resolved',
        'Ordinary message with a journal label.',
        false,
      );
      manager.appendCustomEntry(
        later === 'resolved' ? 'freehand-context-resolved' : 'companion-state',
      );
      const directory = dirname(
        freehandContextPath(manager.getSessionId(), manager.getSessionFile()),
      );
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(join(directory, 'local-activation'), `${activation}\n`, { mode: 0o600 });
    },
    undefined,
    undefined,
    true,
  );
  const requests: string[] = [];
  try {
    harness.setResponses([
      async (context, options, _state, model) => {
        requests.push(JSON.stringify(context.messages));
        await options?.onResponse?.({ status: 200, headers: {} }, model);
        await options?.onProviderStreamEvent?.(
          {
            type: 'response.failed',
            response: { error: { code: 'invalid_image' } },
          },
          model,
        );
        return fauxAssistantMessage([], { stopReason: 'error' });
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Recovered.');
      },
    ]);
    await session.prompt('Resume a saved session with FreeHand off.');
    expect(requests).toHaveLength(rollsBack ? 2 : 1);
    expect(requests[0]).toContain(
      later === 'other-message' ? 'Companion text.' : 'Native replacement.',
    );
    if (rollsBack) {
      expect(requests[1]).toContain('Original stored text.');
      expect(requests[1]).not.toContain('Native replacement.');
      expect(requests[1]).not.toContain('Restored the previous context.');
    }
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('ignores an external save whose leaf belongs to a sibling branch', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: string[] = [];
  function record(context: TranscriptContext) {
    requests.push(JSON.stringify(context.messages));
    return fauxAssistantMessage('Done.');
  }
  try {
    harness.setResponses([record, record, record, record, record]);
    await session.prompt('/freehand on');
    await session.prompt('Common prompt.');
    const common = session.sessionManager.getLeafId();
    if (!common) {
      throw new Error('Pi did not create a shared leaf');
    }
    await session.prompt('On the first branch.');
    const savedSibling = readFileSync(mirror, 'utf8').replace('Common prompt.', 'Stale edit.');
    await session.navigateTree(common);
    await session.prompt('On the second branch.');
    writeFileSync(mirror, savedSibling);
    await session.prompt('Read the sibling’s saved file.');
    await session.prompt('Inspect the active context.');
    expect(requests[4]).toContain('Common prompt.');
    expect(requests[4]).toContain('On the second branch.');
    expect(requests[4]).not.toContain('Stale edit.');
    expect(requests[4]).not.toContain('On the first branch.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('continues an idle repair only after an error, while keeping a pending edit after an abort', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: string[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
      async (context, options, _state, model) => {
        requests.push(JSON.stringify(context.messages));
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], { stopReason: 'aborted', errorMessage: 'Aborted.' });
      },
      async (context, options, _state, model) => {
        requests.push(JSON.stringify(context.messages));
        await options?.onResponse?.({ status: 503, headers: {} }, model);
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Unavailable.' });
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Accepted.');
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('Later edit accepted.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt the edit.');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        JSON.stringify(item.content).includes('Edited prompt.')
          ? { ...item, content: [textPart('Subsequent edit.')] }
          : item,
      ),
    );
    const saved = readFileSync(mirror, 'utf8');
    await session.prompt('The provider aborts.');
    expect(readFileSync(mirror, 'utf8')).toBe(saved);
    await session.prompt('The provider reports a transient error.');
    expect(readFileSync(mirror, 'utf8')).toBe(saved);
    await session.prompt('Accept the pending edit.');
    await session.prompt('Use the newer saved edit.');
    expect(requests).toHaveLength(4);
    for (const request of requests.slice(0, 3)) {
      expect(request).toContain('Edited prompt.');
      expect(request).not.toContain('Subsequent edit.');
    }
    expect(requests[3]).toContain('Subsequent edit.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('forks before the first native draft and waits when that draft is included', async () => {
  const { session, runtime, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt the edit.');
    const draft = session.sessionManager.getBranch().find((entry) => entry.type === 'context_edit');
    if (!draft) {
      throw new Error('Pi did not persist the draft');
    }
    await expect(runtime.fork('missing-entry', { position: 'before' })).rejects.toThrow();
    await expect(runtime.fork(draft.id, { position: 'at' })).resolves.toMatchObject({
      cancelled: true,
    });
    // Pi only allows a "before" fork at a user entry. FreeHand should let Pi
    // report that error, whereas "at" includes the draft and is cancelled here.
    await expect(runtime.fork(draft.id, { position: 'before' })).rejects.toThrow(
      'Invalid entry ID',
    );
    expect(harness.state.callCount).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('ignores edits that only add provider fields to ordinary text', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([
      fauxAssistantMessage('An ordinary answer.'),
      fauxAssistantMessage('Continued.'),
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Ordinary question.');
    rewriteContextFile(mirror, (messages) =>
      messages.map((item) =>
        item.role === 'assistant'
          ? {
              ...item,
              content: [{ ...textPart('An ordinary answer.'), textSignature: 'Discarded field' }],
            }
          : item,
      ),
    );
    await session.prompt('Try the harmless metadata change.');
    const raw = readFileSync(mirror, 'utf8');
    expect(raw).toContain('An ordinary answer.');
    expect(raw).not.toContain('Discarded field');
    expect(raw).not.toContain('loaded your edited context.json');
    expect(raw).not.toContain('skipped unsupported context.json edits');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('adopts a deletion and a valid addition without a skip notice', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([
      fauxAssistantMessage('Delete this reply.'),
      fauxAssistantMessage('Adopted.'),
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    editOriginalContext(mirror);
    await session.prompt('Adopt my changes.');
    const raw = readFileSync(mirror, 'utf8');
    expect(raw).toContain('Appended note.');
    expect(raw).toContain('loaded your edited context.json');
    expect(raw).not.toContain('skipped unsupported context.json edits');
    expect(raw).not.toContain('Delete this reply.');
    expect(session.sessionManager.getBranch()).toContainEqual(
      expect.objectContaining({
        customType: 'freehand-context-addition',
        display: false,
      }),
    );
    expect(session.sessionManager.getBranch()).toContainEqual(
      expect.objectContaining({
        customType: 'freehand-context-note',
        display: false,
      }),
    );
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('skips invalid image edits without dropping the original or valid additions', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([fauxAssistantMessage('First answer.'), fauxAssistantMessage('Adopted.')]);
    await session.prompt('/freehand on');
    await session.prompt('Original prompt.');
    const emptyImage = { type: 'image', data: '', mimeType: 'image/png' };
    rewriteContextFile(mirror, (messages) => [
      ...messages.map((item) =>
        item.role === 'user'
          ? { ...item, content: [textPart('Invalid replacement.'), emptyImage] }
          : item,
      ),
      { role: 'user', content: [textPart('Valid addition.')] },
      { role: 'user', content: [emptyImage] },
    ]);
    await session.prompt('Adopt only supported edits.');
    const raw = readFileSync(mirror, 'utf8');
    expect(raw).toContain('Original prompt.');
    expect(raw).toContain('Valid addition.');
    expect(raw).toContain('skipped unsupported context.json edits');
    expect(raw).not.toContain('Invalid replacement.');
    expect(raw).not.toContain('image/png');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it.each([
  { role: 'user', opensEditor: true },
  { role: 'custom', opensEditor: true },
  { role: 'assistant', opensEditor: false },
  { role: 'state', opensEditor: false },
])('preserves an idle save when selecting a child $role entry', async ({ role, opensEditor }) => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([fauxAssistantMessage('First answer.')]);
    await session.prompt('/freehand on');
    await session.prompt('/freehand meter off');
    await session.prompt('Original prompt.');
    const leaf = session.sessionManager.getLeafId();
    if (!leaf) {
      throw new Error('Pi did not record the initial leaf');
    }
    const manager = session.sessionManager;
    let child: string;
    if (role === 'custom') {
      child = manager.appendCustomMessageEntry('companion-context', 'Child prompt.', false);
    } else if (role === 'state') {
      child = manager.appendCustomEntry('companion-state');
    } else {
      child = manager.appendMessage(
        role === 'assistant'
          ? fauxAssistantMessage('Child assistant reply.')
          : { role: 'user', content: [textPart('Child prompt.')], timestamp: Date.now() },
      );
    }
    await session.navigateTree(leaf);
    const inode = lstatSync(mirror).ino;
    if (opensEditor) {
      await session.navigateTree(child);
      expect(lstatSync(mirror).ino).toBe(inode);
    }
    editOriginalContext(mirror);
    const saved = readFileSync(mirror, 'utf8');
    if (opensEditor) {
      await expect(session.navigateTree(child)).resolves.toMatchObject({
        cancelled: false,
        editorText: 'Child prompt.',
      });
    } else {
      await expect(session.navigateTree(child)).resolves.toMatchObject({ cancelled: true });
    }
    expect(session.sessionManager.getLeafId()).toBe(leaf);
    expect(readFileSync(mirror, 'utf8')).toBe(saved);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('remembers changes to the ordinary tool loadout across toggles and resume', async () => {
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    undefined,
    true,
  );
  const declarations: string[][] = [];
  function record(context: TranscriptContext) {
    declarations.push(
      getCurrentTools(context.messages)
        .map(({ name }) => name)
        .sort(),
    );
    return fauxAssistantMessage('Done.');
  }
  try {
    harness.setResponses([record, record, record, record, record]);
    await session.prompt('/freehand on');
    await session.prompt('Use Bash.');
    await session.prompt('/freehand bash off');
    session.setActiveToolsByName(['bash', 'grep']);
    await session.prompt('/freehand bash on');
    await session.prompt('Use Bash after changing the normal loadout.');
    await session.prompt('/freehand bash off');
    await session.prompt('Use the changed loadout.');
    session.setActiveToolsByName(['bash', 'find']);
    await session.prompt('/freehand meter off');
    await session.prompt('Record a newer normal loadout.');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the session');
    }
    await runtime.switchSession(source);
    await runtime.session.prompt('Keep the latest recorded loadout.');
    expect(declarations).toEqual([
      ['bash'],
      ['bash'],
      ['bash', 'grep'],
      ['bash', 'find'],
      ['bash', 'find'],
    ]);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('omits the Bash-only instruction while the Bash feature is disabled', async () => {
  const { session, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    { tools: ['bash'] },
  );
  try {
    harness.setResponses([
      (context) => {
        expect(getCurrentTools(context.messages).map(({ name }) => name)).toEqual(['bash']);
        expect(getCurrentSystemPrompt(context.messages)).not.toContain('Tool: bash.');
        return fauxAssistantMessage('Bash is selected by Pi.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('/freehand bash off');
    await session.prompt('Check the tool instruction.');
    expect(session.getLastAssistantText()).toBe('Bash is selected by Pi.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('leaves an unrelated directory alone when closing an inactive ephemeral session', async () => {
  const { runtime, mirror, errors, close } = await createFreeHandTestSession();
  try {
    mkdirSync(dirname(mirror), { recursive: true, mode: 0o700 });
    const unrelated = join(dirname(mirror), 'unrelated.json');
    writeFileSync(unrelated, '{}');
    await runtime.dispose();
    expect(readFileSync(unrelated, 'utf8')).toBe('{}');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('refuses to publish an activation marker in a directory writable by another user', async () => {
  const { session, mirror, errors, close } = await createFreeHandTestSession();
  const directory = dirname(mirror);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o777);
    await session.prompt('/freehand on');
    expect(existsSync(join(directory, 'local-activation'))).toBe(false);
    expect(existsSync(mirror)).toBe(false);
    expect(errors).toContainEqual(
      expect.stringContaining('must be owned and writable only by the Pi user'),
    );
  } finally {
    close();
  }
});

it('leaves an unsafe ephemeral directory in place at shutdown', async () => {
  const { session, runtime, mirror, errors, close } = await createFreeHandTestSession();
  const directory = dirname(mirror);
  try {
    await session.prompt('/freehand on');
    chmodSync(directory, 0o777);
    await runtime.dispose();
    expect(existsSync(mirror)).toBe(true);
    expect(errors).toContainEqual(
      expect.stringContaining('must be owned and writable only by the Pi user'),
    );
  } finally {
    close();
  }
});

it('leaves Pi in charge of tool choices on branches that never enabled FreeHand', async () => {
  vi.stubGlobal(
    'process',
    Object.create(process, {
      argv: { value: ['node', 'pi', '--tools', '-read'] },
    }),
  );
  const { session, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    { tools: ['-read'] },
  );
  try {
    harness.setResponses([
      fauxAssistantMessage('First reply.'),
      fauxAssistantMessage('Second reply.'),
    ]);
    session.setActiveToolsByName(['bash', 'read']);
    await session.prompt('Record a dynamic tool change.');
    const prior = session.sessionManager.getLeafId();
    if (!prior) {
      throw new Error('Pi did not record the loadout');
    }
    session.setActiveToolsByName(['bash']);
    await session.prompt('Record a different choice.');
    await session.navigateTree(prior);
    expect(session.getActiveToolNames().sort()).toEqual(['bash', 'read']);
    expect(errors).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});

it.each([
  {
    label: 'recorded with Bash, removed by SDK on resume',
    recorded: ['bash', 'read'],
    removed: true,
  },
  { label: 'recorded without Bash, then activated by Pi', recorded: ['read'], removed: false },
])('retains Bash eligibility across resume when $label', async ({ recorded, removed }) => {
  const tools: TestToolOptions = {};
  const { session, runtime, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    tools,
    true,
  );
  try {
    harness.setResponses([fauxAssistantMessage('Recorded.'), fauxAssistantMessage('Continued.')]);
    session.setActiveToolsByName(recorded);
    await session.prompt('Record the normal tool selection.');
    await session.prompt('/freehand on');
    const source = session.sessionManager.getSessionFile();
    if (!source) {
      throw new Error('Pi did not persist the recorded session');
    }
    if (removed) {
      tools.tools = ['-bash'];
    }
    await runtime.switchSession(source);
    const resumed = runtime.session;
    if (!removed) {
      resumed.setActiveToolsByName(['bash', 'read']);
      await resumed.prompt('Observe the now active Bash tool.');
      expect(resumed.getActiveToolNames()).toEqual(['bash']);
    }
    await resumed.prompt('/freehand off');
    expect(resumed.getActiveToolNames().includes('bash')).toBe(!removed);
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('leaves the tool declaration empty with a blank CLI allowlist', async () => {
  vi.stubGlobal(
    'process',
    Object.create(process, {
      argv: { value: ['node', 'pi', '--tools', ','] },
    }),
  );
  const { session, harness, mirror, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    undefined,
    { tools: [] },
  );
  try {
    harness.setResponses([
      (context) => {
        expect(getCurrentTools(context.messages)).toEqual([]);
        expect(getCurrentSystemPrompt(context.messages)).toContain(mirror);
        return fauxAssistantMessage('No tools selected.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Inspect the empty tool selection.');
    expect(session.getLastAssistantText()).toBe('No tools selected.');
    expect(errors).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    close();
  }
});
