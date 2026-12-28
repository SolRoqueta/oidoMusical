---
name: Oído Musical
description: Tarareá, adiviná y jugá con amigos. A soft, playful lavender world, by day and by night.
colors:
  lavender: "#b48ee0"
  lavender-deep: "#9b6dd7"
  lavender-glow: "#c9a8f0"
  plum-ink: "#70549a"
  gradient-lilac: "#c4a0e8"
  gradient-rose: "#e8a0c4"
  stop-coral: "#f0a0a0"
  stop-blush: "#e8b0c0"
  night-ink: "#2d2640"
  heading-plum: "#5b4a72"
  muted-plum: "#6e5a8a"
  dawn-mist: "#faf0ff"
  card-white: "#ffffff"
  lilac-wash: "#f5f0ff"
  lilac-border: "#e8ddf2"
  moonlit-text: "#e0d8ee"
  heading-moon: "#c4b0e0"
  muted-moon: "#a090b8"
  midnight: "#1a1525"
  night-card: "#252038"
  night-wash: "#2e2844"
  night-border: "#3a3050"
  rose-error: "#b04a5e"
  rose-error-dark: "#d47a8a"
  danger-red: "#c53030"
  success-green: "#237a48"
  success-green-dark: "#4ade80"
  warning-amber: "#b45309"
  warning-amber-dark: "#fbbf24"
typography:
  display:
    fontFamily: "'Segoe UI', system-ui, Avenir, Helvetica, Arial, sans-serif"
    fontSize: "2.5rem"
    fontWeight: 700
    lineHeight: 1.1
  headline:
    fontFamily: "'Segoe UI', system-ui, Avenir, Helvetica, Arial, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 600
    lineHeight: 1.2
  title:
    fontFamily: "'Segoe UI', system-ui, Avenir, Helvetica, Arial, sans-serif"
    fontSize: "1.1rem"
    fontWeight: 700
    lineHeight: 1.3
  body:
    fontFamily: "'Segoe UI', system-ui, Avenir, Helvetica, Arial, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  body-sm:
    fontFamily: "'Segoe UI', system-ui, Avenir, Helvetica, Arial, sans-serif"
    fontSize: "0.9rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "'Segoe UI', system-ui, Avenir, Helvetica, Arial, sans-serif"
    fontSize: "0.85rem"
    fontWeight: 600
    lineHeight: 1.4
rounded:
  sm: "8px"
  md: "12px"
  lg: "14px"
  xl: "20px"
  pill: "50px"
  circle: "50%"
spacing:
  2xs: "0.25rem"
  xs: "0.5rem"
  sm: "0.75rem"
  md: "1rem"
  lg: "1.5rem"
  xl: "2rem"
components:
  button-primary:
    backgroundColor: "{colors.gradient-lilac}"
    textColor: "{colors.night-ink}"
    typography: "{typography.title}"
    rounded: "{rounded.pill}"
    padding: "1rem 2.5rem"
  button-form:
    backgroundColor: "{colors.gradient-lilac}"
    textColor: "{colors.night-ink}"
    rounded: "{rounded.pill}"
    padding: "0.85rem 2rem"
  button-stop:
    backgroundColor: "{colors.stop-coral}"
    textColor: "{colors.night-ink}"
    rounded: "{rounded.pill}"
    padding: "1rem 2.5rem"
  button-default:
    backgroundColor: "{colors.lilac-wash}"
    textColor: "{colors.night-ink}"
    rounded: "{rounded.sm}"
    padding: "0.6em 1.2em"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.muted-plum}"
    typography: "{typography.label}"
    rounded: "{rounded.xl}"
    padding: "0.4rem 1rem"
  button-ghost-hover:
    textColor: "{colors.rose-error}"
  button-danger:
    backgroundColor: "{colors.danger-red}"
    textColor: "{colors.card-white}"
    rounded: "{rounded.pill}"
    padding: "0.65rem 1.5rem"
  input:
    backgroundColor: "{colors.lilac-wash}"
    textColor: "{colors.night-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "0.75rem 1rem"
  card:
    backgroundColor: "{colors.card-white}"
    textColor: "{colors.night-ink}"
    rounded: "{rounded.xl}"
    padding: "2rem"
  card-dark:
    backgroundColor: "{colors.night-card}"
    textColor: "{colors.moonlit-text}"
    rounded: "{rounded.xl}"
    padding: "2rem"
  game-option:
    backgroundColor: "{colors.lilac-wash}"
    textColor: "{colors.night-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "0.65rem 1rem"
  game-option-correct:
    textColor: "{colors.success-green}"
  game-option-wrong:
    textColor: "{colors.danger-red}"
  navbar:
    backgroundColor: "{colors.card-white}"
    textColor: "{colors.heading-plum}"
    typography: "{typography.title}"
    padding: "0.75rem 2rem"
  waveform-player:
    backgroundColor: "{colors.card-white}"
    rounded: "24px"
    padding: "0.5rem 1rem 0.5rem 0.5rem"
