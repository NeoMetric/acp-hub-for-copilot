# Dashboard Redesign ("Single Signal") Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle the ACP Hub control page to the approved "Single Signal" design, in the browser and the VS Code panel, with no change in behaviour.

**Architecture:** A new client-neutral stylesheet (`media/sidebar.css`) with light and dark tokens and self-hosted Geist fonts. The markup inside the existing render functions in `src/ui` is reworked to the prototype's structure, keeping every `data-*` hook. A new pure module derives the attention line and the ready count from `ControlState`. The VS Code host only sets `data-theme` and allows the fonts.

**Tech Stack:** TypeScript, plain HTML strings, CSS (container queries), vitest, esbuild.

**Spec:** `docs/superpowers/specs/2026-11-27-dashboard-redesign-design.md`. The visual reference is `docs/design/dashboard/index.html`. Open it and lift tokens, component CSS and SVG icons from it.

## Global Constraints

- Client-neutral: `media/sidebar.css` and `src/ui` gain no VS Code names. The stylesheet uses no `--vscode-*` variables and no `.vscode-*` selectors. The theme is chosen by `data-theme="light" | "dark"` on `<html>`, or by `prefers-color-scheme` when the attribute is absent.
- No change to `ControlState`, `ControlAction`, `ToWebview`, `FromWebview` or the transports. Draw only what the state carries. Prototype content with no source in the state is dropped entirely.
- Every existing `data-action`, `data-agent`, `data-provider*`, `data-models`, `data-server-port` and `data-*` hook keeps its name and meaning.
- Tokens, light / dark: ground `#f6f6f4` / `#0f0f11`; panel `#ffffff` / `#18181b`; hairline `#e4e4e7` / `#27272a`; ink `#18181b` / `#f4f4f5`; secondary `#71717a` / `#a1a1aa`; track `#ececec` / `#27272a`; signal `#ff5a1f` / `#ff6a33`; signal text `#c2410c` / `#ff6a33`; signal tint `#fff4ee` / the prototype's dark tint; ready `#16a34a` / `#22c55e`.
- Type: Geist for UI, Geist Mono only for addresses, URLs, the token, model ids and code; `font-variant-numeric: tabular-nums` on all figures. Sizes 13/20 body, 15 panel titles, 22 page titles.
- Panels have a 1 px hairline, 8 px radius and no shadow. Orange (signal) is used only for an item that needs the user. Icons are inline SVG, 16 px, 1.5 px stroke, `currentColor`, never Unicode glyphs.
- Narrow layout by container query on the page root (`.app`, `container-type: inline-size`), breakpoint 640 px. No horizontal scrolling at 300 px.
- Tests: a test that pins an old class name or markup shape may be updated to the new markup, keeping what it checks. New behaviour gets new tests in new files. `npm run typecheck`, `npm run lint` and `npm test` stay green after every task.
- Keys are never rendered; masked values only, as today.
- Commits: one or more per task, message prefix `feat(ui):`, `feat(server):` or `feat(vscode):`, ending with the trailer `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

- A long agent name, account name or error in a 300 px panel: it wraps and does not overflow sideways (Task 2 CSS: `overflow-wrap: anywhere` on names and errors; Task 5 test asserts the class is present on the error element).
- An agent whose `signedIn` is `'unknown'`, or one that is disabled or not installed: it must not raise the sign-in attention item (Task 3 tests).
- HTML in a display name or error (`<b>`, `"`): it is escaped in the attention line and the cards (Task 4 test).
- A theme switch while the VS Code panel is open: the panel redraws with the new `data-theme` (Task 1 test).
- A font request that tries to leave the fonts folder (`/fonts/..%2Fserver.token`, `/fonts/x.txt`): it gets 404 and nothing is read outside `media/fonts` (Task 1 test).

---

### Task 1: Fonts, theme attribute and neutral page shell

**Files:**
- Create: `media/fonts/Geist-Variable.woff2`, `media/fonts/GeistMono-Variable.woff2`, `media/fonts/OFL.txt`
- Modify: `src/hosts/http/server.ts` (remove `PAGE_THEME` and its `<style>`; add the font route and its method entry)
- Modify: `src/sidebar/host.ts`, `src/extension.ts` (theme deps and wiring)
- Modify: `.vscodeignore` (add `.impeccable/**` and `PRODUCT.md`)
- Test: `test/unit/dashboardAssets.test.ts`, `test/unit/sidebarTheme.test.ts`

