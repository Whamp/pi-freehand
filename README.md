<img src="assets/icon.svg" width="64" height="64" alt="">

# pi-freehand

Give Pi a shell, an editable conversation, and a meter. Pi continues to run the
session, execute tools, and talk to the model. The FreeHand behaviors are opt-in.

## Install and try

Requires Pi 1.8.0 or a compatible version.

```sh
pi install git:github.com/Whamp/pi-freehand
pi --freehand
```

Use `pi install ./pi-freehand` from a parent directory for a local checkout, or
`pi -e ./pi-freehand --freehand` to try it for one invocation.

## Settings

- `--freehand` starts with FreeHand enabled. `/freehand on` and `/freehand off`
  switch modes in a running session.
- `/freehand status` shows the mode, feature choices, and context file path.
  `/freehand` does the same.
- `/freehand <feature> <on|off>` sets one feature. Choices persist in the active
  session branch and apply when FreeHand is on. Imported and forked sessions
  need their own local opt-in.

| Feature | Default in FreeHand mode |
| --- | --- |
| `prompt` | Use Microsoft's FreeHand prompt. |
| `bash` | Declare only Pi's built-in `bash`. It accepts a model-set `timeout` in seconds. For long jobs use `nohup` with redirected input and output. |
| `meter` | Append one model-visible meter line per turn and show it in the footer. Use raw Pi usage for the totals so deleting a meter line has no effect on accounting. |
| `context` | Mirror the conversation to an editable JSON file. |
| `compaction` | Cancel automatic compaction. Pi's manual `/compact` remains available. |

The meter includes input from cache reads and writes, with cache reads shown
separately. It includes recorded usage for the active branch, including manual
compaction. Cost comes from Pi's provider or catalog accounting. Elapsed time
starts when Pi created the session.

## Context file

Pi's agent directory holds `freehand/session-<id>-<file-key>/context.json`. The
key comes from the session file path so copies with the same ID get separate
mirrors. The path respects `--agent-dir`. For `--no-session`, FreeHand uses a
process-specific directory and removes it on normal shutdown.

The `messages` array is editable. Remove, shorten, or reorder messages, or add
a user message. Keep assistant tool calls paired with their tool results and
leave provider signatures intact. To add an image, place the following block
inside an existing user message's `content` array, with the actual base64 data.

```json
{"type":"image","data":"<base64 bytes>","mimeType":"image/png"}
```

The `system` field shows the effective prompt and tool declarations. Pi
continues to own those settings. The file mirrors Pi's message format before the
provider translates it to its own request format. The model must support
images, and Pi's image-blocking setting still applies.

Pi writes the file before each model call and again after the final response.
A hash identifies edits. On the next call, the extension sends the edited
messages followed by messages added since the last write, such as the bash
call that made the edit, its result, and the meter. Malformed files produce a
harness note and keep the previous conversation. If the provider rejects the
edit with HTTP 400, 413, 415, 422, or a recognized image validation error, the extension
restores the last accepted conversation and retries once.

## How this fits into Pi

- `before_agent_start` supplies the prompt. It attaches Pi's already loaded
  environment, context files such as `AGENTS.md`, and skill names, descriptions,
  and paths as a conversation message alongside the first request. This keeps
  the short upstream prompt intact and lets the model edit project context.
- `session_start` restores the session settings and the tool loadout.
  Switching the mode off restores the prior tools and Pi's own prompt for the
  next request. Explicit Pi tool flags take precedence when resuming after a
  switch-off. If the invocation disables Bash, FreeHand follows Pi's tool
  selection.
- `turn_end` adds the meter as a hidden Pi custom message. Pi passes it to the
  model, and the extension displays the same line in the footer.
- `context_with_system` mirrors the effective request and adopts file edits.
  The extension keeps accepted message prefixes next to the private mirror.
  A Pi custom entry references each prefix so inserted and reordered
  messages follow the active branch and survive resume and `/reload`.
  During rollback, a Pi `context_edit` entry omits the failed reply.
  Pi's tree navigation saves unaccepted edits for when you return to that
  branch. Accepted prefixes remain in the private session directory for as
  long as their Pi history may reference them.
- `session_before_compact` cancels threshold and overflow compaction while the
  feature is on. Manual compaction uses Pi's native history and starts a new
  editable baseline. Pi's raw session history remains available for display and
  accounting.

The editable view applies to the primary conversation. A feature switch stops the extension adding new
messages for that feature. Historical context remains editable. Pi still owns model
transport, retry policy, and any provider-specific context conversion. Use one
live Pi process per session. Save external edits while Pi is idle so they
are available before the next mirror update. Extensions that also change the prompt, tool
loadout, or request context can change what reaches the model.

## Development

Run `pnpm install --frozen-lockfile` and `pnpm check` for types, lint, formatting,
and tests. Run `pnpm test:mutation` for Stryker's mutation gate. The local
security review workspace is in `.deepsec`.

## Attribution

The vendored prompt is from Microsoft FreeHand at commit
`09fdd4dbbc1de89080eafb8c08c5718222aff1c4`. Its MIT license and copyright
notice are in [LICENSE-FreeHand](LICENSE-FreeHand). [Upstream prompt](https://github.com/microsoft/FreeHand/blob/09fdd4dbbc1de89080eafb8c08c5718222aff1c4/src/freehand/prompt.md) ·
[Freehand paper](https://arxiv.org/abs/2612.02442)
