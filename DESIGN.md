---
name: ACP Hub Control Page
description: A calm neutral console where exactly one colour means "this needs you".
colors:
  ground: "#f6f6f4"
  panel: "#ffffff"
  ink: "#18181b"
  mute: "#71717a"
  line: "#e4e4e7"
  track: "#ececec"
  off: "#d4d4d8"
  chip: "#f4f4f5"
  hover: "#f4f4f5"
  sep: "#a1a1aa"
  signal: "#ff5a1f"
  signal-ink: "#c2410c"
  signal-tint: "#fff4ee"
  running-green: "#16a34a"
  ground-dark: "#0f0f11"
  panel-dark: "#18181b"
  ink-dark: "#f4f4f5"
  mute-dark: "#a1a1aa"
  line-dark: "#27272a"
  signal-dark: "#ff6a33"
  signal-tint-dark: "#241812"
  running-green-dark: "#22c55e"
typography:
  title:
    fontFamily: "Geist, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "17px"
    fontWeight: 600
    lineHeight: "24px"
    letterSpacing: "-0.02em"
  heading:
    fontFamily: "Geist, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: "24px"
    letterSpacing: "-0.01em"
  subheading:
    fontFamily: "Geist, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: "20px"
  body:
    fontFamily: "Geist, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "20px"
  caption:
    fontFamily: "Geist, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "16px"
  mono:
    fontFamily: "Geist Mono, ui-monospace, SFMono-Regular, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: "20px"
rounded:
  xs: "2px"
  sm: "4px"
  md: "6px"
  lg: "8px"
  pill: "14px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  page: "20px"
components:
  button:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "0 10px"
    height: "28px"
  button-hover:
    backgroundColor: "{colors.hover}"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.panel}"
    rounded: "{rounded.md}"
    padding: "0 10px"
    height: "28px"
  button-signal:
    backgroundColor: "transparent"
    textColor: "{colors.signal-ink}"
    rounded: "{rounded.md}"
    padding: "0 10px"
    height: "28px"
  field:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0 10px"
    height: "28px"
  chip:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.mute}"
    rounded: "{rounded.pill}"
    padding: "0 12px"
    height: "28px"
  chip-pressed:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.panel}"
  panel:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "10px 12px"
  attention:
    backgroundColor: "{colors.signal-tint}"
    textColor: "{colors.ink}"
    padding: "6px 20px"
    height: "36px"
  topbar:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    padding: "0 20px"
    height: "44px"
  code-block:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.md}"
    padding: "8px 10px"
---

# Design System: ACP Hub Control Page

## Overview

**Creative North Star: "Single Signal"**

A calm neutral console. Light zinc ground, white panels with 1px hairlines, ink-coloured meters on a pale track, and exactly one chromatic voice: orange. Orange appears only where the user has something to do (the attention line, a "needs sign-in" plan note, an error, a limit meter that needs action). Green appears only as the Running dot. Everything else is ink, grey and white.

Density is compact, so a narrow editor panel needs little scrolling: 13px body, 28px controls, 36px table rows. The one design runs from a 300px editor panel to a wide browser tab, driven by container queries on the page root rather than viewport media queries. Light is the default; dark mirrors it on zinc, following `data-theme` on `<html>` or the system preference when the attribute is absent.

The build departs from the direction contract in one place: the contract says "no shadows", but the dropdown menu carries one soft shadow (see Elevation & Depth).

**Key Characteristics:**
- One signal colour, rationed to "needs action"
- Hairline borders and 8px panels, flat at rest
- Geist for everything, figures included (tabular numerals); Geist Mono only for addresses, URLs, the token, model ids and code
- Tabular numerals globally
- Narrow panel is first-class: tabs scroll, attention line wraps, tables stack to label/value rows

## Colors

A zinc neutral set plus one orange. Values below are light; the `-dark` entries are the dark theme overrides (the rest of the dark set shares names: `line`, `track`, `chip`, `off` and `hover` flip to `#27272a`, `#27272a`, `#27272a`, `#3f3f46` and `#222226`).

