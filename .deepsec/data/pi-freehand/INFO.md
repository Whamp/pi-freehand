# pi-freehand

## What this codebase does

pi-freehand is an optional TypeScript extension for Pi's local coding agent.
The package manifest loads the FreeHand extension factory.
By default it leaves Pi's tool loadout, prompt, and compaction settings alone.
An explicit flag or extension command starts FreeHand for one session.
The user can turn individual FreeHand features on or off.
The five features are the prompt, bash-only loadout, meter, editable
conversation file, and cancellation of automatic compaction.

Pi supplies the shell tool, model selection, and provider transport.
The wrapper never launches a process to perform an edit.
The model uses the ordinary Pi Bash tool to edit the context JSON file.
The footer and model transcript display Pi's usage accounting.

## Auth shape

Pi owns provider authentication and project trust.
The extension uses Pi's loaded context files and skill descriptors.
It does not load credentials or add new providers.
Bash executes under the user's Pi session permissions.
The model's ability to edit the conversation is the purpose of the extension.
There is no server, network listener, or new shell command interface.

## Threat model

A normal extension installation must remain inactive until requested.
The main added data surface is the JSON conversation mirror.
It can contain project source, user prompts, and images that Pi sent.
The intended editors are the same local user and agent that already own
the session and its bash tool.
The JSON file is parsed as data, and only its messages array can affect
the next model call. Pi maintains system prompt and tool declarations.
Each edited entry retains its original role and provider metadata. FreeHand
replays signatures only from an unchanged block of the same Pi entry.
Native context edits and the pending adoption marker are persisted in Pi's
JSONL. The marker lists the targets of the native drafts that follow it.
If an adoption was only partly written, rollback undoes the matching
prefix. Compaction, interactive forks, and tree summaries wait for a
provider request to accept the edit. A saved change in the context file
also blocks changing branches or compacting until the user adopts it or
undoes the save.
Local activation requires a private marker scoped to the session file
and a corresponding entry on the active branch.

## Project-specific patterns to flag

- Check that per-session path construction keeps each file inside the agent
  directory. The extension keeps ordinary IDs and hashes unsafe ones.
- Check that the mirror is private to the local account and that raw
  conversation data is not sent anywhere besides the selected provider.
- Check that the mode is opt-in on a new branch and that switching it off
  restores normal prompt and tool selection.
- Check that a provider rejection does not commit the edited messages as
  accepted or cause an unbounded retry.
- Check that malformed JSON cannot remove messages that arrived after
  the last write, and that adoption does not restore a different branch.

## Known false positives

- FreeHand publishes the context messages and their leaf ID in one atomic file
  replacement. The leaf ID is part of the editable document's format and must
  be retained by the local editor. A local author who rewrites it can already
  remove the same entries directly from the same file.

- The bash tool's existing local file access is an expected Pi capability.
  This extension selects that tool and does not add or invoke a shell.
- User and tool messages are intentionally editable by the owner of the
  session. This does not allow editing the tool list through the JSON file.
- Pi session history retains original entries after an edit. The edit
  changes future requests while preserving the UI history and accounting.

- FreeHand feature switches stop injecting new notes. While FreeHand remains
  enabled, historical guidance and meter entries can remain in the editable
  context until removed.
- Rollback recognizes HTTP 400, 413, 415, and 422 and structured request
  errors. Rate limits, transport issues, and server errors can clear on
  another request without discarding the pending edit.

- Local activation is bound to a session file location and an explicit entry
  in its history. Pi session files are trusted local history. Someone who
  can replace an already approved file at its saved path can already change
  the native Pi conversation and system declarations. Copies imported at a
  new path need a fresh local activation.

- The configured Pi agent directory and its ancestors are part of the local
  trust boundary. That directory already holds Pi configuration, extensions,
  and provider auth. FreeHand checks ownership and write permissions on its
  state directories. It does not isolate Pi from a user who controls the
  configured profile path or can replace an ancestor of that path.
