# Deputy interactive control implementation plan

**Goal:** Make a Feishu review reach the original visible agent, including agents working on recurring assignments.

**Architecture:** The control service owns durable identities, watches and per-session delivery. Herdr supplies live presence and input, CLI records supply actual turn boundaries, and Feishu message IDs identify the conversation to continue.

**Tech stack:** Node 22 ESM, SQLite, Herdr 0.9.5, Feishu WebSocket and polling.

For each requirement write failing Node tests first, implement, run its test file, then check integration. Preserve the dirty workspace, existing tasks, reminders and non-Herdr compatibility.

1. REQ-038: `src/herdr.js`, `src/live.js`, `scripts/spawn-agent.mjs`. Implement `discoverLive()` and `sendLive(session, text)` with identity checks, explicit busy/error results, no fallback to another process. Test with `node --test tests/herdr-live.test.js` and a disposable real pane.
2. REQ-039: `src/taskwatch.js`, `src/tasks.js`. Use native transcript completion across agent kinds; distinguish an unavailable manager from a closed pane. Run `node --test tests/taskwatch.test.js tests/tasks.test.js`.
3. REQ-040: `src/recurring.js`. Persist chat-owned periodic jobs, one active turn per target, pause/resume, missed ticks, change filtering and error reporting. Run `node --test tests/recurring.test.js`.
4. REQ-041: `src/intent.js`. Resolve explicit targets, recent review context and ambiguous instructions without a worker CLI. Run `node --test tests/intent.test.js`.
5. REQ-042/043: `src/control.js`, `src/commands.js`, `src/index.js`, `src/tools.js`, `src/reply-routing.js`. Connect commands, quoted messages, approved tools, new tasks and timer dispatch to the same session registry and queue. Persist chat-specific progress and completion cursors. Test competing turns, stale bindings, restart, failed delivery and deduplication in `tests/control.test.js`.
6. Run `npm run verify`, `git diff --check`, then check the installed service and WebSocket readiness. Document commands, defaults, operational limits and recovery in `README.md`.