### Primary
- **Ink** (#18181b; dark #f4f4f5): body text, primary button fill, switch-on, pressed chip and segment, meter fill, focus ring, tab underline, the output series in the chart.

### Secondary
- **Signal Orange** (#ff5a1f; dark #ff6a33): the dot and meter fill for "needs you".
- **Signal Ink** (#c2410c; dark #ff6a33): orange used as text or outline (signal button, error text, "needs" plan note), darkened to stay legible on white.
- **Signal Tint** (#fff4ee; dark #241812): the attention line background.

### Tertiary
- **Running Green** (#16a34a; dark #22c55e): the Running status dot only.

### Neutral
- **Ground** (#f6f6f4; dark #0f0f11): page background and code-block fill.
- **Panel** (#ffffff; dark #18181b): top bar, panels, fields, menus.
- **Mute** (#71717a; dark #a1a1aa): secondary text, labels, inactive tabs, icons at rest.
- **Line** (#e4e4e7; dark #27272a): every hairline border and row divider; scrollbar thumb.
- **Track** (#ececec): empty meter track. **Off** (#d4d4d8): switch-off. **Chip / Hover** (#f4f4f5): inline code fill and hover wash.
- **Separator Grey** (#a1a1aa; dark #52525b): hover border on controls, neutral status dot.
- **Chart series** (light): input #d4d4d8, cache read #a1a1aa, cache write #e4e4e7, output #18181b. Greys only; no hue encodes tokens.

### Named Rules
**The Single Signal Rule.** Orange means "this needs you" and nothing else. It is never decoration, never a brand wash, never a category colour.
**The One Green Rule.** Green is the Running dot. It does not become a success badge, a positive delta or a chart series.
**The Grey Data Rule.** Chart series and meters are drawn in ink and grey steps, so the signal stays unambiguous.

## Typography

**UI Font:** Geist (variable 100–900, self-hosted woff2, fallback system-ui, Segoe UI)
**Mono Font:** Geist Mono (variable, self-hosted, fallback ui-monospace, Consolas)

**Character:** A single clean grotesque at small sizes with tight negative tracking on headings; mono reserved for things the user copies or compares.

### Hierarchy
- **Title** (600, 17px, 24px line, -0.02em): page title (h1), with its count or note beside it in 12px Mute on the same line.
- **Heading** (600, 15px, 24px, -0.01em): panel and group titles (h2). The brand wordmark is 14px.
- **Subheading** (600, 13px, 20px): h3.
- **Body** (400, 13px, 20px, tabular numerals): everything else; controls inherit it at weight 500 for buttons, tabs-active and chips.
- **Caption** (400, 12px, 16px): meter captions, setting help, table column headers (500).
- **Mono** (400, 12px, 20px): addresses, URLs, the token, model ids, code and pre blocks (`.mono`, `code`, `pre`); inline `code` sits on a chip fill with 4px radius.
- Chart axis labels are 10px.

### Named Rules
**The Mono Is For Copying Rule.** Geist Mono marks values the user reads exactly or copies (addresses, URLs, the token, model ids, code). Figures are not mono: they stay Geist with tabular numerals. It is not a style flourish for labels.
**The Tabular Rule.** `font-variant-numeric: tabular-nums` is set on the body (and `.num`) so every figure aligns in Geist.

## Layout

The page root is a size container; all responsive rules use container queries, not viewport queries. Structure: 44px top bar (brand, tabs, status right), full-width attention line (min 36px), then `main` padded 20px. Grids use 8px gaps and 12px top margins (16px before the lower section): `grid-4` four across, `grid-2` two across, `lower` 2fr/1fr.

Spacing rhythm: 4, 8, 12, 16, 20. Panels pad 10px 12px; table cells 6px 12px; sections are 12px apart and the providers section 20px; docs text is capped at 760px.

Breakpoints (container width): at ≤1100px the four-up grid becomes two-up; at ≤900px the lower section stacks; at ≤640px everything is one column, `main` pads 12px, the top bar becomes two rows (brand and status, then a scrolling 36px tab strip), the attention line wraps, and `.table.stack` rows turn into label/value pairs using each cell's data-label.

## Elevation & Depth

Flat. Depth is conveyed by a 1px hairline (Line) around white panels on a grey ground, and by tonal steps (Ground, Panel, Hover). There are no shadows on panels, cards or buttons.

### Shadow Vocabulary
- **Menu lift** (`box-shadow: 0 4px 16px rgb(0 0 0 / 0.08)`): the dropdown menu only, the one element that floats over content.

### Named Rules
**The Flat-By-Default Rule.** Surfaces are flat at rest. Only the floating menu lifts, and only softly.

## Shapes

Quiet, slightly softened rectangles. Panels and disclosures 8px; buttons, fields, code blocks and segment container 6px; segment buttons, menu items and inline code 4px; chips 14px (full pill at 28px tall); the meter bar is 4px tall with 2px radius; switches are 32×18 pills (26×15 for an account); status dots are 8px circles; legend swatches 10px with 2px radius. Borders are always 1px Line, deepening to Separator Grey on hover.

## Components

### Buttons
- **Shape:** 6px radius, 28px tall (24px small, 28px square icon), 10px horizontal padding, weight 500, 6px icon gap.
- **Default:** white panel fill, Line border; hover fills Hover and darkens border to Separator Grey.
- **Primary:** Ink fill, Panel-coloured text; hover mixes 15% toward Panel.
- **Signal:** transparent, Signal Ink text and Signal Orange border; hover adds a 10% orange wash. Used only for the action the attention line asks for.
- **Disabled:** 45% opacity, no pointer events.

### Chips and Segments
- **Chip:** 28px pill, white, muted text; pressed state inverts to Ink fill with Panel text.
- **Segment control:** 2px-padded 6px container, 26px buttons; the pressed one is Ink-filled.

### Panels
- 8px radius, 1px Line, white fill, 10px 12px padding, no shadow. Panel head is a 28px-min flex row with 6px below. Groups (Models) drop the padding and divide with hairlines.
- **Disclosure:** same chrome; summary row 8px 12px with a 16px chevron that rotates 180° over 0.15s when open.

### Inputs / Fields
- 28px, 6px radius, white fill, Line border, 10px padding; hover deepens the border; focus shows a 2px Ink outline with no offset; placeholder uses Mute; disabled 45%.
- **Invalid field:** `aria-invalid="true"` turns the border and focus ring Signal Ink; the message sits right under the field in 12px Signal Ink after a 14px info icon. An empty field only disables the submit button; it shows no message.
- **Switch:** 32×18 pill, Off track, white 14px knob sliding 0.15s; checked fills Ink. The small account switch (`.switch.sm`) is 26×15.

### Navigation
- White 44px top bar with 1px bottom Line. Tabs are Mute text with a 2px transparent bottom border; hover goes Ink; the current tab is Ink, weight 500, with a 2px Ink underline. Focus outline is inset. Narrow: a second scrolling row.

### Status and Attention
- **Status:** right of the top bar, Mute text with an 8px dot (grey default, green when running, orange when it needs action).
- **Attention line:** full-width Signal Tint strip, 36px min, button pushed right; the quiet variant uses Panel fill and Mute text when nothing needs the user.

### Meter
- Label row (Mute, value in Ink) over a 4px track; fill is Ink, or Signal Orange when the limit needs action. Caption below at 12px.

### Table
- Fixed layout; 12px Mute headers at weight 500; 36px rows divided by hairlines; stacks to label/value rows at narrow width.

### Agent and provider cards
- **Card switch:** top right of the card head, a 14px power icon and the word Agent (Provider on API Key cards) in 12px Mute, then a full-size switch. It turns every account of the type on or off.
- **Accounts list:** one bordered box (1px Line, 6px radius). With two or more accounts a 12px Mute head on Ground reads Accounts and the count. Each account is one line: its small switch first, the name at weight 500, the status in 12px Mute (Off when switched off, Signal Ink when signed out), then refresh and ⋯. Meters and messages follow under that line; rows divide with hairlines.
- **Add account:** the name field, then "Its models appear as", then "e.g." and up to three example ids as mono chips (white fill, 1px Line). The prefix follows the typed name; the model part comes from example names in the registry. The field starts empty. A blank name makes the default account, which the dashboard labels Default and which keeps the short prefix; a 12px caption says so only while the type has no default.
- **Rename and old prefixes:** each account's ⋯ menu has Rename, which opens the same name field under the row, filled with the current name, with the new example ids and, when the prefix changes, the caption "Old ids keep working: `<old>/`", then Save and Cancel. An account's earlier prefixes list under its line as mono chips (`<prefix>/`), each with a small close button that forgets it.

### Models list
- One line per model: the name (weight 500), then the full id `<account id>/<model>` in 12px mono Mute, both cut with an ellipsis (the whole id is in the title), then a 24px copy button that shows on row hover or focus (always on touch). The group head stays one line: the name, the prefix in mono Mute (it gives way first), the count, then Rename and refresh. Rename mode stacks each input over its id.

### Usage chart
- Inline SVG stacked columns in four grey series with a 6% ink hover wash per column; legend uses 10px swatches with the Ink total.

### Icons
- Inline SVG, 16px, 1.5 stroke, round caps and joins, `currentColor`.

## Do's and Don'ts

### Do:
- **Do** use orange only for what needs the user, and use Signal Ink (not Signal Orange) for orange text.
- **Do** keep panels flat: white fill, 1px Line, 8px radius.
- **Do** set addresses, URLs, the token, model ids and code in Geist Mono, and all other text, figures included, in Geist with tabular numerals.
- **Do** give every interactive control a 2px Ink focus ring (inset in tabs and disclosure summaries).
- **Do** build responsive behaviour from container queries on the page root.
- **Do** mask keys and show a mono code block for copyable values.

### Don't:
- **Don't** colour badges, tags or chart series by category; the chart is greys only.
- **Don't** reuse green for anything but the Running dot.
- **Don't** add shadows to panels, buttons or cards; the floating menu is the only exception.
- **Don't** use raster assets or glyph/emoji icons; icons are inline stroke SVG.
