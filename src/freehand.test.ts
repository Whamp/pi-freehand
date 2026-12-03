import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  InMemoryCredentialStore,
} from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import { freehandContextPath } from './freehand-context.ts';
import {
  freehandActivationEntry,
  defaultFreeHandSettings,
  freehandSettingsEntry,
} from './freehand-settings.ts';
import installFreeHandExtension from './freehand.ts';

/** Runs the same Pi session and extension lifecycle as the CLI, using Pi's scripted test provider. */
async function createFreeHandTestSession(
  automaticCompaction = false,
  seed?: (manager: SessionManager) => void,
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
    compaction: { enabled: automaticCompaction, reserveTokens: 3072, keepRecentTokens: 20 },
    retry: { enabled: false },
  });
  const sessionManager = SessionManager.inMemory(cwd);
  seed?.(sessionManager);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noSkills: true,
    noContextFiles: true,
    systemPrompt: 'Use the standard test prompt.',
    extensionFactories: [installFreeHandExtension, (pi) => pi.registerProvider(harness.provider)],
  });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(cwd, 'models-cache'),
    refreshOnCreate: false,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    sessionManager,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model: harness.getModel(),
    thinkingLevel: 'off',
  });
  const errors: string[] = [];
  await session.bindExtensions({ onError: (event) => errors.push(event.error) });
  const mirror = freehandContextPath(sessionManager.getSessionId());
  return {
    session,
    mirror,
    harness,
    errors,
    close: () => {
      session.dispose();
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

it.each(['on', 'off'])(
  'preserves an unaccepted edit across branches with context %s',
  async (contextSetting) => {
    const { session, mirror, harness, errors, close } = await createFreeHandTestSession();
    try {
      harness.setResponses([
        fauxAssistantMessage('Base reply.'),
        fauxAssistantMessage('Other reply.'),
        (context) => {
          expect(JSON.stringify(context.messages)).toContain('Only on the edited branch.');
          return fauxAssistantMessage('Edit retained.');
        },
      ]);
      await session.prompt('/freehand on');
      await session.prompt('First branch.');
      const first = session.sessionManager.getLeafId();
      await session.prompt('Other branch.');
      const other = session.sessionManager.getLeafId();
      if (!first || !other) {
        throw new Error('Pi did not create both conversation branches');
      }

      await session.navigateTree(first);
      writeFileSync(
        mirror,
        '{"messages":[{"role":"user","content":"Only on the edited branch.","timestamp":1}]}',
      );
      await session.prompt(`/freehand context ${contextSetting}`);
      const edited = session.sessionManager.getLeafId();
      if (!edited) {
        throw new Error('Pi did not preserve the editable branch');
      }
      await session.navigateTree(other);
      expect(readFileSync(mirror, 'utf8')).not.toContain('Only on the edited branch.');

      await session.navigateTree(edited);
      await session.prompt('/freehand context on');
      await session.prompt('Resume work on this branch.');
      expect(session.getLastAssistantText()).toBe('Edit retained.');
      expect(errors).toEqual([]);
    } finally {
      close();
    }
  },
);
