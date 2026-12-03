import { readFileSync } from 'node:fs';

import type { Skill } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import {
  describeFreeHandProject,
  freehandProjectEntry,
  renderFreeHandPrompt,
} from './freehand-prompt.ts';

it('uses the FreeHand prompt with the path and image substitutions when all features are enabled', () => {
  const template = readFileSync(new URL('./freehand-prompt.md', import.meta.url), 'utf8').trim();
  const path = '/private/pi/session/context.json';
  const expected = template
    .split('{transcript_path}')
    .join(path)
    .replace(
      '{image_part}',
      '{"type":"image","data":"<base64 bytes>","mimeType":"image/png"} in a user message\'s content array',
    );
  expect(renderFreeHandPrompt(path, true, true, true)).toBe(expected);
});

it('removes only the guidance for the features switched off', () => {
  const prompt = renderFreeHandPrompt('/private/pi/session/context.json', false, false, false);
  expect(prompt).not.toContain('Tool: bash.');
  expect(prompt).not.toContain('context.json');
  expect(prompt).not.toContain('After each turn');
  const template = readFileSync(new URL('./freehand-prompt.md', import.meta.url), 'utf8').trim();
  const introduction = template.split('\n\n')[0];
  expect(prompt).toBe(
    introduction +
      '\n\nWhen the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.',
  );
});

it('describes loaded project files and exposes only model-invocable skills', () => {
  const skill: Skill = {
    name: 'review',
    description: 'Review a patch',
    filePath: '/repo/skills/review/SKILL.md',
    baseDir: '/repo/skills/review',
    sourceInfo: {
      path: '/repo/skills/review/SKILL.md',
      source: 'local',
      scope: 'project',
      origin: 'top-level',
    },
    disableModelInvocation: false,
  };
  const project = describeFreeHandProject({
    cwd: '/repo',
    contextFiles: [
      { path: '/repo/AGENTS.md', content: ' \nProject context. \n ' },
      { path: '/repo/client/AGENTS.md', content: 'Client context.' },
    ],
    skills: [
      skill,
      { ...skill, name: 'format', description: 'Format the repository.' },
      { ...skill, name: 'manual-only', disableModelInvocation: true },
    ],
  });
  expect(project).toContain('cwd: /repo');
  expect(project).toMatch(/<\/environment>\n+<project_context/);
  expect(project).toContain(
    '<project_context path="/repo/AGENTS.md">\nProject context.\n</project_context>',
  );
  expect(project).toContain(
    '<project_context path="/repo/client/AGENTS.md">\nClient context.\n</project_context>',
  );
  expect(project).toContain(
    '- review: Review a patch (/repo/skills/review/SKILL.md)\n- format: Format the repository.',
  );
  expect(project).not.toContain('manual-only');
});

it('reports the date and default shell even when there is no project context', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T17:00:00.000Z'));
  vi.stubEnv('SHELL', undefined);
  try {
    const project = describeFreeHandProject({ cwd: '/repo' });
    expect(project).toContain('shell: bash\ndate: 2026-12-03\n</environment>');
    expect(project).not.toContain('<skills>');
    expect(project).not.toContain('<project_context');
    expect(freehandProjectEntry).toBe('freehand-project-context');
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});
