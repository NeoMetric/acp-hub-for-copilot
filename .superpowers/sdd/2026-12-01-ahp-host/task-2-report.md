# Task 2 report: endpoint, connection, root state, client folders

## Built
- `src/core/clientFolders.ts`: `ClientFolders` (`report`, `recent`).
- `src/hosts/http/clientFoldersRoute.ts`: `PUT /v1/client/folders` (204, 400 on a bad body, 405 otherwise); wire types and `API_VERSION = 8` in `wire.ts`.
- `src/hosts/ahp/connection.ts` (`AhpConnection`, `RpcError`, codes), `host.ts` (`Host`: dispatch of `initialize`/`reconnect`/`ping`/`subscribe`/`unsubscribe`, `handlers` table, root refresh every 30 s and on initialize), `rootState.ts` (`rootAgentsOf`, `initialRootState`), `endpoint.ts` (`attachAhp`: `ws` `noServer`, upgrade on `/ahp` only, token via `carriesToken` or `tkn`, 401 otherwise).
- Ruling 1: `RunService.models()` plus the test `lists the saved models`.
- `ChannelStore` gets the host log at `debug` level.
- Wiring: `server.ts` (`ahpStore`, `onAhp` hook, route, exported `carriesToken`/`sameToken`), `headless.ts` (`clientFolders`), `main/server.ts` (`ahpStore: <root>/ahp`).
- Reducers load asynchronously, so `ChannelStore` gets a shim over `loadReducers()`; frames wait on that promise.

## Files
src: core/clientFolders, composition/headless, engine/agentRuns/RunService, hosts/ahp/{connection,endpoint,host,rootState}, hosts/http/{clientFoldersRoute,server,wire}, main/server.
test: ahp/{ahpClient,endpoint.test}, clientFolders.test, engine/{serverHarness,runService.test,wire.test}, server.test, serverLink.test, fixtures/stub-server.cjs.

## TDD
RED: `npx vitest run test/unit/ahp/endpoint.test.ts test/unit/clientFolders.test.ts test/unit/engine/runService.test.ts` -> `Test Files 3 failed, Tests 9 failed | 31 passed` (missing modules; `runs.models is not a function`).
GREEN: same files plus boundaries.test.ts -> `Test Files 4 passed, Tests 49 passed`.

## Gate
- typecheck, lint: clean. `node esbuild.js`: builds.
- Full `npx vitest run`: first run had 30 failures from `API_VERSION` 7 -> 8 (wire.test, server.test, serverLink.test, stub-server default). Updated those expectations (the "newer server" case now uses 9). Second run: `183 files passed, 2235 passed | 2 skipped`.

## dist/server.js reducer-import check
Ran `node dist/server.js` with a temporary `ACP_HUB_HOME`, token and port 48931, then a `ws` client sent `initialize` (got version `1.1.0`, `serverInfo.name acp-hub`, the root snapshot) and an unknown method (got `-32601`). Frames wait on the `loadReducers()` promise, which would have logged `Could not load the protocol reducers` on failure; the log had no such line (0 matches). The dynamic `import()` resolves in the bundle. The temp store and process were removed.

## Self-review
- No `vscode`/`copilot` in the new server files.
- No stray edits (`esbuild.js` unchanged).
- Unknown channel on `subscribe` answers `-32008`.
- A `reconnect` ahead of the server's `serverSeq` answers with snapshots.

## Concerns
- `wire.ts` has one pre-existing stray CR (git warns); not touched.
- `attachAhp` and `Host.dispose` close sockets on server `close`, but a graceful `server.close()` waits for open AHP sockets until `closeAllConnections` or the host dispose runs; `main` calls `closeAllConnections` after its grace period, but upgraded sockets may not be covered by that call. Dispose runs on the server `close` event, which only fires after sockets end. Consider calling `ahp.dispose()` from `stop()` in Task 4/5.
- `storeDir` and `clientFolders` are accepted but not yet used by the host.

## Fix round 1

**Changed:** `src\hosts\ahp\endpoint.ts` (dispose now terminates `sockets.clients` synchronously; `attachAhp` wraps `server.close` so any caller disposes the host first, ~lines 38-52). `test\unit\engine\serverHarness.ts`: removed the `ahp?.dispose()` pre-dispose, exposed `server`. 
**Test:** `test\unit\ahp\endpoint.test.ts` "lets the server close while an AHP client is still connected" (failed without the fix, passes with it).
**Commands:** `npx vitest run test/unit/ahp test/unit/server.test.ts` -> 3 files, 75 passed; `npx vitest run test/unit/engine` -> 427 passed, 1 skipped; `npm run typecheck` and `npm run lint` clean.
