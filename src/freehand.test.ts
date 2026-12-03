import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
          noContextFiles: true,
          systemPrompt: 'Use the standard test prompt.',
          extensionFactories: [
            installFreeHandExtension,
            async (pi) => {
              pi.registerProvider(harness.provider);
              await companion?.(pi);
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
  const { session, harness, close } = await createFreeHandTestSession(false, undefined, undefined, {
    tools: ['read'],
  });
  try {
    const ui = session.extensionRunner.createContext().ui;
    const notify = vi.fn();
    await session.bindExtensions({ uiContext: { ...ui, notify } });
    harness.setResponses([
      (context) => {
        expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual(['read']);
        return fauxAssistantMessage('Read only.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('/freehand status');
    await session.prompt('Check the tool loadout.');
    expect(session.getLastAssistantText()).toBe('Read only.');
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('bash=unavailable'), 'info');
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
    messages: NonNullable<ReturnType<typeof parseContextFile>>,
  ) => NonNullable<ReturnType<typeof parseContextFile>>,
): void {
  const messages = parseContextFile(readFileSync(path, 'utf8'));
  if (!messages) {
    throw new Error('Pi did not publish a valid context file');
  }
  writeFileSync(path, JSON.stringify({ messages: transform(messages) }));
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
    envelope: {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Invalid input.' },
    },
    rollsBack: true,
  },
  {
    label: 'Anthropic event',
    status: 200,
    event: { type: 'error', error: { type: 'invalid_request_error' } },
    envelope: null,
    rollsBack: true,
  },
  { label: 'HTTP 429', status: 429, event: null, envelope: null, rollsBack: false },
  { label: 'HTTP 503', status: 503, event: null, envelope: null, rollsBack: false },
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
  async ({ status, event, envelope, rollsBack }) => {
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
            errorMessage: envelope ? JSON.stringify(envelope) : 'Request did not complete.',
          });
        },
        (context) => {
          requests.push(JSON.stringify(context.messages));
          return fauxAssistantMessage('Recovered.');
        },
      ]);
      await session.prompt('/freehand on');
      await session.prompt('Original prompt.');
      editOriginalContext(mirror);
      await session.prompt('Adopt without a continuation.');
      await session.reload();
      await session.prompt('Send the edited projection.');
      expect(requests[0]).toContain('Edited prompt.');
      expect(requests[0]).toContain('Appended note.');
      expect(requests[0]).not.toContain('Delete this reply.');
      expect(requests).toHaveLength(rollsBack ? 2 : 1);
      if (rollsBack) {
        expect(requests[1]).toContain('Original prompt.');
        expect(requests[1]).toContain('Delete this reply.');
        expect(requests[1]).toContain('Send the edited projection.');
        expect(requests[1]).toContain(status === 400 ? 'HTTP 400' : 'invalid request');
        expect(requests[1]).toContain('Restored the previous context.');
        expect(requests[1]).not.toContain('Edited prompt.');
        expect(requests[1]).not.toContain('Appended note.');
        expect(requests[1]).not.toContain('FAILED_REPLY');
        expect(readFileSync(mirror, 'utf8')).not.toContain('FAILED_REPLY');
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
  const edit = JSON.stringify({
    messages: [{ role: 'user', content: [textPart('Added by Bash.')] }],
  });
  try {
    harness.setResponses([
      fauxAssistantMessage(
        fauxToolCall('bash', { command: `printf '%s' '${edit}' > '${mirror}'` }),
      ),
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
