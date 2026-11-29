# Account UI Compact Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Example model-id previews, a "Default" prefill and inline name validation in Add account; agent and account switches that look different (option B); full ids on a one-line Models list; and compact density on every tab.

**Architecture:** Example model names live in the registry JSON and reach the page as an optional `exampleModels` on the agent card and provider type views. Everything else is page-side: render helpers in `src/ui/render.ts`, live updates in `src/ui/page.ts`, styles in `media/sidebar.css`. Server validation and the HTTP wire contract do not change.

**Tech Stack:** TypeScript, plain HTML strings, one stylesheet, vitest.

**Spec:** `docs/superpowers/specs/2026-11-29-account-ui-compact-design.md`

## Global Constraints

- The server stays client-neutral: no client names or client text anywhere touched (see `.github/copilot-instructions.md`).
- Errors use Signal Ink (`var(--sig-ink)`). No new colour.
- Body text stays 13 px/20 px. Every control keeps the 2 px Ink focus ring.
- Account name rules mirror `validateAccountName`: 1–20 chars; letters, digits, spaces, hyphens; unique case-insensitive and by slug (`name.trim().toLowerCase().replace(/[ -]+/g, '-')`).
- Copy: preview caption `Its models appear as`, then `e.g.` and up to 3 ids. First-account note: `The first account keeps the short <prefix>/ prefix.` Duplicate message: `"<Existing name>" is already used by another <Type display name> account.` Empty: `Give the account a name.` Characters: `Use letters, digits, spaces and hyphens only.`
- Example names: claude `sonnet`, `opus`; codex `gpt-6.1-sol`, `gpt-6-luna`; google `gemini-4-hydrogen`, `gemini-3.8-flash`. Providers: openrouter `anthropic/claude-sonnet-5`, `openai/gpt-6.1-sol`; opencode-go: take two values from its current model list if known, else omit (falls back to `<model>`).

## Review Focus

- A redraw while typing (state push) must keep the typed name, its error and the preview. Test in Task 2.
- A failed add re-opens the panel with the attempted name, which must not be flagged as a duplicate of itself. Test in Task 2.
- A card whose agent switch is off and has only one account must still show both switches. Test in Task 3.
- Long ids on the Models page (`openrouter-work/anthropic/claude-sonnet-5`) must not push the row past the panel width; the full id stays in `title`. Test in Task 4.
- Rename mode on the Models page must keep today's inputs and Save/Cancel. Test in Task 4.

---

### Task 1: Example model names reach the page

**Files:**
- Modify: `registry/agents.json`, `registry/providers.json`
- Modify: `src/core/vendors.ts` (`RegistryAgent.exampleModels?: string[]`), `src/core/adapter.ts` (`AgentAdapter.exampleModels?: readonly string[]`), `src/core/provider.ts` (`ProviderTypeEntry.exampleModels?: string[]`)
- Modify: `src/adapters/claude.ts`, `src/adapters/codex.ts`, `src/adapters/google.ts` (`exampleModels: registry.exampleModels`)
- Modify: `src/ui/messages.ts` (`AgentCardState.exampleModels?: string[]`, `ProviderTypeView.exampleModels?: string[]`), `src/ui/controlPage.ts` `buildCard`, `src/engine/providers/control.ts` (type list mapping, line ~60)
- Test: `test/unit/controlPage.test.ts`, `test/unit/providers/control.test.ts`

