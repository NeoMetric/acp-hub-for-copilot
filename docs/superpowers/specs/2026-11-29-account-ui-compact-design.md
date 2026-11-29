# Account UI: model id previews, clear switches, compact density

Size: small change. Mockups approved in conversation: switches option B, orange errors, compact density everywhere, Models page layout B.

## Intent

Adding an account should show the model ids it will create, start the first account with a sensible name, and refuse a name already in use before the user signs in. A card's two "Enabled" switches look identical although one covers the whole agent and one a single account. The page is too airy for a narrow VS Code panel, so the user scrolls more than needed. The Models page should show the full id a client sends, not just the model part.

## Goals

- **Add account** (agents and API Key providers):
  - Under the name field: "Its models appear as, e.g." followed by two or three example ids such as `claude-work/sonnet` `claude-work/opus`. The prefix follows the typed name live (the existing `accountIdPreview` / `providerIdPreview` rule); the model part comes from hard-coded example model names for that agent or provider type. A type without examples falls back to `<prefix>/<model>`.
  - The first account's name field is prefilled with `Default`. A note says the first account keeps the short prefix.
  - A name already used by an account of the same type (case-insensitive, or one that slugs to the same id), an empty name, or invalid characters mark the field invalid (`aria-invalid`, Signal Ink border), show an inline message under it in Signal Ink, and disable the submit button. Messages mirror `validateAccountName`.
- **Switches (option B)**, on agent and provider cards:
  - The card switch reads "Agent" (providers: "Provider") with a power icon, top right.
  - Accounts sit in a bordered "Accounts" list. Each row is one line: a small switch first, then name and status ("Signed in", "Off", "Signed out", key status for providers), then refresh and ⋯. Meters follow under the line. The "Enabled" text goes.
- **Models page (layout B):** one line per model, the name on the left and the full id `<agentId>/<value>` in mono on the right. The id is cut off with "…" when too long, with the full id in a tooltip, and a copy button appears on hover or focus. The group head shows the prefix (`claude/`) and the count beside the name, on one line. The help text shortens to one line. Rename mode keeps today's inputs.
- **Compact density on every tab:** smaller top bar and tabs, 12 px page padding, a 17 px page title with its count beside it, 10–12 px panel padding, 28 px buttons, tighter gaps. Body text (13 px), the 2 px focus ring and the colours stay.

## Non-goals

- No change to how ids are made, to server validation, or to the HTTP wire contract. The page's check mirrors the server's; the server stays the authority.
- No new colour. Errors stay Signal Ink (user's choice).
- The Add account preview does not read the agent's live model list.

## Approaches considered

1. **Page change plus registry examples (chosen).** Example model names live with the rest of the agent and provider metadata (`registry/agents.json`, `registry/providers.json`) and reach the page as a field on the type entry. The page builds previews, checks names and draws full ids from data it already has.
2. Use the agent's live model list for the preview. Exact, but empty before the first sign-in, and the user asked for fixed examples.
3. Hard-code examples in the page script. Simplest, but puts agent knowledge in UI code and needs a page edit for every new agent.

## Decisions made by the builder

- Example names per type are short model values the agent really uses (Claude: `sonnet`, `opus`; Codex and others from their current lists), at most three.
- The duplicate check uses the existing slug rule so `My Work` and `my-work` collide.
- Copy on the Models page reuses the page's existing copy mechanism.
- Density is applied by changing the shared values in `media/sidebar.css`. DESIGN.md's spacing and component notes are updated to match.

## Touches

`registry/agents.json`, `registry/providers.json`, the code that loads them into adapters and provider types, `src/ui/messages.ts` (an optional `exampleModels` on the agent card and provider type views), `src/ui/controlPage.ts`, `src/ui/render.ts`, `src/ui/page.ts`, `media/sidebar.css`, `DESIGN.md`, and the existing render/page tests.
