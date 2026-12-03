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

it('retries an HTTP 400 with the previous context and preserves the triggering prompt', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: TranscriptContext[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage('Initial answer.'),
      async (context, options, _state, model) => {
        requests.push(context);
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], {
          stopReason: 'error',
          errorMessage: 'Invalid request body',
        });
      },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage('Restored answer.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Keep this original prompt.');
    writeFileSync(
      mirror,
      JSON.stringify({
        messages: [{ role: 'user', content: 'Candidate replacement.', timestamp: 1 }],
      }),
    );
    await session.prompt('Trigger this edit.');

    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0]?.messages)).toContain('Candidate replacement.');
    const retry = JSON.stringify(requests[1]?.messages);
    expect(retry).toContain('Keep this original prompt.');
    expect(retry).toContain('Trigger this edit.');
    expect(retry).toContain('HTTP 400');
    expect(retry).not.toContain('Candidate replacement.');
    expect(session.getLastAssistantText()).toBe('Restored answer.');
    expect(readFileSync(mirror, 'utf8')).not.toContain('Candidate replacement.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it('keeps accepted edits across reload and repairs malformed JSON before the next call', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  const requests: TranscriptContext[] = [];
  function record(context: TranscriptContext) {
    requests.push(context);
    return fauxAssistantMessage('Completed.');
  }
  try {
    harness.setResponses([record, record, record, record]);
    await session.prompt('/freehand on');
    await session.prompt('Remove this prompt from later context.');
    const image = { type: 'image', mimeType: 'image/png', data: 'eA==' };
    writeFileSync(
      mirror,
      JSON.stringify({
        messages: [{ role: 'user', content: [image], timestamp: 1 }],
      }),
    );
    await session.prompt('Preserve this later prompt.');
    await session.reload();
    expect(session.getActiveToolNames()).toEqual(['bash']);
    await session.prompt('/freehand bash off');
    await session.prompt('/freehand meter off');
    await session.prompt('/freehand prompt off');
    writeFileSync(mirror, '{');
    await session.prompt('Keep going after the broken edit.');
    await session.prompt('/freehand context off');
    await session.prompt('Use the native history.');

    const adopted = JSON.stringify(requests[1]?.messages);
    expect(adopted).toContain('"type":"image"');
    expect(adopted).toContain('Preserve this later prompt.');
    expect(adopted).toContain('loaded your edited context.json');
    expect(adopted).not.toContain('Remove this prompt from later context.');
    const repaired = JSON.stringify(requests[2]?.messages);
    expect(repaired).toContain('"type":"image"');
    expect(repaired).toContain('context.json could not be loaded');
    expect(getCurrentTools(requests[2]?.messages ?? []).map((tool) => tool.name)).toContain('read');
    expect(getCurrentSystemPrompt(requests[2]?.messages ?? [])).toMatch(
      /^Use the standard test prompt\./,
    );
    const native = JSON.stringify(requests[3]?.messages);
    expect(native).toContain('Remove this prompt from later context.');
    expect(native).not.toContain('"type":"image"');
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

it('discards an unaccepted edit when navigating to an older leaf', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    let request: TranscriptContext | undefined;
    harness.setResponses([
      fauxAssistantMessage('Base reply.'),
      fauxAssistantMessage('Later reply.'),
      (context) => {
        request = context;
        return fauxAssistantMessage('Continued on the selected leaf.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Shared context.');
    const first = session.sessionManager.getLeafId();
    if (!first) {
      throw new Error('Pi did not record a leaf');
    }
    await session.prompt('Leave this branch.');
    await session.prompt('/freehand meter off');
    replaceMirror(mirror, 'Pending only on the abandoned branch.');
    await session.navigateTree(first);
    expect(readFileSync(mirror, 'utf8')).not.toContain('Pending only on the abandoned branch.');

    await session.prompt('Continue here.');
    const sent = JSON.stringify(request?.messages);
    expect(sent).toContain('Shared context.');
    expect(sent).toContain('pending context.json edit was discarded');
    expect(sent).not.toContain('Pending only on the abandoned branch.');
    expect(sent).not.toContain('Leave this branch.');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

function replaceMirror(mirror: string, content: string): void {
  writeFileSync(mirror, JSON.stringify({ messages: [{ role: 'user', content, timestamp: 1 }] }));
}

it.each(['accepted', 'pending'])(
  'compacts the %s edited conversation and keeps its tail',
  async (edit) => {
    const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
    const requests: TranscriptContext[] = [];
    try {
      harness.setResponses([
        fauxAssistantMessage('Earlier reply.'),
        fauxAssistantMessage('Keep this recent reply.'),
        (context) => {
          requests.push(context);
          return fauxAssistantMessage('The edited conversation was summarized.');
        },
        (context) => {
          requests.push(context);
          return fauxAssistantMessage('Done.');
        },
      ]);
      await session.prompt('/freehand on');
      await session.prompt('RAW_HISTORY_TO_REMOVE '.repeat(20));
      if (edit === 'accepted') {
        replaceMirror(mirror, 'REPLACEMENT_FOR_SUMMARY');
      }
      await session.prompt('Recent prompt.');
      if (edit === 'pending') {
        writeFileSync(
          mirror,
          JSON.stringify({
            messages: [
              { role: 'user', content: 'REPLACEMENT_FOR_SUMMARY', timestamp: 1 },
              { role: 'user', content: 'PENDING_TAIL '.repeat(14), timestamp: 2 },
            ],
          }),
        );
      }
      await session.compact('Keep the replacement marker.');
      await session.reload();
      await session.prompt('What changed?');

      const [summaryRequest, nextRequest] = requests.map(({ messages }) =>
        JSON.stringify(messages),
      );
      expect(summaryRequest).toContain('REPLACEMENT_FOR_SUMMARY');
      expect(summaryRequest).toContain('Keep the replacement marker.');
      expect(summaryRequest).not.toContain('RAW_HISTORY_TO_REMOVE');
      expect(nextRequest).toContain('The edited conversation was summarized.');
      expect(nextRequest).not.toContain('RAW_HISTORY_TO_REMOVE');
      if (edit === 'accepted') {
        expect(nextRequest).toContain('Keep this recent reply.');
      } else {
        expect(nextRequest).toContain('PENDING_TAIL');
        expect(nextRequest).not.toContain('Keep this recent reply.');
      }
      expect(errors).toEqual([]);
    } finally {
      close();
    }
  },
);

it('uses transformed messages in the adopted tail and the settled mirror', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      pi.on('context', ({ messages }) => ({
        messages: [
          ...messages.map((message) =>
            message.role !== 'user'
              ? message
              : {
                  ...message,
                  content: Array.isArray(message.content)
                    ? message.content.map((block) =>
                        block.type === 'text'
                          ? { ...block, text: block.text.replace('RAW_', 'TRANSFORMED_') }
                          : block,
                      )
                    : message.content.replace('RAW_', 'TRANSFORMED_'),
                },
          ),
          { role: 'user', content: 'Context extension added this note.', timestamp: 2 },
        ],
      }));
    },
  );
  const requests: TranscriptContext[] = [];
  function record(context: TranscriptContext) {
    requests.push(context);
    return fauxAssistantMessage('Reply.');
  }
  try {
    harness.setResponses([record, record, record, record, record]);
    await session.prompt('/freehand on');
    await session.prompt('RAW_1');
    expect(readFileSync(mirror, 'utf8')).toContain('TRANSFORMED_1');
    replaceMirror(mirror, 'Edited prefix.');
    await session.prompt('RAW_2');
    await session.prompt('RAW_3');
    expect(JSON.stringify(requests[1]?.messages)).toContain('TRANSFORMED_2');
    const last = JSON.stringify(requests[2]?.messages);
    expect(last).toContain('Edited prefix.');
    expect(last).toContain('TRANSFORMED_2');
    expect(last).toContain('TRANSFORMED_3');
    expect(last).toContain('Context extension added this note.');
    expect(last).not.toContain('RAW_');
    expect(readFileSync(mirror, 'utf8')).not.toContain('RAW_');
    await session.reload();
    await session.compact('Preserve transformed messages.');
    await session.prompt('Continue after compaction.');
    const compactedView = JSON.stringify(requests.slice(3).map(({ messages }) => messages));
    expect(compactedView).toContain('TRANSFORMED_3');
    expect(compactedView).not.toContain('RAW_3');
    expect(errors).toEqual([]);
  } finally {
    close();
  }
});

it.each([
  { type: 'error', code: 'invalid_request_error', rollsBack: true, nested: false },
  { type: 'error', code: 'invalid_request', rollsBack: true, nested: true },
  { type: 'response.failed', code: 'invalid_request_error', rollsBack: true, nested: true },
  { type: 'response.failed', code: 'invalid_prompt', rollsBack: true, nested: true },
  { type: 'response.failed', code: 'rate_limit_exceeded', rollsBack: false, nested: true },
  { type: 'response.failed', code: 'server_error', rollsBack: false, nested: true },
])('handles a streamed $type with $code', async ({ type, code, rollsBack, nested }) => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    let afterFailure: TranscriptContext | undefined;
    harness.setResponses([
      fauxAssistantMessage('Original reply.'),
      async (_context, options, _state, model) => {
        const error = { code, message: 'The request was not completed.' };
        await options?.onProviderStreamEvent?.(
          type === 'response.failed'
            ? { type, response: { error } }
            : nested
              ? { type, error }
              : { type, ...error },
          model,
        );
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: error.message });
      },
      (context) => {
        afterFailure = context;
        return fauxAssistantMessage('Recovered.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Original history.');
    replaceMirror(mirror, 'Edited candidate.');
    await session.prompt('Try the candidate.');
    expect(harness.state.callCount).toBe(rollsBack ? 3 : 2);
    if (!rollsBack) {
      await session.prompt('Retry after a transient failure.');
    }
    const sent = JSON.stringify(afterFailure?.messages);
    expect(sent).toContain(rollsBack ? 'Original history.' : 'Edited candidate.');
    expect(sent.includes('Edited candidate.')).toBe(!rollsBack);
    expect(sent.includes('last accepted context was restored')).toBe(rollsBack);
    if (!rollsBack) {
      expect(sent.match(/loaded your edited context.json/g)).toHaveLength(1);
    }
    expect(errors).toEqual([]);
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

it('puts the edit adoption note before the meter on a bash continuation', async () => {
  const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
  try {
    let continuation: TranscriptContext | undefined;
    const edit = JSON.stringify({
      messages: [{ role: 'user', content: 'New prefix.', timestamp: 1 }],
    });
    harness.setResponses([
      fauxAssistantMessage(
        fauxToolCall('bash', {
          command: `printf '%s' '${edit}' > '${mirror}'`,
        }),
      ),
      (context) => {
        continuation = context;
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Edit the mirror.');
    const sent = JSON.stringify(continuation?.messages);
    expect(sent).toContain('New prefix.');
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

it.each(['new', 'fork', 'resume'])(
  'discards a pending edit across a %s session replacement',
  async (replacement) => {
    const { session, runtime, mirror, harness, errors, close } = await createFreeHandTestSession(
      false,
      undefined,
      undefined,
      undefined,
      true,
    );
    const requests: TranscriptContext[] = [];
    try {
      harness.setResponses([
        fauxAssistantMessage('Original.'),
        (context) => {
          requests.push(context);
          return fauxAssistantMessage('Continued.');
        },
      ]);
      await session.prompt('/freehand on');
      await session.prompt('Source conversation.');
      const source = session.sessionManager.getSessionFile();
      const leaf = session.sessionManager.getLeafId();
      if (!source || !leaf) {
        throw new Error('Pi did not persist the source session');
      }
      replaceMirror(mirror, 'Discard this pending content.');
      if (replacement === 'new') {
        await runtime.newSession();
      } else if (replacement === 'fork') {
        await runtime.fork(leaf, { position: 'at' });
      } else {
        const destination = SessionManager.create(session.sessionManager.getCwd(), dirname(source));
        // A stored message and response make a selectable Pi session file.
        destination.appendMessage({
          role: 'user',
          content: 'Destination conversation.',
          timestamp: 1,
        });
        destination.appendMessage(fauxAssistantMessage('Destination response.'));
        const file = destination.getSessionFile();
        if (!file) {
          throw new Error('Pi did not persist the destination session');
        }
        await runtime.switchSession(file);
      }
      await runtime.session.prompt('Continue here.');
      const sent = JSON.stringify(requests[0]?.messages);
      expect(sent).toContain('pending context.json edit was discarded');
      expect(sent).not.toContain('Discard this pending content.');
      expect(readFileSync(mirror, 'utf8')).not.toContain('Discard this pending content.');
      expect(errors).toEqual([]);
    } finally {
      close();
    }
  },
);

it('keeps a pending edited image if the whole view fits the compaction retention budget', async () => {
  const { session, mirror, harness, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([fauxAssistantMessage('Reply.'), fauxAssistantMessage('Next response.')]);
    await session.prompt('/freehand on');
    await session.prompt('Long unedited history. '.repeat(150));
    const image = { type: 'image', mimeType: 'image/png', data: 'eA==' };
    const pending = JSON.stringify({
      messages: [{ role: 'user', timestamp: 1, content: [image] }],
    });
    writeFileSync(mirror, pending);
    await expect(session.compact()).rejects.toThrow('Compaction cancelled');
    expect(readFileSync(mirror, 'utf8')).toBe(pending);
    expect(harness.state.callCount).toBe(1);
  } finally {
    close();
  }
});

it('distinguishes newer user messages from removed ones with the same timestamp', async () => {
  const { session, harness, mirror, close } = await createFreeHandTestSession();
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    let outgoing: TranscriptContext | undefined;
    harness.setResponses([
      fauxAssistantMessage('Earlier response.'),
      (context) => {
        outgoing = context;
        return fauxAssistantMessage('Later response.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('MESSAGE_TO_REMOVE');
    replaceMirror(mirror, 'Edited prefix.');
    await session.prompt('TRIGGER_WITH_THE_SAME_TIMESTAMP');
    const sent = JSON.stringify(outgoing?.messages);
    expect(sent).toContain('Edited prefix.');
    expect(sent).toContain('TRIGGER_WITH_THE_SAME_TIMESTAMP');
    expect(sent).not.toContain('MESSAGE_TO_REMOVE');
  } finally {
    time.mockRestore();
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

it('keeps a compacted pending tail provisional until a normal request accepts it', async () => {
  const { session, mirror, harness, close } = await createFreeHandTestSession();
  try {
    let restored = '';
    harness.setResponses([
      fauxAssistantMessage('Reply.'),
      fauxAssistantMessage('Summary.'),
      async (_context, options, _state, model) => {
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], {
          stopReason: 'error',
          errorMessage: 'Invalid image input.',
        });
      },
      (context) => {
        restored = JSON.stringify(context.messages);
        return fauxAssistantMessage('Recovered.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Previously accepted conversation. '.repeat(35));
    writeFileSync(
      mirror,
      JSON.stringify({
        messages: [
          { role: 'user', timestamp: 1, content: 'Edited summary prefix.' },
          {
            role: 'user',
            timestamp: 2,
            content: [{ type: 'image', mimeType: 'image/png', data: 'eA==' }],
          },
        ],
      }),
    );
    await session.compact();
    await session.reload();
    await session.prompt('Use the compacted context.');
    expect(restored).toContain('Previously accepted conversation.');
    expect(restored).toContain('last accepted context was restored');
    expect(restored).not.toContain('eA==');
  } finally {
    close();
  }
});

it('removes the pending mirror when navigating before the first local activation', async () => {
  const { session, mirror, harness, close } = await createFreeHandTestSession();
  try {
    harness.setResponses([
      fauxAssistantMessage('Earlier response.'),
      fauxAssistantMessage('Active response.'),
    ]);
    await session.prompt('Conversation before activating FreeHand.');
    const leaf = session.sessionManager.getLeafId();
    if (!leaf) {
      throw new Error('Pi did not create a leaf');
    }
    await session.prompt('/freehand on');
    await session.prompt('Conversation while active.');
    replaceMirror(mirror, 'Discard this.');
    await session.navigateTree(leaf);
    expect(existsSync(mirror)).toBe(false);
  } finally {
    close();
  }
});

it('preserves a rewritten newer prompt when the context handler drops a colliding older prompt', async () => {
  const { session, harness, mirror, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      pi.on('context', ({ messages }) => ({
        messages: messages.flatMap((message) => {
          const content = JSON.stringify(message);
          if (message.role === 'user' && content.includes('OLD_COLLISION')) {
            return [];
          }
          return message.role === 'user' && content.includes('NEW_COLLISION')
            ? [{ ...message, content: 'REWRITTEN_COLLISION' }]
            : [message];
        }),
      }));
    },
  );
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    let outgoing: TranscriptContext | undefined;
    harness.setResponses([
      fauxAssistantMessage('Earlier response.'),
      (context) => {
        outgoing = context;
        return fauxAssistantMessage('Later response.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('OLD_COLLISION');
    replaceMirror(mirror, 'Edited prefix.');
    await session.prompt('NEW_COLLISION');
    expect(JSON.stringify(outgoing?.messages)).toContain('REWRITTEN_COLLISION');
  } finally {
    time.mockRestore();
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

it('preserves trusted reasoning signatures while stripping signatures introduced by an edit', async () => {
  const { session, mirror, harness, close } = await createFreeHandTestSession();
  try {
    let sent = '';
    const trusted = fauxAssistantMessage([
      { type: 'thinking', thinking: 'Original reasoning.', thinkingSignature: 'trusted-replay' },
      { type: 'text', text: 'Original answer.', textSignature: 'trusted-text-signature' },
    ]);
    const untrusted = fauxAssistantMessage([
      { type: 'thinking', thinking: 'Edited reasoning.', thinkingSignature: 'untrusted-replay' },
      { type: 'text', text: 'Edited answer.', textSignature: 'untrusted-text-signature' },
      {
        type: 'toolCall',
        id: 'edited',
        name: 'bash',
        arguments: {},
        thoughtSignature: 'untrusted-tool-signature',
      },
    ]);
    harness.setResponses([
      trusted,
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage('Continued.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('Start.');
    const beforeEdit = readFileSync(mirror, 'utf8');
    expect(beforeEdit).toContain('trusted-replay');
    const edited = JSON.stringify(untrusted);
    writeFileSync(mirror, beforeEdit.replace('"messages": [', `"messages": [${edited},`));
    await session.prompt('Continue.');
    expect(sent).toContain('"thinkingSignature":"trusted-replay"');
    expect(sent).not.toContain('"thinkingSignature":"untrusted-replay"');
    expect(sent).toContain('"textSignature":"trusted-text-signature"');
    expect(sent).not.toContain('untrusted-text-signature');
    expect(sent).not.toContain('untrusted-tool-signature');
    expect(sent).toContain('Edited reasoning.');
  } finally {
    close();
  }
});

it('keeps a rewritten older prompt out of the edited tail if the newer prompt is filtered', async () => {
  const { session, harness, mirror, close } = await createFreeHandTestSession(
    false,
    undefined,
    (pi) => {
      pi.on('context', ({ messages }) => ({
        messages: messages.flatMap((message) => {
          const content = JSON.stringify(message);
          if (message.role === 'user' && content.includes('DROPPED_NEWER')) {
            return [];
          }
          return message.role === 'user' && content.includes('REMOVED_OLDER')
            ? [{ ...message, content: 'REWRITTEN_OLDER' }]
            : [message];
        }),
      }));
    },
  );
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    let outgoing: TranscriptContext | undefined;
    harness.setResponses([
      fauxAssistantMessage('Earlier answer.'),
      (context) => {
        outgoing = context;
        return fauxAssistantMessage('Later answer.');
      },
    ]);
    await session.prompt('/freehand on');
    await session.prompt('REMOVED_OLDER');
    replaceMirror(mirror, 'Edited prefix.');
    await session.prompt('DROPPED_NEWER');
    const sent = JSON.stringify(outgoing?.messages);
    expect(sent).toContain('Edited prefix.');
    expect(sent).not.toContain('REWRITTEN_OLDER');
    expect(sent).not.toContain('DROPPED_NEWER');
  } finally {
    time.mockRestore();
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

it('restores the accepted prefix if a pending edit is rejected after overflow compaction', async () => {
  const { session, mirror, harness, close } = await createFreeHandTestSession(true);
  let retry = '';
  const compactions: string[] = [];
  try {
    harness.setResponses([
      fauxAssistantMessage('Original reply.'),
      fauxAssistantMessage([], {
        stopReason: 'error',
        errorMessage: 'Requested token count exceeds the maximum context length of 4096 tokens.',
      }),
      fauxAssistantMessage('Overflow summary.'),
      async (_context, options, _state, model) => {
        await options?.onResponse?.({ status: 400, headers: {} }, model);
        return fauxAssistantMessage([], {
          stopReason: 'error',
          errorMessage: 'Invalid image input.',
        });
      },
      (context) => {
        retry = JSON.stringify(context.messages);
        return fauxAssistantMessage('Recovered.');
      },
    ]);
    session.subscribe((event) => {
      if (event.type === 'compaction_end' && event.result) {
        compactions.push(event.reason);
      }
    });
    await session.prompt('/freehand on');
    await session.prompt('The accepted original conversation. '.repeat(30));
    await session.prompt('/freehand compaction off');
    writeFileSync(
      mirror,
      JSON.stringify({
        messages: [
          { role: 'user', timestamp: 1, content: 'Unaccepted candidate prefix.' },
          {
            role: 'user',
            timestamp: 2,
            content: [{ type: 'image', mimeType: 'image/png', data: 'eA==' }],
          },
        ],
      }),
    );
    await session.prompt('Continue the work.');
    expect(compactions).toContain('overflow');
    expect(retry).toContain('The accepted original conversation.');
    expect(retry).not.toContain('Unaccepted candidate prefix.');
    expect(retry).not.toContain('eA==');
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
