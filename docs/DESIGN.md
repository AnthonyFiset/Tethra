# Tethra UI design rules

_The rulebook every UI change is reviewed against. North stars: **Warp**
(block-based terminal, command palette, dark IDE feel), **Termius 2025**
(navigation flattened so the terminal gets the space), **Cursor** (chrome
disappears while you work). Tethra copies none of them pixel-for-pixel; it
borrows their discipline._

## 1. The one architectural rule

Every piece of UI is either a **surface** or a **preference**:

- **Surface** — a place you *do work*: connect, browse files, run agents,
  manage tunnels, manage identities. Surfaces are first-class: reachable
  from primary navigation and the command palette, own their layout, own
  their scroll. The File Manager is the reference pattern.
- **Preference** — something you *set once and forget*: theme, font size,
  shell, keybindings. Preferences live in Settings and nowhere else.

**The test:** if it has live state, a start/stop button, or a list you add
to weekly, it is a surface. If removing it for a day would only annoy you
when you next tweak a default, it is a preference.

Settings therefore contains ONLY: General, Appearance, Terminal, Shell,
Keyboard, Advanced. Vault management, Sync, AI providers, Agents, Tunnels,
Identities are surfaces (a Settings row may deep-link to them, styled as a
link, not a section).

## 2. Navigation

- Primary navigation lists surfaces, nothing else. Keep it to ≤7 entries.
- The command palette (⌘K family) can reach every surface, every host, and
  every open session — it is the power-user path and must never lag.