**Interfaces:**
- Produces: `SidebarPageDeps` gains optional `theme?: () => 'light' | 'dark'` and `onThemeChange?: (listener: () => void) => { dispose(): void }`. Route `GET /fonts/<file>.woff2` → `font/woff2`.

- [ ] **Step 1: Get the fonts.** Run `npm pack geist` in a temp folder outside the repo, extract it, and copy the variable `woff2` files for Geist Sans and Geist Mono as `media/fonts/Geist-Variable.woff2` and `media/fonts/GeistMono-Variable.woff2`. Also copy the package's OFL licence text as `media/fonts/OFL.txt`. Do not add `geist` to `package.json`. Delete the temp folder.
- [ ] **Step 2: Write failing tests** in `test/unit/dashboardAssets.test.ts`. Start the server the same way `test/unit/controlTransport.test.ts` does for `/sidebar.css`:
  - `GET /fonts/Geist-Variable.woff2` returns 200 with `content-type` `font/woff2`, and the body length equals the file size.
  - `GET /fonts/..%2Fsidebar.css`, `GET /fonts/x.txt` and `GET /fonts/` each return 404.
  - `GET /` returns HTML that contains no `--vscode-` and no `<style>`.
- [ ] **Step 3: Write failing tests** in `test/unit/sidebarTheme.test.ts`, building `SidebarHost` the way `test/unit/sidebarHost.test.ts` does:
  - With `theme: () => 'dark'`, the webview HTML contains `<html lang="en" data-theme="dark">`.
  - Without `theme`, it contains `<html lang="en">` and no `data-theme`.
  - The CSP contains `font-src ` followed by the webview's `cspSource`.
  - When the `onThemeChange` listener fires after `theme` starts returning `'light'`, `webview.html` is rebuilt with `data-theme="light"`. After the view is disposed, firing it changes nothing and the subscription is disposed.
- [ ] **Step 4: Run** `npx vitest run test/unit/dashboardAssets.test.ts test/unit/sidebarTheme.test.ts`. Expected: FAIL.
- [ ] **Step 5: Implement.**
  - In the server, the fonts folder is `path.join(path.dirname(page.style), 'fonts')`. Serve only names matching `/^[A-Za-z0-9-]+\.woff2$/` after decoding, with the same `page &&` condition as `/sidebar.css`. The allowed-methods table answers `['GET']` for paths under `/fonts/` when the page is available.
  - In `SidebarHost`, the theme attribute goes on `<html>`, and the CSP adds `font-src ${webview.cspSource}`. On a theme change, set `view.webview.html` again; dispose the subscription in `onDidDispose`.
  - In `extension.ts`, map `vscode.window.activeColorTheme.kind`: `Light` and `HighContrastLight` give `'light'`, everything else gives `'dark'`. Use `vscode.window.onDidChangeActiveColorTheme` for changes.
  - If `test/unit/vscode-mock.ts` lacks these members, add them there (the mock is support code, not a test).
- [ ] **Step 6: Run** the two new test files, then `npm run typecheck`, `npm run lint` and `npm test`. Expected: PASS. `test/unit/packaging.test.ts` still passes, since `media/**` ships.
- [ ] **Step 7: Commit** with the message `feat(server): self-hosted fonts and a neutral theme attribute`.

### Task 2: The new stylesheet

**Files:**
- Modify (rewrite): `media/sidebar.css`
- Test: `test/unit/stylesheet.test.ts`

**Interfaces:**
- Produces: the class vocabulary that Tasks 4–6 use. Use these names, lifting each one's CSS from the prototype:
  - Layout: `.app` (root, container), `.topbar`, `.brand`, `.tabs` (`a`/`button` with `[aria-current="page"]`), `.status` (`.dot`, `.dot.ok`, `.dot.signal`), `.attention` (`.attention.quiet` for "All agents ready").
  - Content: `.page-head` (`h1`, `.subtitle`), `.panel`, `.panel-head`, `.grid-4`, `.grid-2`, `.lower` (2fr/1fr), `.kv`.
  - Data: `.meter` (`.meter-label`, `.bar > i`, `.bar.signal > i`, `.caption`).
  - Controls: `.btn`, `.btn.primary`, `.btn.signal`, `.btn.sm`, `.btn.icon`, `.switch` (a checkbox styled as a switch), `.field` (inputs and selects), `.seg` (segmented control), `.chip` (`[aria-pressed="true"]`), `.menu`, `details.disclosure`.
  - Text and misc: `.table` (with `.table.stack` stacking to label/value rows under 640 px via `td[data-label]::before`), `.code` / `pre`, `.mono`, `.num`, `.muted`, `.error` (signal text, `overflow-wrap: anywhere`), `.name` (`overflow-wrap: anywhere`), `.i` (svg icon).

