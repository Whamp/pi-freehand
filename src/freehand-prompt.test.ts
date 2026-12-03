import { readFileSync } from 'node:fs';

import type { Skill } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';

import { describeFreeHandProject, renderFreeHandPrompt } from './freehand-prompt.ts';

it('uses the upstream prompt with only the two substitutions when all features are enabled', () => {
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
  expect(prompt).toContain('When the task is done, reply without calling a tool');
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
    contextFiles: [{ path: '/repo/AGENTS.md', content: 'Project context.' }],
    skills: [skill, { ...skill, name: 'manual-only', disableModelInvocation: true }],
  });
  expect(project).toContain('cwd: /repo');
  expect(project).toContain('<project_context path="/repo/AGENTS.md">\nProject context.');
  expect(project).toContain('review: Review a patch (/repo/skills/review/SKILL.md)');
  expect(project).not.toContain('manual-only');
});
