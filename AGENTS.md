# Agent instructions

- At the beginning of every session, before any other response or action, invoke the `using-superpowers` skill.
- Keep replies concise.

## Two paths, kept apart

The server has two ways in, and they must not cross.

- **The chat-completions path.** `POST /v1/chat/completions`. It is a deliberately bare bridge: Claude runs with `settingSources: []`, Codex runs with its own tools switched off, and so on. This behaviour is intentional and final. Do not change it in any way, not even as a side effect of shared code. The one exception is the hub's usage tool, behind the chat-completions setting usageTool, with neutral text; no other hub tool is added to this path.
- **The AHP path.** The `/ahp` endpoint (`src/hosts/ahp`). Agents run in their own processes with the CLI's default behaviour: their own tools, their own approvals, and their own instruction files (`AGENTS.md`).

Rules:

- Keep the code of the two paths separate, so it is always clear which path a file serves. A path's code never reaches into the other path's code.
- Share code only when you are certain it will never need to differ between the paths. When in doubt, keep a copy per path.
- A change for one path must leave the other path's behaviour byte-for-byte the same, and its tests must prove that.
- The AHP path is `src/hosts/ahp`, `src/engine/agentRuns` and `src/adapters/native`. `test/unit/pathBoundary.test.ts` fails if either path imports the other.
- On the AHP path, an agent's permission behaviour is data in `registry/agents.json` (`sessionModes`), never code per agent. Autopilot is the hub's own loop, the same for every agent.
- The only model text the hub writes on the AHP path is the descriptions of its own tool groups (Autopilot, Subagents, Sessions, Usage), the Autopilot nudge and the handoff framing line, all neutral. A new tool group's text follows the same rule.
- Plan-limit readings are account state and are shared by both paths through src/engine/usage, which imports neither path.
- `/v1/runs` is dormant. It is not a client of either path; do not build on it.
- Settings come in three kinds: chat-completions settings, AHP settings and server settings. A setting of one path never affects the other path.
- Server settings (today the port and the restored-chat settings, `resume.*`) apply to both paths on purpose. A setting may be a server setting only if it means the same thing on both paths.
- The AHP path reads no agent setting and no common setting (`agents.<id>.*`); each agent runs on its CLI's defaults. An AHP setting, when one is needed, gets its own definitions and keys, never a chat-completions key.
- Install, sign-in, accounts and the on/off switches are shared by both paths, and are not settings.

## The AHP path speaks only the AHP spec

This rule is final. Anything outside the spec is not allowed.

The spec is the `@microsoft/agent-host-protocol` package at the version pinned in `package.json` (its types are in `node_modules/@microsoft/agent-host-protocol/src/types`). Everything the server and a client exchange over `/ahp` must be defined there.

- Never add a method, action, notification, field or `_meta` key of the hub's own, and never give a spec field a meaning of its own.
- Do a job with the action the spec gives for it. For example, a session or chat title goes out as `session/titleChanged` and `session/chatUpdated`.
- Honour the spec's MUST and SHOULD rules. For example, a chat's own state and its summary in the session hold the same fields, and a change to one is announced with `session/chatUpdated`.
- Bookkeeping inside the server that sends nothing over the wire is fine, as long as what the clients see stays within the spec.
- If the spec has no way to do something, do not invent one. Leave it out and say so.

## The server stays client-neutral

This rule is final. Do not bend it, work around it, or add "temporary" exceptions.

The server must hold zero knowledge of any client. It must not know VS Code, Copilot, or any client that comes later. The server is everything bundled into `dist/server.js` (see `esbuild.js`): `src/main`, `src/composition`, `src/engine`, `src/adapters`, `src/hosts/http`, `src/hosts/ahp`, and every file of `src/core` they import.

In that code, never add:

- text written for the model that names or assumes a client: identities ("running inside VS Code"), content rules ("Follow Microsoft content policies"), notes about how the client runs tools;
- parsing of a client's tags or prompt structure, such as `<session_context>`, `<modeInstructions>`, `<userRequest>`, or `session-state/` paths;
- a client's file conventions, such as `.github/instructions` or `*.prompt.md`;
- names taken from a client, such as an MCP server called `vscode`;
- branches that treat one client, or one client-and-agent pair, differently.

The system prompt and everything injected into it are the client's responsibility. The client sends the prompt; the server applies it through each agent's own mechanism and writes no text of its own.

A client may also send its customizations as AHP plugins; the server copies their skills, agents, commands and rules and gives them to each agent through that agent's own mechanism (`src/adapters`), and writes no text of its own.

Client-specific code lives only under that client's host folder. For VS Code that is `src/hosts/vscode`, bundled into `dist/extension.js`.

Agent knowledge is not client knowledge. How an agent names tools, takes a system prompt or reports usage belongs in `src/adapters` and `registry/agents.json`, written so that it holds for any client.

`src/adapters/providers` is server code, so this rule covers it.

If a change seems to need client knowledge in the server, put it in the client instead. If the server has to carry something, make it a neutral field of the wire contract (`src/hosts/http/wire.ts`) that the client fills in.

The design behind this rule is `docs/superpowers/specs/2026-11-22-client-owned-system-prompt-design.md`.