- Terminal space is sacred (Termius's lesson): navigation chrome shrinks or
  collapses when a session has focus; nothing steals width from the
  terminal by default.
- One idea per surface. A surface may have internal tabs/subsections only
  when they operate on the same noun (e.g. Files: local/remote panes).

## 3. Scrolling — where past bugs live

- Exactly one scroll container per pane. Never nest two vertical scrollbars.
- Modals: fixed header/footer, `overflow-y: auto` on the body only,
  `max-height: 85vh`. The page behind a modal never scrolls.
- Lists virtualize past ~200 rows (hosts, blocks, transfer logs).
- Anything focusable that scrolls must respond to trackpad, wheel, PgUp/PgDn,
  and Home/End. Test with a 2-line window and a 4k window.
- Terminal scrollback belongs to xterm; never wrap the terminal in an outer
  scroll container.

## 4. Tokens, type, spacing

- Colors come from `apps/ui/src/styles.css` `@theme` — never hex literals in
  components. Accent `--color-accent` is for primary actions and focus;
  success/warning/danger only mean state, never decoration.
- Light and dark are two sets of the same tokens (§4a). A component names a
  token and is right in both; `apps/ui/src/__tests__/contrast.test.ts` fails
  on a color written into a component.
- Text on an accent fill is `text-on-accent`, shadows are `shadow-shade`.
  `text-white`, `text-base` and `shadow-black` are right in one mode only.
- Type: `--text-ui` (13px) for controls, `--text-micro` (11px) for meta.
  Mono (`--font-mono`) for anything a user might copy: paths, ports, URLs,
  fingerprints, commands.
- Spacing on a 4px grid; panel radius `--radius-panel` (10px); one border
  color per edge (`--color-line`, `--color-line-strong` for emphasis).
- Density: this is a pro tool — compact by default, but touch targets ≥28px. A
  control that is drawn smaller has that much around it which takes the click
  (`relative after:absolute after:-inset-…`), and nothing to select or to press
  under it. The one exception are the buttons at the end of a command in the
  terminal: they are as high as its row, with text to select above and below.

## 4a. Light and dark

The user chooses Light, Dark or Match system in Settings → Appearance. The
terminal theme and the window around it always change together: each side keeps
the theme last chosen for it, and the appearance of the theme in use decides
which token set the window takes (`data-appearance` on the root element). The
native frame and menus follow.

| Token | Dark | Light | Use |
| --- | --- | --- | --- |
| `base` | `#0d0d0d` | `#f3f4f6` | the window's ground, wells, inputs |
| `rail` | `#111113` | `#eceef1` | title bar, navigation |
| `surface` | `#141414` | `#fafafb` | cards |
| `elevated` | `#1b1b1b` | `#ffffff` | dialogs, menus, icon tiles |
| `hover` | `#222222` | `#e3e6eb` | pointed at; chosen in the navigation |
| `active` | `#2a2a2a` | `#d8dce3` | pressed, chosen |
| `line` | `#2c2d31` | `#dcdfe4` | borders |
| `line-strong` | `#3f4046` | `#bfc3cc` | borders with emphasis |
| `fg` | `#ededee` | `#1c1d21` | text |
| `fg-muted` | `#b4b6bb` | `#4f5259` | secondary text |
| `fg-subtle` | `#8b8d93` | `#5b5e65` | meta |
| `accent` | `#3d8ef0` | `#175ebd` | primary actions, focus |
| `accent-hover` | `#5aa0f5` | `#0c4a9c` | the same, pointed at |
| `accent-soft` | `#8bb8ff` | `#0f55b3` | accent text on a wash or a chosen row |
| `on-accent` | `#0d0d0d` | `#ffffff` | text on an accent fill |
| `danger` | `#e5544b` | `#b62b24` | state |
| `success` | `#3fb950` | `#146b35` | state |
| `warning` | `#d29922` | `#7a5500` | state |

- On the light side what is nearer is lighter, up to white for a dialog, and
  what is pointed at or pressed is darker. On the dark side both are lighter.
- Every text color has 4.5:1 on every surface. On the dark side `danger` on
  `hover`, and `fg-subtle`, `accent` and `danger` on `active`, have less
  (3.9 to 4.4): there they are for signs, not for text.
- A host's own color is drawn through `tintInk()` (`lib/tagColors.ts`), which
  mixes in the text color on the light side, so a yellow letter can be seen.
- A see-through window lets less through on the light side: dark text loses its
  contrast to what is behind the window sooner than light text does.

## 5. Components

- **Status indicators** are a small dot + plain text in `fg-muted` — same
  shape everywhere a state appears (sessions, tunnels, agent forwarding,
  sync, running list). **No tinted pill backgrounds** and **no colored
  borders around status text.** Prefer copy like `● 1 active · agent on`
  in a strip, not `"1 ACTIVE"` / `"AGENT ON"` chips.
- **Icon tiles** (groups, rail, running list, host avatars) use a neutral
  `--color-elevated` tile with the colored glyph or letter —
  never a color-washed fill.
- **The amber agent-waiting banner** (Review / “Waiting for you…”) is the
  **one** allowed emphatic tinted status element. It fires only on a
  genuine agent attention signal (BEL / OSC 9 / OSC 777) — never on an
  idle prompt and never from silence alone. Check every status in its
  **empty/idle** state, not only when active.
- **Empty states** teach: one sentence of what the surface does + the
  primary action. Never a bare "No items."
- **Errors** are plain language, name the fix, and never expose raw Rust
  error chains. Pattern: what failed → why (if known) → the next action.
- **Destructive actions** (delete host/identity/tunnel, disable sync)
  confirm inline (button swap or 2-step), not with a nested modal.
- **Keyboard**: every surface reachable without the mouse; Esc always means
  "close the topmost layer, return focus where it was."
- **A chosen command** in the terminal has a neutral tint and frame
  (`--term-fg`), never the accent: that belongs to what is active, the prompt
  and a command that runs. The commands are one Tab stop, and keys typed there
  go to the prompt.

## 6. Review checklist (used by the design-review skill)

1. Is anything with live state or CRUD inside Settings? → violation of §1.
2. Double scrollbars, dead trackpad zones, clipped content at 900×600? → §3.
3. Hex colors or ad-hoc spacing in changed components? → §4.
4. Tinted status pills, color-washed icon tiles, or waiting banner on idle? → §5.
5. New feature reachable from both primary nav and command palette? → §2.
6. Empty state and error copy present and instructive? → §5.
7. Terminal width stolen by new chrome while a session is focused? → §2.
8. Status indicators checked in their empty/idle state (not only active)? → §5.

## §7 Pre-publish checklist (run before every release)

Light and dark are each a designed system, not one inverted from the other;
focus/contrast/motion must be audited on the surfaces they actually render on,
in both.

- [ ] **Focus visible everywhere**: every interactive element shows the
      accent focus ring on charcoal and on light surfaces
      (`focus-visible:ring-accent` or `focus:border-accent`). A ring that
      works in one mode is not proof for the other.
- [ ] **All control states**: default / hover / active / disabled /
      focus for buttons, rows, cards, chips. No hover-only affordances
      without a keyboard path.
- [ ] **No raw native chrome**: selects, checkboxes, radios, progress are
      either fully tokened or carry `accent-color: var(--color-accent)`
      (styles.css base layer). Platform-default blue is a violation.
- [ ] **One emphatic tint per screen** (§4): the amber agent-waiting
      banner. Destructive actions are red TEXT on normal surfaces, never
      red fills.
- [ ] **Contrast**: fg-muted and fg-subtle pass WCAG AA on the surface
      they sit on; verify after any token change, in the real app, not a
      mockup.
- [ ] **Version visible** in the ⋯ menu footer and About.
- [ ] **Every page on the card language**: Overview, Projects, Hosts,
      Tunnels, Identities, Files, Assist, Settings, dialogs, ⋯ menu,
      About. Screenshot each in the harness, light and dark; compare against
      this doc.
- [ ] **Perf gate**: torture replay shows 0 long tasks and flat heap
      (docs/QA.md §1b); a frame costs the same with 2,000 blocks as
      with 80.