**Interfaces:**
- Produces: `AgentCardState.exampleModels?: string[]` (type entries only, copied from `typeIdOf(adapter)`'s adapter so account entries can read it too); `ProviderTypeView.exampleModels?: string[]`.

- [ ] **Step 1: Failing tests.** `controlPage.test.ts`: `it('passes the example model names of an agent to its card')`, a fake adapter with `exampleModels: ['sonnet', 'opus']` gives `state.agents[0].exampleModels` equal to `['sonnet', 'opus']`, and an adapter without it gives no `exampleModels` key. `control.test.ts`: `it('lists the example model names of a provider type')`, same shape on `types()`.
- [ ] **Step 2: Run** `npx vitest run test/unit/controlPage.test.ts test/unit/providers/control.test.ts`: the new tests fail.
- [ ] **Step 3: Implement.** Add the JSON fields with the Global Constraints values, the type fields, and the mappings. Spread the field only when defined, as `keyHelpUrl` already does.
- [ ] **Step 4: Run** the same command: PASS. Run `npm run typecheck`: clean.
- [ ] **Step 5: Commit** `feat(registry): example model names for account previews`.

### Task 2: Add account preview, Default prefill, inline validation

**Files:**
- Modify: `src/ui/render.ts` (`renderAddAccountPanel`, `renderProviderAdd`, new helpers), `src/ui/page.ts` (input handler ~line 569 and ~545, `addAccount`, provider add), `media/sidebar.css` (`.ids`, `.field[aria-invalid="true"]`, `.fld-error`)
- Test: `test/unit/sidebarRender.test.ts` (`account cards`, `the account controls of the page`), `test/unit/providers/providerRender.test.ts`

**Interfaces:**
- Produces in `render.ts`:
  - `export function exampleIds(prefix: string, examples: readonly string[] | undefined): string[]` returns up to 3 `${prefix}/${model}`, or `[`${prefix}/<model>`]` when there are none.
  - `export function accountNameProblem(name: string, used: readonly string[], typeName: string): string | undefined` returns the spec message for empty, bad characters, or a name in `used` that matches case-insensitively or by slug. It returns the existing name in quotes.
  - `function renderIdPreview(dataHook: string, ids: string[], firstNote: string | undefined): string` returns the caption, `<div class="ids" data-...>` with `e.g.` and `<code>` chips, and the optional first-account note.
- The panel marks its input with `data-used-names` (JSON of names in use) and `data-type-name`, so `page.ts` can re-check on input without re-rendering. Names in use: agents use the `accountName` of added rows of the type; providers use `label || 'Default'` of accounts of the type.

- [ ] **Step 1: Failing render tests.**
  - `it('prefills Default for the first account and previews the short prefix')`: type not added, `exampleModels: ['sonnet','opus']`. Html contains `value="Default"`, `claude/sonnet`, `claude/opus`, `keeps the short`.
  - `it('previews the prefixed ids of a second account')`: added type with draft `Work`. Contains `claude-work/sonnet`, no `keeps the short`.
  - `it('flags a used name and disables Sign in')`: added primary `Default`, draft `default`. Contains `aria-invalid="true"`, `"Default" is already used by another Claude Agent account.`, and the `addAccount` button has `disabled`.
  - `it('does not flag the name of a failed attempt as used')`: `adding: { step: 'failed', name: 'Work' }`, no row named Work. No `aria-invalid`.
  - The same first/second/duplicate trio for `renderProviders` with `openrouter`.
  - `it('falls back to <model> without examples')`: contains `claude/&lt;model&gt;`.
- [ ] **Step 2: Failing page tests** (`the account controls of the page`): typing `default` into `[data-account-name]` sets `aria-invalid`, shows the error and disables the button without a redraw. Typing `Team A` shows `claude-team-a/sonnet`. A state push afterwards keeps the draft and the error.
- [ ] **Step 3: Run** `npx vitest run test/unit/sidebarRender.test.ts test/unit/providers/providerRender.test.ts`: new tests fail.
- [ ] **Step 4: Implement** the helpers and panels. The draft defaults to `type.added ? '' : 'Default'` for agents, and for providers to `accounts.length === 0 ? 'Default' : ''`. In `page.ts`, replace the `textContent` preview updates with a shared `refreshNameField(input)` that rebuilds the chips, toggles `aria-invalid` and `.fld-error[hidden]`, and sets `disabled` on the panel's submit button. Call it on input and after each draw for open panels. `addAccount`/`addProvider` return early when `accountNameProblem` reports one.
- [ ] **Step 5: Run** the tests: PASS.
- [ ] **Step 6: Commit** `feat(accounts): example id preview, Default prefill and inline name check`.

### Task 3: Agent switch vs account switches (option B)

**Files:**
- Modify: `src/ui/render.ts` (`renderAccountRow`, `renderAgentCard`, `renderProviderAccount`, `renderProviderGroup`), `src/ui/icons.ts` (add `power`: `<path d="M8 2.5v5"/><path d="M4.8 4.5a4.5 4.5 0 1 0 6.4 0"/>`), `media/sidebar.css` (`.scope`, `.alist`, `.alist-head`, `.arow`, `.acct-line`, `.switch.sm`)
- Test: `test/unit/sidebarRender.test.ts`, `test/unit/providers/providerRender.test.ts`

**Interfaces:**
- Card switch: `<label class="scope">{power icon}Agent<input class="switch" ... data-action="setAccountsEnabled"></label>` (providers: `Provider`, `setProviderTypeEnabled`). Accounts: `<div class="alist"><div class="alist-head"><span>Accounts</span><span>N</span></div>` + one `<div class="acct arow">` per account. A row's first line is `<div class="acct-line">` holding `<input class="switch sm" aria-label="Use <name>" data-action="setEnabled|setProviderEnabled">`, `<span class="who"><span class="name">`, a status `<span class="st">`, then refresh and ⋯. Status: `Off` when the account is switched off, else the current sign-in or key text. The old `.foot` row inside an account is removed. Sign in (signal button), confirm-remove and errors stay as lines under it.
- Keep every existing `data-action`/`data-agent`/`data-provider` hook unchanged.

- [ ] **Step 1: Failing tests:** `it('labels the card switch Agent and lists accounts with their own switches')`: html contains `class="scope"`, `>Agent<`, `class="alist"`, `aria-label="Use Default"`, and no `>Enabled<`. `it('shows Off for an account that is switched off')`. `it('keeps both switches when the agent is off with one account')`. Provider equivalents with `>Provider<`.
- [ ] **Step 2: Run** the two test files: the new tests fail. Update any existing assertions that look for `Enabled` text to the new labels.
- [ ] **Step 3: Implement** the render and CSS changes.
- [ ] **Step 4: Run** `npx vitest run test/unit`: PASS.
- [ ] **Step 5: Commit** `feat(cards): tell the agent switch from account switches`.

### Task 4: Models page, one line per model with full ids

**Files:**
- Modify: `src/ui/render.ts` `renderModels`, `src/ui/page.ts` (click handler for `copyModelId`), `media/sidebar.css` (`.models` row layout, `.group-title .pfx`, `.cp`)
- Test: `test/unit/modelsPage.test.ts`

**Interfaces:**
- Row (not editing): `<li><span class="nm">name</span><span class="sub mono" title="<agentId>/<value>"><agentId>/<value></span><button class="cp" data-action="copyModelId" data-id="<agentId>/<value>" aria-label="Copy <agentId>/<value>">{copy icon}</button></li>`. Group head: name, `<span class="pfx mono"><agentId>/</span>`, then the count as a number. Subtitle: `Rename changes the names in model pickers; ids stay fixed.`
- `copyModelId` in `page.ts`: `navigator.clipboard?.writeText(id)`. On success, set the button's `aria-label`/`title` to `Copied` for 1.5 s. Nothing is sent to the transport.

- [ ] **Step 1: Failing tests:** `it('shows the full id of each model')` (contains `claude/opus` with `title="claude/opus"`); `it('shows the account prefix in the group head')` (`claude-work/`); `it('keeps the rename inputs while editing')` (editing still renders inputs plus Save and Cancel, and the id stays visible); page test `it('copies a model id')` with a stubbed `navigator.clipboard.writeText` receiving `claude/opus` and no transport send.
- [ ] **Step 2: Run** `npx vitest run test/unit/modelsPage.test.ts`: the new tests fail.
- [ ] **Step 3: Implement.** CSS: the row is a flex line; `.nm` and `.sub` are `min-width:0`, ellipsis, `white-space:nowrap`; `.cp` is hidden until `li:hover`/`:focus-within` and always visible to keyboard focus. While editing, the row keeps today's stacked layout.
- [ ] **Step 4: Run**: PASS.
- [ ] **Step 5: Commit** `feat(models): one line per model with its full id`.

### Task 5: Compact density and design docs

**Files:**
- Modify: `media/sidebar.css`, `DESIGN.md` (spacing scale use, component sizes: button 28 px, top bar, panel padding, title 17 px), `src/ui/render.ts` (page-head subtitle beside the title: `.page-head .title-row`)
- Test: existing suites; visual check

- [ ] **Step 1: CSS values.** `.topbar` min-height 44 and brand 14 px (narrow: brand padding `8px 12px`, tabs 36 px); `.tabs` height 44; `.attention` min-height 0, padding `6px 32px` (narrow `6px 12px`); `main` padding 20 (narrow 12); `h1` 17/24; `.page-head` gap 8, center aligned, subtitle inline beside the title, 12 px; `.btn` 28 px, `.btn.sm` 24 px, `.btn.icon` 28 px; `.field` 28 px; `.panel` padding `10px 12px`; `.panel-head` margin-bottom 4, min-height 28; `.grid-4/.grid-2/.lower` gap 8, margin-top 12; `.acct` margin/padding 8; `.meter` margin-top 8; `.card-foot` margin-top 8 / padding-top 8; `.provider-section` margin-top 20; `.empty` padding 12; `.add-acct` padding 10; `.group` margin-top 8; `.group-head` min-height 0, padding `6px 8px 6px 12px`; `.models > li` padding `4px 6px 4px 12px`; `.table td` height 36; `.filters/.chart-panel/.retain/.docs-view` margin-top 16; `.drawer .end`, `.foot` margin-top 8.
- [ ] **Step 2: Run** `npm run lint` and `npx vitest run`: PASS.
- [ ] **Step 3: Visual check.** Build the page (`npm run compile`), open the control page at ~380 px and ~1280 px in the browser, and screenshot the Agents, Models, Usage, Docs and Server tabs. Check nothing overlaps, focus rings show, and the Add account panel matches the approved mockups. Run `impeccable detect --json` on the changed files and fix its findings.
- [ ] **Step 4: Update DESIGN.md** to the new sizes and add the account list, scope switch, id chips and inline field error to its components.
- [ ] **Step 5: Commit** `style: compact density across the control page`.
