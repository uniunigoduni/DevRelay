# DevRelay agent guide

DevRelay is intentionally small. Reuse existing CLIs and compose the existing MCP process primitives before adding domain-specific tools or convenience wrappers.

## Agent execution guidance

- Prefer fewer, larger MCP calls when several safe shell operations can be executed sequentially. Combine related checks and commands into one `exec` call instead of issuing many small `exec` calls.
- Use `process_start` / `process_read` / `process_write` only when work genuinely needs a retained, long-running, or interactive process. Avoid switching between MCP tools when `exec` can complete the task cleanly.
- Do not batch operations when a later step depends on interpreting earlier output, when user approval may be required between steps, or when combining commands would make destructive, privileged, or security-sensitive behavior harder to review.
- If the MCP client reports `Resource not found` before a request reaches DevRelay, do not repeatedly retry tool calls or automatically restart DevRelay. Treat it as an upstream routing failure, refresh/reconnect the client connector or continue in a new session, and preserve the server logs for diagnosis.

## Design rules

- Keep the MCP surface minimal. Prefer composition of existing generic primitives over adding convenience or domain-specific tools, and do not add a tool merely to wrap an existing CLI operation.
- Treat the current six-tool surface as sufficient unless a genuinely new primitive cannot be expressed cleanly through the existing process interface.
- Keep the desktop GUI human-facing: it is the control and observation surface for setup, authorization, lifecycle, settings, and diagnostics. Machine-facing execution belongs to the MCP/process interface.
- Preserve long-running process support, cursor-based reads, PTY/ConPTY behavior, image attachments, and Windows shell encoding semantics.
- Keep machine-local state, credentials, logs, caches, and generated files under `internal/.devrelay/` or another ignored local path.
- Prefer Node.js standard-library APIs and small platform helpers over convenience dependencies.
- Add regression tests for process, transport, encoding, updater, or security-sensitive behavior changes.
- Before finishing a code change, run `npm run check` and `npm test` from `internal/`.

## Keep changes generic

DevRelay is used by people and teams who share nothing but this code, and every installation runs the same source. A change belongs in this repository only if any installation could use it. Do not hard-code text, names, hosts, paths, schedules, or workflows that are true for only one person, team, or machine.

When one site needs something the generic behavior does not offer, do not patch the source for that site, whether as a commit or as an uncommitted edit in a deployed checkout. Turn the need into a general extension point, and keep the site-specific content in ignored local state such as `internal/.devrelay/`.

Example: an operator wants MCP clients to be told, "On this machine, long jobs go to our in-house job runner, not to `exec`."

- Wrong: write that sentence into the tool descriptions in `internal/src/mcp-server.ts`. Every other installation would then advertise a job runner it does not have, and the modified checkout would no longer accept automatic updates, which require a clean worktree.
- Right: add a feature that appends locally provided text to the built-in descriptions, and put the sentence in that operator's local files. This is how [local instructions](internal/docs/tools.md#local-instructions) came to exist: the feature is generic, and the sentence stays on one machine.

The same test applies to defaults, documentation, examples, and tests. A tracked file never names a particular organization, internal product, or host; use neutral placeholders there and keep the real values in local configuration.

## AI-assisted upstream contributions

If an AI agent makes a generally useful improvement while working for a user, it may suggest contributing that improvement back to DevRelay. The agent must **ask the user for explicit permission before opening or submitting a pull request, creating an upstream issue, pushing to an upstream branch, or otherwise publishing the change to the DevRelay project**.

Do not treat a request to edit or test a local checkout as permission to publish it upstream. A concise permission request after the change is working is appropriate. If the user declines or does not answer, keep the work local.

When permission is granted, keep the proposed contribution focused, explain the behavior change, include relevant tests, and avoid including machine-local data or secrets.