- [ ] **Step 1: Write failing tests** in `test/unit/stylesheet.test.ts`, reading `media/sidebar.css` as text:
  - It does not match `/--vscode-|\.vscode-/`.
  - It contains `@font-face` blocks whose `src` uses `url("fonts/Geist-Variable.woff2")` and `url("fonts/GeistMono-Variable.woff2")`.
  - It contains `[data-theme="dark"]`, `@media (prefers-color-scheme: dark)` and `container-type: inline-size`.
  - It contains each token hex from the Global Constraints.
- [ ] **Step 2: Run** `npx vitest run test/unit/stylesheet.test.ts`. Expected: FAIL.
- [ ] **Step 3: Rewrite** `media/sidebar.css`.
  - Tokens are custom properties on `:root`. The dark set applies under `[data-theme="dark"]` and under `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { … } }`.
  - Theme the browser surfaces: `::selection`, `:focus-visible` (2 px ink outline, 2 px offset), `accent-color`, `scrollbar-color` and thin scrollbars, `text-underline-offset: 3px`.
  - Hover, focus-visible and disabled states for every control.
  - Narrow rules go under `@container (max-width: 640px)`.
  - Keep the chart's existing series class names (`series-input`, `series-cache-read`, `series-cache-write`, `series-output`), recoloured to neutral greys with ink for output.
- [ ] **Step 4: Run** `npx vitest run test/unit/stylesheet.test.ts` and `npm test`. Expected: PASS. `test/unit/controlTransport.test.ts` still serves the stylesheet.
- [ ] **Step 5: Commit** with the message `feat(ui): Single Signal stylesheet`.

### Task 3: Attention item and ready count

**Files:**
- Create: `src/ui/attention.ts`
- Test: `test/unit/attention.test.ts`

**Interfaces:**
- Produces:
  - `export interface AttentionItem { kind: 'signIn' | 'keyRejected' | 'error'; targetId: string; name: string; text: string }`
  - `export function attentionOf(agents: readonly AgentCardState[], providers?: readonly ProviderCardState[]): AttentionItem | undefined`
  - `export interface ReadyCount { ready: number; total: number; needsSignIn: number }`
  - `export function readyCountOf(agents: readonly AgentCardState[]): ReadyCount`
  - The `name` of an agent entry is `displayName`, plus ` · ${accountName}` on an account entry. A provider's `name` is its `displayName`.

- [ ] **Step 1: Write failing tests** in `test/unit/attention.test.ts`, with minimal `AgentCardState` and `ProviderCardState` fixtures:
  - An installed, enabled, visible agent with `signedIn: 'no'` gives `{ kind: 'signIn', targetId: id, text: '<name> needs you: sign in' }`.
  - The same agent disabled, not installed, or with `signedIn: 'unknown'` gives `undefined`.
  - An enabled provider with `keyStatus: 'rejected'` gives `{ kind: 'keyRejected', text: '<name>: the key was rejected' }`.
  - An agent with `error: 'Install failed'` gives `{ kind: 'error', text: '<name>: Install failed' }`.
  - Priority: sign-in beats a rejected key, and a rejected key beats an error. Within one kind, the first in list order wins: agents in their order, then providers.
  - Nothing to report gives `undefined`.
  - `readyCountOf`:
    - Counts only installed, enabled, visible entries in `total`.
    - `ready` counts those that are not `signedIn: 'no'` and have no `error`.
    - `needsSignIn` counts those with `signedIn: 'no'`.
    - With 3 such agents, one signed out, it gives `{ ready: 2, total: 3, needsSignIn: 1 }`.
- [ ] **Step 2: Run** `npx vitest run test/unit/attention.test.ts`. Expected: FAIL (the module is missing).
- [ ] **Step 3: Implement** `src/ui/attention.ts`. It has no DOM and no HTML.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** with the message `feat(ui): derive the attention item and the ready count`.