---

# Design System: Oído Musical

## Overview

**Creative North Star: "Lavender Night Session"**

Oído Musical feels like a late-night listening session with friends: soft lilac light, rounded edges, nothing sharp, nothing corporate. The same world exists twice. By day it is a pale dawn of lilac and pink mist. By night the room dims to deep violet-black, and the lavender becomes the only light source. Neither theme is secondary; every surface, state and color has to work in both.

The mood is **soft and playful**. Primary actions are fat pastel pills that swell a little when you reach for them (scale 1.02–1.05). Cards float on a faint lavender haze, and the record button pulses while it listens. Density is low and centered. Each screen is basically one card in a calm field, sized for a thumb on a phone held in one hand.

The signature is the lilac-to-rose gradient (#c4a0e8 → #e8a0c4). It marks the moments that matter, such as recording, playing a preview or entering a game, and it always carries dark Night Ink text so it stays legible.

**Key Characteristics:**
- Pastel lilac-to-rose gradient reserved for primary actions and playback
- Two equal themes, dawn mist and midnight violet, both meeting WCAG AA
- Pill buttons, 20px cards and a minimum 8px radius; no sharp corners
- Soft ambient lift on cards, colored glow only on actions
- Bouncy micro-scale on hover; theme changes glide over 0.3s
- System sans in semibold for voice; no custom web fonts

## Colors

A pastel lavender palette with one warm rose partner. Both themes are tinted violet: there are no pure grays anywhere.

### Primary
- **Lavender** (`lavender`): The brand light. Used for icons, the logo mark, decorative accents, focus halos and dark-mode links. On light surfaces it is **decorative only** (2.7:1 on white).
- **Plum Ink** (`plum-ink`): Lavender's legible form on light surfaces. Used for light-mode links, active states, focus rings and accent text (6.1:1 on white, 5.0:1 on the default button fill).
- **Deep Lavender / Lavender Glow** (`lavender-deep` / `lavender-glow`): Hover shades of the accent, the first in light mode and the second in dark mode.
- **Gradient Lilac → Gradient Rose** (`gradient-lilac` → `gradient-rose`, 135°): The signature gradient on primary buttons, the record button, the play button and progress highlights.

### Secondary
- **Stop Coral → Stop Blush** (`stop-coral` → `stop-blush`, 135°): The recording-in-progress gradient. It appears only while the mic is live, together with the pulse animation.

### Neutral
- **Night Ink** (`night-ink`): Body text in light mode, and the **only** text color allowed on either gradient.
- **Heading Plum** (`heading-plum`) / **Heading Moon** (`heading-moon`): Headings and the navbar wordmark, light and dark.
- **Muted Plum** (`muted-plum`) / **Muted Moon** (`muted-moon`): Secondary text, placeholders, dates and metadata, light and dark.
- **Dawn Mist** (`dawn-mist`): Base of the light page gradient (`#faf0ff → #eef0fb → #f5f0ff`, 135°).
- **Midnight** (`midnight`): Base of the dark page gradient (`#1a1525 → #1e1a2e → #1a1528`, 135°).
- **Card White** (`card-white`) / **Night Card** (`night-card`): Card surfaces.
- **Lilac Wash** (`lilac-wash`) / **Night Wash** (`night-wash`): Filled inputs, game options and default buttons.
- **Lilac Border** (`lilac-border`) / **Night Border** (`night-border`): Every 1px hairline, including card edges, the navbar bottom and input strokes.
- **Moonlit Text** (`moonlit-text`): Body text in dark mode.

### Status
- **Rose Error** (`rose-error` / `rose-error-dark`): Error messages and the destructive hover on ghost buttons.
- **Danger Red** (`danger-red`): Solid destructive buttons ("Parar", "Me rindo", delete) and wrong-answer text.
- **Success Green** (`success-green` / `success-green-dark`): Correct answers, saved states and online status.
- **Warning Amber** (`warning-amber` / `warning-amber-dark`): Round notices ("se te acabó el tiempo") and pending states.

### Named Rules
**The Night Ink on Pastel Rule.** Text on the lilac-rose or coral-blush gradient is always Night Ink, never white. White on the gradient measures 2.1:1; Night Ink measures 6.5:1.

**The Lilac Is Not Ink Rule.** On light surfaces, Lavender never carries text or a focus ring. Use Plum Ink instead. In dark mode, Lavender is legible (5.9:1 on Night Card) and serves as the accent.

**The Two Moons Rule.** Every color decision ships with a light and a dark value. A token without a dark counterpart is not done.

### Implementation
`frontend/src/index.css` exposes these as CSS custom properties per theme:

- `--accent`: Plum Ink in light mode, Lavender in dark mode. Used for text, borders and focus rings.
- `--accent-soft`: decorative Lavender for logos, waveform bars, spinners and progress.
- `--accent-solid`: Plum Ink in both themes, for fills behind white text.
- `--on-gradient`: Night Ink.
- `--error` / `--error-solid`, `--danger` / `--danger-hover` / `--danger-text`, `--success` / `--success-solid`, `--warning`: the status colors.
- `--title-gradient`: the gradient-text page title. In light mode it uses deep violet, plum and blue (`#70549a → #a8467c → #3f6e9e`, at least 4.7:1). In dark mode it uses the pastel lavender, pink and blue (`#b48ee0 → #e893b8 → #89b8e0`).

**The Fill Is Not the Ink Rule.** When a surface is filled with the accent behind white text, use `--accent-solid`, never `--accent`. In dark mode, `--accent` is a light lavender that white text can't sit on.

## Typography

**Display Font:** Segoe UI (with system-ui, Avenir, Helvetica, Arial, sans-serif)
**Body Font:** Same stack
**Label/Mono Font:** None

**Character:** A single native system sans, friendly and fast to load and familiar on every phone. Personality comes from weight and color, not from the typeface: semibold plum headings over light body text.

### Hierarchy
- **Display** (700, 2.5rem, 1.1): Scores, countdowns and big game moments. A 4rem emoji/icon size is used for result glyphs.
- **Headline** (600, 1.5rem, 1.2): Card titles, such as the auth title and section headings, in Heading Plum or Heading Moon.
- **Title** (700, 1.1rem, 1.3): The navbar wordmark, song titles and primary button labels.
- **Body** (400, 1rem, 1.5): Default text and inputs.
- **Body small** (400, 0.9rem, 1.5): Secondary copy, list rows and footers. This is the most common size in the app.
- **Label** (600, 0.85rem): Game options, chips, metadata and ghost buttons. Status text goes down to 0.75–0.8rem, never smaller.

### Named Rules
**The Semibold Voice Rule.** 600 is the default emphasis weight, used across the UI. Reserve 700 for the wordmark, titles and display numbers.

## Layout

Each screen is a single centered column: one card, at most 400–600px wide, floating in the page gradient. The pages use these widths:

- Auth: 400px
- Lobby and rooms: 600px
- Game options: 380px
- Waveform player: 400px

The navbar is sticky and full-width, with 0.75rem × 2rem padding.

Spacing follows a rem rhythm: 0.25, 0.5, 0.75, 1, 1.5 and 2rem. `gap: 0.5rem` is the workhorse between siblings, and 0.75rem is used inside rows. Card padding is 2rem (2.5rem × 2rem on auth).

There is a single breakpoint, **768px** (`max-width`), below which padding tightens and layouts stack. Layouts are designed mobile-first even though the CSS is written desktop-down. Every interactive target should be at least 40px; the play button is 40px and the record pill is much larger.

## Elevation & Depth

The system uses a **soft lift with glow for action**. Cards rest on one diffuse ambient shadow, tinted lavender in light mode and plain dark in dark mode. Primary actions alone emit a colored glow. The navbar uses a frosted backdrop blur (12px) over a translucent surface instead of a shadow.

### Shadow Vocabulary
- **Ambient card** (`box-shadow: 0 4px 24px var(--card-shadow)`): Cards and panels. `--card-shadow` is `rgba(180,142,224,0.08)` in light mode and `rgba(0,0,0,0.2)` in dark mode.
- **Ambient small** (`box-shadow: 0 2px 8px var(--card-shadow)`): The waveform player, list items and small floating elements.
- **Action glow** (`box-shadow: 0 4px 18px rgba(180,142,224,0.35)`): Gradient primary buttons at rest.
- **Hover glow** (`box-shadow: 0 2px 12px rgba(180,142,224,0.25)`): Hovered game options.
- **Selection halo** (`box-shadow: 0 0 0 3px rgba(180,142,224,0.3)`): A chosen game option. Use 0.2 alpha for input focus.
- **Recording pulse** (keyframes from `0 0 0 0` to `0 0 0 12px` of `rgba(240,160,160,0.4)`, 1.5s infinite): The live mic only.

### Named Rules
**The Glow Means Go Rule.** A colored glow says "press me". Only primary actions and the current selection glow; cards never do.

## Shapes

Everything is rounded, and the more important or tappable something is, the rounder it gets:

- **Pills (50px):** primary and destructive actions
- **20px:** cards and ghost buttons
- **12–14px:** inputs, game options and the theme-switch track
- **8px:** default buttons
- **Full circles:** avatars and icon buttons

Hairline 1px borders in Lilac Border or Night Border outline every card and input. There are no heavier strokes, except the 3px focus outline.

### Named Rules
**The No Sharp Corners Rule.** The minimum radius is 8px; the 2–3px radii on waveform bars and progress tracks are the only exception. Nothing in the UI is square.

## Components

### Buttons
Soft, playful and a little bouncy.
- **Shape:** Pill (50px) for primary, stop and danger; 8px for default; 20px for ghost.
- **Primary:** The lilac-to-rose gradient with Night Ink text, semibold, padded 1rem × 2.5rem (0.85rem × 2rem in forms), with the action glow.
- **Hover / Focus:** Scale 1.05 for hero buttons and 1.03 for form buttons, over 0.15s. Focus shows a 3px outline with a 2px offset, in Plum Ink in light mode and Lavender in dark mode. Disabled buttons go to opacity 0.5–0.6 with a not-allowed cursor.
- **Stop (recording):** The coral-to-blush gradient with Night Ink text and the recording pulse.
- **Ghost:** Transparent, with a hairline border and Muted Plum text. Destructive ghosts turn Rose Error, on a faint rose wash, on hover.
- **Danger:** Danger Red fill with white text, as a pill.

### Cards / Containers
- **Corner Style:** Gently rounded (20px).
- **Background:** Card White by day, Night Card by night. Background and border glide over 0.3s on theme change.
- **Shadow Strategy:** Ambient card (see Elevation).
- **Border:** 1px in Lilac Border or Night Border.
- **Internal Padding:** 2rem.

### Inputs / Fields
- **Style:** A filled Lilac Wash (Night Wash in dark mode) field with a 1px border, 12px radius and 0.75rem × 1rem padding. Placeholders use Muted Plum or Muted Moon.
- **Focus:** The border shifts to the accent (Plum Ink in light, Lavender in dark) with a 3px selection halo at 0.2 alpha.
- **Error:** Rose Error text below the field at 0.85rem.

### Navigation
- **Style:** A sticky, translucent bar (white at 75%, or Night Card at 85%) with a 12px backdrop blur and a hairline bottom border. The left side holds the emoji avatar and username; then come icon buttons for home, game, friends and logout, using 16px inline SVGs. The theme switch, a 52×28 track with sun and moon icons, sits at the far right.
- **Mobile:** The same bar with tighter padding below 768px. Icons only; every icon button carries a `title`.

### Game Option (signature)
The four-answer choice in solo and multiplayer games. Each option is a full-width Lilac Wash row with a 12px radius, a semibold 0.9rem label and left-aligned text.
- **Hover:** Scale 1.02, with an accent border and the hover glow.
- **Chosen:** An accent border with the selection halo.
- **Correct:** A green border, a 15% green tint and Success Green text.
- **Wrong:** A red border, a 12% red tint and Danger Red text.
- **Locked:** Opacity 0.6, except the chosen option.

### Waveform Player (signature)
A 24px-rounded pill card holding a 40px gradient play circle and animated waveform bars, used for recording playback and game previews. The bars are 2px apart in a 32px-tall strip, and the progress transitions linearly over 0.1s.

## Do's and Don'ts

### Do:
- **Do** put Night Ink (`#2d2640`) text on every pastel gradient surface.
- **Do** use Plum Ink (`#70549a`) for links, focus rings and accent text on light surfaces, and Lavender (`#b48ee0`) for them in dark mode.
- **Do** define a light and a dark value for every new color, and check both against 4.5:1 for text and 3:1 for UI boundaries.
- **Do** keep primary actions as gradient pills with the action glow, and keep hover motion to a small scale-up (1.02–1.05).
- **Do** give recording and game states a visible, non-audio cue: the pulse, a timer, or color plus a text label.
- **Do** reference tokens or CSS custom properties instead of hard-coding hex values.

### Don't:
- **Don't** put white text on the lilac-rose or coral-blush gradients.
- **Don't** use Lavender `#b48ee0` as a text, link or focus color on white or Dawn Mist.
- **Don't** use corners sharper than 8px on any interactive or container element.
- **Don't** add colored glows to cards or static containers; glow is for actions and selection only.
- **Don't** introduce pure grays. Every neutral in the system is violet-tinted.
- **Don't** ship a component in only one theme.
