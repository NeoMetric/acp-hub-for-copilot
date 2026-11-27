---
version: 1
slug: "src-ui-page-ts"
primary_target: "src/ui/page.ts"
related_targets: ["media/sidebar.css","src/ui/render.ts"]
---

# Surface: ACP Hub control page (dashboard)

Scope: the whole control page served at `/` and shown unchanged in the VS Code webview panel. Mode: Operate.
Audience and job: developers running ACP Hub locally; check the server is up and agents are ready, watch plan limits and token usage, install agents / sign in / add keys, change agent and server settings, rename models and manage providers.
Constraints: one design from a 300 px panel to a wide browser tab; plain HTML strings + one stylesheet, no framework; follows the editor's light or dark theme; keys always masked.
Owner preference: clean, close to the category standard (OpenAI Platform, Anthropic Console, Vercel); no decorative world material.

## Direction contract

THESIS: A calm neutral console where exactly one colour means "this needs you". Refuses the default of a blue-accent console with coloured badges everywhere.
OWN-WORLD: Neutral grey ground, white panels with 1 px hairlines and 8 px radius, no shadows; ink meters on a pale track; Geist for UI, Geist Mono only for addresses and figures; orange #ff5a1f is the single signal, used only for what needs action; green only for the Running dot. Dark theme mirrors it on zinc.
STORY: The visitor sees at once that the server runs, reads one attention line that names the only thing needing them, acts on it in place, then scans limits and usage.
FIRST VIEWPORT: White top bar (brand, five tabs, server status with Copy base URL at right); full-width attention line under it; page title with ready count; agent panels four across with two meters each; providers (2/3) and a usage panel (1/3) below. Narrow: tabs scroll, attention line wraps, panels stack one column.
FORM: grounded, safer register, position 1 of the safer list (Single Signal); seed:f0f8adfc1f8d8717.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