### Task 4: Shell: top bar, tabs, status and attention line

**Files:**
- Modify: `src/ui/render.ts` (`renderNav`, `renderServerHeader`, `renderServerDown`; add `renderTopBar`, `renderAttention`)
- Modify: `src/ui/page.ts` (`draw()` composition; the page-local `showCard` action)
- Modify (selectors only): `test/unit/serverPage.test.ts`
- Test: `test/unit/dashboardShell.test.ts`

**Interfaces:**
- Consumes: `attentionOf`, `AttentionItem` (Task 3); the Task 2 classes.
- Produces:
  - `export function renderTopBar(view: PageView, available: PageViews, server: ServerView | undefined, down: boolean): string`
  - `export function renderAttention(item: AttentionItem | undefined): string`
  - The page-local action `data-action="showCard" data-target="<id>"`.

- [ ] **Step 1: Write failing tests** in `test/unit/dashboardShell.test.ts`, mounting the page with a fake root as `test/unit/serverPage.test.ts` does:
  - With an agent needing sign-in, `.attention` contains the escaped text and a `.btn.signal` with `data-action="signIn" data-agent="<id>"`. It is present on the agents view and after switching to models.
  - With a rejected provider key, the attention button has `data-action="showCard" data-target="<providerId>"`. Clicking it switches the view to agents.
  - With nothing to report, `.attention.quiet` reads `All agents ready` and has no button.
  - A display name `<b>x</b>` appears escaped (`&lt;b&gt;x&lt;/b&gt;`) in the attention line.
  - With `linkError` set: no `.tabs`, the status reads `Not running` with `.dot.signal`, the body is the server-down panel with `data-action="startServer"`, and there is no `.attention`.
  - With a server present, the top bar shows a `.dot.ok`, `Running` and `127.0.0.1:<port>` in `.mono`.
