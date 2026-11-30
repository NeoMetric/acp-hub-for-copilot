# Agent instructions

Also follow the repository architecture rules in [.github/copilot-instructions.md](.github/copilot-instructions.md) (especially keeping the server client-neutral).

## Do not upgrade Antigravity CLI (`agy`) past `1.5.16`

`AGY_VERSION` in [src/adapters/googleCli.ts](src/adapters/googleCli.ts) is intentionally pinned to **`1.5.16`**. Do **not** bump it to `1.5.17` or later (verified through `1.5.20`) unless both upstream quota issues below are resolved or the adapter no longer relies on `--agent`:

1. **4× quota multiplier on custom agents (`google-antigravity/antigravity-cli#1890`)**
   - Starting in `agy 1.5.17` (2026-11-25), custom agent sessions rewrite `ModelRequest.RequestType` from `"agent"` to `"custom_agent"`, burning **4× Gemini 5-hour and weekly quota per token**.
   - Google confirmed this is intentional and closed the issue; `1.5.18`–`1.5.20` keep this behavior.
   - [src/adapters/google.ts](src/adapters/google.ts) launches `agy acp --agent=acp-hub-copilot` (with `tools: []` to disable Antigravity's built-in tools), so upgrading past `1.5.16` immediately triggers 4× quota burn. `1.5.16` still sends `"agent"` (1×).

2. **Silent quota drain from background safety pre-checks (`google-antigravity/antigravity-cli#1886`)**
   - Before tool calls (including `call_mcp_tool`), `agy` runs a background pre-check (`sir_flash_lite`) that on HTTP 429/503 or false positives escalates to a heavy full-trajectory review (`severe_internal_risks_agy` / `gemini-4-hydrogen-sonar`, ~250K–300K chars per call). These hidden calls are omitted from local conversation DBs and reported token usage, yet bill against the user's main 5h/weekly quota.
   - Still open and reproducible as of `1.5.20`; community telemetry shows the false-positive escalation rate more than doubled in `1.5.18`–`1.5.19` compared to earlier versions.

3. **Guard against silent in-place auto-updates**
   - `agy`'s background updater can overwrite a pinned `1.5.16` binary in place if `AGY_CLI_DISABLE_AUTO_UPDATE=1` is not set.
   - [src/adapters/googleHub.ts](src/adapters/googleHub.ts) already passes `AGY_CLI_DISABLE_AUTO_UPDATE: '1'`; keep this intact and pass it whenever invoking `agy` (including `googleLaunchSpec` in [src/adapters/google.ts](src/adapters/google.ts) if updated).
