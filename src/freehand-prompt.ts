import { readFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { basename } from 'node:path';

import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';

export const freehandProjectEntry = 'freehand-project-context';

const template = readFileSync(new URL('./freehand-prompt.md', import.meta.url))
  .toString()
  .trim();
const imagePart =
  '{"type":"image","data":"<base64 bytes>","mimeType":"image/png"} in a user message\'s content array';

/** Renders Microsoft's prompt with Pi's path and image block and the enabled features. */
export function renderFreeHandPrompt(
  path: string,
  bash: boolean,
  context: boolean,
  meter: boolean,
): string {
  let prompt = template;
  if (!bash) {
    prompt = prompt.replace('Tool: bash.\n\n', '');
  }
  if (!context) {
    prompt = prompt.replace(/Your editable context.*\n\n/, '');
  }
  if (!meter) {
    prompt = prompt.replace(/After each turn .*? elapsed time\. /, '');
  }
  return prompt.replace('{image_part}', imagePart).replaceAll('{transcript_path}', () => path);
}

/** Presents Pi's already-discovered project files and skill inventory as conversation context. */
export function describeFreeHandProject(options: BuildSystemPromptOptions): string {
  const parts = [
    `<environment>\ncwd: ${options.cwd}\nos: ${platform()} (${arch()})\nshell: ${basename(process.env.SHELL ?? 'bash')}\ndate: ${new Date().toISOString().slice(0, 10)}\n</environment>`,
  ];
  for (const file of options.contextFiles ?? []) {
    parts.push(
      `<project_context path=${JSON.stringify(file.path)}>\n${file.content.trim()}\n</project_context>`,
    );
  }
  const skills = options.skills?.filter((skill) => !skill.disableModelInvocation) ?? [];
  if (skills.length) {
    const rows = skills.map((skill) => `- ${skill.name}: ${skill.description} (${skill.filePath})`);
    parts.push(`<skills>\n${rows.join('\n')}\n</skills>`);
  }
  return `<context>\n${parts.join('\n\n')}\n</context>`;
}
