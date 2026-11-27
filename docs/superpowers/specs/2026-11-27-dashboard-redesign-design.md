# Dashboard redesign: "Single Signal"

## Intent

The control page is the one screen ACP Hub users look at: in a browser tab at `/`, and unchanged inside VS Code's panel. Today it borrows VS Code's colours, so in a browser it falls back to bare defaults, and it reads as a stack of grey boxes. The owner chose a calm neutral console, close to the OpenAI Platform, Anthropic Console and Vercel dashboards, where exactly one colour, orange, means "this needs you". A single attention line under the top bar names the one thing that needs action.

The approved design is the prototype `docs/design/dashboard/index.html` (all five views, light and dark, wide and narrow). The direction contract is in `.impeccable/surfaces/src-ui-page-ts.md`. Product facts are in `PRODUCT.md`.

## Goals

- The page looks like the prototype: tokens, type, spacing, components, the attention line, light and dark, at every width from a 300 px panel to a wide window.
- Inside VS Code the page follows the editor's light or dark theme; in a browser it follows the OS setting.
- Geist and Geist Mono are self-hosted and load in both hosts.
- Every existing behaviour stays: every `data-action`, every message on the wire, every view, every state the page can draw today.

## Non-goals

- No new data. The page draws only what `ControlState` already carries. Prototype content with no source in the state (uptime, PID, token reveal, plan names, budgets, effort levels, context sizes, per-day tooltips the chart does not have today, an "installable agents" list beyond what the cards show) is not added. Where the prototype shows such content, the build leaves the slot out.
- No new features, no new messages, no change to `ControlAction`, `ControlState` or the transports.
- No framework, no build-tool change beyond copying font files.

## Anti-goals

- Orange used for anything other than an item that needs the user.
- Any VS Code name in the shared page code or stylesheet (see Constraints).
- A narrow panel that scrolls sideways.

## Constraints

- **Client-neutral page.** `src/ui` and `media/sidebar.css` are served by the server and must name no client. The stylesheet stops using `--vscode-*` variables and VS Code body classes. Theme choice is a neutral attribute: `data-theme="light" | "dark"` on `<html>`. Without it the page follows `prefers-color-scheme`.
- **The VS Code host owns the editor mapping.** `src/sidebar/host.ts` (client code) sets `data-theme` from `vscode.window.activeColorTheme.kind` (Light and HighContrastLight → `light`, Dark and HighContrast → `dark`) when it builds the HTML, and updates it when the theme changes, by posting a message the page applies, or by rebuilding the HTML. It also adds `font-src ${webview.cspSource}` to the webview's Content-Security-Policy.
- **The server** drops `PAGE_THEME` from `src/hosts/http/server.ts` (it only stood in for VS Code variables the new stylesheet no longer reads) and serves the font files under `/fonts/<name>.woff2` with `Content-Type: font/woff2`, found next to `sidebar.css` in the same way. Nothing else in the server changes.
- **Fonts.** Geist and Geist Mono variable `woff2` files (SIL Open Font License 1.1) go in `media/fonts/` with the licence text. `@font-face` in `media/sidebar.css` uses relative URLs (`fonts/…`), which resolve under both `/sidebar.css` and the webview URI. The `.vsix` must include them; check `.vscodeignore`.
- Tests: update only the tests that pin old class names or markup. Every behaviour test keeps passing unchanged. Typecheck, lint and the full suite stay green.

## Approaches

1. **Restyle in place (chosen by the owner).** Write a new stylesheet from the prototype's tokens and components; rework the markup inside the existing render functions (`render.ts`, `docs.ts`, `chart.ts`, the shell in `page.ts`) to the prototype's structure, keeping every function, `data-*` hook and behaviour. Smallest diff that reaches the look; tests that pin class names get updated.
2. Rewrite the UI layer from the prototype. Bigger diff, more test churn, more risk of losing a state the old render handled. Not chosen.

## Design, as decided

Tokens (light / dark), from the prototype:

| Role | Light | Dark |
| --- | --- | --- |
| Ground | `#f6f6f4` | `#0f0f11` |
| Panel | `#ffffff` | `#18181b` |
| Hairline | `#e4e4e7` | `#27272a` |
| Ink | `#18181b` | `#f4f4f5` |
| Secondary text | `#71717a` | `#a1a1aa` |
| Meter track / fill | `#ececec` / ink | `#27272a` / ink |
| Signal (dots, outlines, fills) | `#ff5a1f` | `#ff6a33` |
| Signal text | `#c2410c` | `#ff6a33` |
| Signal tint (attention line) | `#fff4ee` | subtle orange tint on `#0f0f11` |
| Ready | `#16a34a` | `#22c55e` |

- Type: Geist 13/20 body, 15 panel titles, 22 page titles, weights 400/500/600; Geist Mono only for addresses, URLs, the token, model ids and code. All figures use `tabular-nums`.
- Panels: 1 px hairline, 8 px radius, no shadows. Buttons: secondary (panel colour, hairline) by default; primary (ink fill) sparingly; signal (orange outline and text) only for the action that resolves the attention item. Switches for on/off settings. Icons are inline SVG, 16 px, 1.5 px stroke, `currentColor`.
- Browser surfaces themed: selection, focus ring (2 px ink outline, 2 px offset), `accent-color`, thin scrollbars, link underline offset.
- **Shell.** Top bar: "ACP Hub", the five tabs (Agents, Models, Usage, Server, Docs, shown when present as today), server status at the right (dot, Running or Not running, the address from `ServerView`). Below 640 px the bar takes two rows (brand and status, then tabs that scroll sideways). The page uses container queries on its root, so the narrow layout depends on the page's width, not the window's.
- **Attention line.** Under the top bar, derived only from the state, showing the first match: (1) `linkError` set: the server is not running, with the existing Start server action; (2) an enabled, installed agent with `signedIn === 'no'`: "<name> needs you: sign in", with its Sign in action; (3) a provider with `keyStatus === 'rejected'`: "<name>: the key was rejected", with Replace key; (4) an agent or provider with `error`: its name and error. With no match it shows "All agents ready" in secondary text with no action. The action reuses the existing `data-action` of the card it points to.
- **Agents view.** Page title and ready count; agent cards in a responsive grid (four across when wide, one column when narrow), each with name, enabled switch, sign-in state, usage windows as thin meters with percent and reset caption, the existing actions as buttons, and Settings opening in place inside the card. Account cards, sign-in URL and code entry, API key entry, install progress and errors keep their current behaviour in the new look. Providers and the add-provider row follow, then "Settings for all agents" as a disclosure.
- **Models, Usage, Server, Docs.** The same panels and controls as today in the new look, laid out as in the prototype: Models as one table per group with equal column widths, stacking to label/value rows when narrow; Usage with the range control, filter chips, the stacked chart in neutral greys with ink for output, and retention; Server with status, address, port and restart; Docs as disclosures with code blocks.

## Calls made in review (the builder's questions, settled)

- **Server down.** When `linkError` is set the page keeps today's behaviour: the body is the server-down panel with Start server (and the "starting" state). The top bar shows the brand and a "Not running" status in signal colour, with no tabs. The panel is the attention item, so no separate attention line is drawn.
- **Attention line on every tab.** The line shows on every view. Sign in sends the existing `signIn` action directly. A rejected key or an error offers "Show": it switches to Agents and scrolls to and focuses that card, where the existing controls (Replace key, the error text) are. No new messages.
- **"Ready".** An agent card counts as ready when it is installed, enabled, not `signedIn === 'no'`, and has no `error`. The title's count is "N ready" over installed and enabled agents, plus "· M needs sign-in" when any do. The attention line and the count use this same rule. Providers are not counted.
- **The prototype is normative for visual detail** the spec does not list: hover, focus and disabled states, the dark signal tint, dot styles, spacing. When it conflicts with this spec (new data, behaviour), the spec wins. Prototype content with no source in the state is dropped entirely, with no empty slot.
- **Tests.** Keep `data-action` and the other `data-*` hooks stable. A test that selects or asserts by an old class name or markup shape may be updated to the new markup. What it checks (the behaviour) stays the same. New behaviour, such as the attention line, the ready count and the theme attribute, gets new tests in new files.

## Left to the builder

- Class names, CSS structure and how the render functions are reorganised internally.
- How the VS Code host passes a theme change to an open panel.
- How the font files are fetched (from the `geist` npm package or the upstream release), as long as the licence travels with them.
- The exact wording of secondary captions, kept plain and in the product's own words.