- [ ] **Step 2: Run** `npx vitest run test/unit/dashboardShell.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `draw()` renders `<div class="app">` + `renderTopBar` + (`renderAttention` unless down) + `<main>` + body.
  - Tabs keep the existing view-switch hooks used by the current nav, so their tests' behaviour stays.
  - `showCard`: set the view to agents, draw, then `scrollIntoView` and `focus()` on `[data-agent="<id>"]` or `[data-provider-card="<id>"]` (give cards `tabindex="-1"`). Guard the DOM calls with optional chaining, as the fake root lacks them.
- [ ] **Step 4: Update** `test/unit/serverPage.test.ts` assertions that name old classes (`server-link`, `server-status`, `page-nav`, `status-dot alive|down`) to the new markup. What each test checks stays the same.
- [ ] **Step 5: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** with the message `feat(ui): top bar and attention line`.

### Task 5: Agents view: agent cards, accounts, providers, global settings

**Files:**
- Modify: `src/ui/render.ts` (`renderCard`, `renderAccountCard`, `renderAccountSettingsPanel`, `renderSettingsPanel`, `renderSetting`, `renderInfo`, `renderWindow`, `renderUsage`, `renderCacheMisses`, `renderInstall`, `renderAccount`, `renderKeyEntry`, `renderStatus`, `renderGear`, `renderProviderAdd`, `renderProviderHeaders`, `renderProvider`, `renderProviders`, `renderGlobalSettings`, `renderCards`)
- Create: `src/ui/icons.ts` with `export function icon(name: IconName): string` and `export type IconName = 'more' | 'copy' | 'refresh' | 'settings' | 'external' | 'plus' | 'close' | 'check' | 'chevron'`, taking the SVG paths from the prototype.
- Modify (selectors only): `test/unit/sidebarRender.test.ts`, `test/unit/providers/providerRender.test.ts`, `test/unit/providers/keyHelpLink.test.ts`, `test/unit/providers/controlPageProviders.test.ts` (only where they pin old markup)
- Test: `test/unit/agentsView.test.ts`

**Interfaces:**
- Consumes: `readyCountOf` (Task 3), `icon` (this task), and the Task 2 classes.
- Produces: `renderCards(...)` keeps its signature and starts with a `.page-head` (h1 `Agents`, subtitle `N ready` + ` · M needs sign-in` when M > 0).

- [ ] **Step 1: Write failing tests** in `test/unit/agentsView.test.ts`:
  - For 3 agents with one signed out, the subtitle reads `2 ready · 1 needs sign-in`.
  - A usage window at 42% renders a `.meter` with `42%` and its reset caption. A window above 80% renders `.bar.signal`.
  - The enabled toggle is `input.switch[type="checkbox"][data-action="setEnabled"]`.
  - The settings and more buttons contain `<svg`, and the HTML contains none of `⚙`, `⋯`, `…` used as icons.
  - An agent error renders in `.error` with `overflow-wrap` coming from the stylesheet. Assert the class only; the text is escaped.
  - A provider card shows the masked key text exactly as the current render does, never a key value.
- [ ] **Step 2: Run** `npx vitest run test/unit/agentsView.test.ts`. Expected: FAIL.
- [ ] **Step 3: Rework the markup** of the listed functions to the prototype's Agents view:
  - Panels in `.grid-4` cards, with providers and the existing provider forms in `.lower`.
  - Settings open in place inside the card.
  - Sign-in URL, code entry, key entry, install progress and accounts keep every `data-*` hook and branch.
  - The signal style only on the Sign in button of an agent with `signedIn === 'no'`, and on `.bar.signal`.
- [ ] **Step 4: Update** the listed existing tests where they pin old class names or markup. What they check stays the same.
- [ ] **Step 5: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** with the message `feat(ui): Single Signal agents view`.

### Task 6: Models, Usage, Server and Docs views

**Files:**
- Modify: `src/ui/render.ts` (`renderModels`, `nameInput`, `nameText`, `renderUsageView`, `renderServerSettings`), `src/ui/chart.ts` (`renderAreaChart`, `renderChartLegend` markup and classes only, not the maths), `src/ui/docs.ts`
- Modify (selectors only): `test/unit/modelsPage.test.ts`, `test/unit/usageChart.test.ts`, `test/unit/serverPage.test.ts` (Server view assertions)
- Test: `test/unit/otherViews.test.ts`

**Interfaces:**
- Consumes: the Task 2 classes and `icon` (Task 5).

- [ ] **Step 1: Write failing tests** in `test/unit/otherViews.test.ts`:
  - Models: every group renders a `table.table.stack` with the same `<colgroup>` widths. Each `td` carries `data-label`. Model ids are in `.mono`. The group header has Rename (`data-action` as today) and Refresh models with `<svg`.
  - Usage: the range buttons are a `.seg` with `aria-pressed` on the selected range. Agent and workspace filters are `.chip` buttons. The chart keeps its series classes.
  - Server: the base URL is in `.mono`, and the port field keeps `data-server-port`.
  - Docs: each section is a `details.disclosure`, and code is in `pre`.
- [ ] **Step 2: Run** `npx vitest run test/unit/otherViews.test.ts`. Expected: FAIL.
- [ ] **Step 3: Rework the markup** of the listed functions to the prototype's Models, Usage, Server and Docs views, keeping every `data-*` hook, the range values (`today`, `7`, `30`, `all`) and the existing copy.
- [ ] **Step 4: Update** the listed existing tests' selectors only.
- [ ] **Step 5: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** with the message `feat(ui): Single Signal models, usage, server and docs views`.

### Task 7: Build check and docs

**Files:**
- Modify: `README.md` (one line under "What it is": the control page follows the editor's or the system's light/dark theme), `CHANGELOG.md` (an Unreleased entry: the redesigned control page).

- [ ] **Step 1: Run** `npm run compile`. Expected: `dist/server.js`, `dist/sidebar.js` and `dist/extension.js` build. Then run `Select-String -Path dist\server.js -Pattern 'vscode' -SimpleMatch | Measure-Object`. The count must be no higher than on `main`; compare by building `main` in a temporary worktree and removing it afterwards.
- [ ] **Step 2: Render check.** Run `npm run server` with `ACP_HUB_PORT=8899` in the background, open `/` with the printed token in headless Edge at 1440×1000 and at 420×1600, in light and dark (`--blink-settings=preferredColorScheme=0|1`), and save the screenshots under `.impeccable/review/`. Stop the server. Report anything that overflows or looks unstyled.
- [ ] **Step 3: Update** `README.md` and `CHANGELOG.md` as listed.
- [ ] **Step 4: Run** `npm run typecheck`, `npm run lint` and `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** with the message `docs: redesigned control page`.
