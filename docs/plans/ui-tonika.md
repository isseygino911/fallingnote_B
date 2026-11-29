# Tonika: one tidy layout across the player and sheet apps

Binding contract for the UI reorganisation of `frontend/` (player, port 5173)
and `sheet-frontend/` (sheet app, port 3011). Function does not change; only
where things are and how you move between them. The conventions of
`sheet-music.md` still hold: no new dependencies, no commits by teammates, one
owner per file, DRY, no dead code.

## Settled

- The app is called **Tonika**: `<title>` in both `index.html`, and the brand
  in the main menu. The library's "I MADE THIS…" headline goes.
- Main menu on every page outside a song: `Tonika | Songs | Transpose a sheet`.
- Inside a song (both apps) the main menu is replaced by a song header:
  back to Songs, the title, tabs `Falling notes | Sheet music`. Playback
  controls are the row below it.
- Player bar, in order: play, seek, speed, loop A/B/Clear, key −/label/+,
  Note names, **More**. More holds: MIDI export, the Left/Right legend, the
  sound status. The "Sheet music" button goes (it is a tab). The KeyEditor row
  and the error row behave as today.
- Song sheet bar, in order: play, seek, speed, Download PDF, **More**. More
  holds Remake score (its inline confirm stays, shown inside the menu).
- Song rows: title, details, and one `…` menu holding Rename and Delete. The
  rename form and the delete confirm stay as the row modes they are today.
- Library: `<h1>Songs</h1>`; the bottom "Transpose a sheet" button goes.
- Transpose upload page: a centred column (max 560 px) under the main menu.
- Transpose editor: main menu on top, then a side panel (320 px) left of the
  preview. Under 900 px wide the panel stacks above the preview.
- Same dark look and tokens. iPad and computer first; a 390 px phone must not
  overlap or hide anything.
- The two apps stay separate. `AppNav`, `SongHeader` and `Menu` exist in each
  app as identical copies (as `clock/` and `SeekBar` already do).

## Routes (pure, unit-tested)

A song link may carry the playback position: `#/song/<id>?t=<seconds>`.

Both apps:
- `songIdFromHash(hash)`: as today, and a `?…` suffix is ignored:
  `#/song/abc?t=12` → `abc`. `#/song/?t=3` → null.
- `timeFromHash(hash): number`: the `t` of a song hash when it is a finite
  number ≥ 0 (`#/song/abc?t=12.5` → 12.5); otherwise 0 (no `t`, `t=abc`,
  `t=-1`, not a song hash).
- A link with a time appends `?t=<Math.floor(time)>` only when
  `Math.floor(time) > 0`.

`frontend/src/routes.ts`:
- `songHref(id, time?)`, `sheetHref(id, time?)`, `transposeSheetHref()`,
  `LIBRARY_HREF` unchanged in meaning.

`sheet-frontend/src/routes.ts`:
- `playerHref(songId?, time?)`; `TRANSPOSE_HREF`, `isTransposeHash` unchanged.
- `NO_SONG = 'Open a song from Songs and choose Sheet music.'`

Each app seeks its clock to `timeFromHash(location.hash)` once, when the
song's clock is ready (not on later hash changes).

## Shared components (identical in both apps, apart from the route imports)

```tsx
// src/AppNav.tsx
interface Props { current: 'songs' | 'transpose' | null }
<nav className="nav" aria-label="Main">
  <span className="brand">Tonika</span>
  <a href={songs} aria-current={current === 'songs' ? 'page' : undefined}>Songs</a>
  <a href={transpose} aria-current={current === 'transpose' ? 'page' : undefined}>Transpose a sheet</a>
</nav>
```
In `frontend`: `LIBRARY_HREF` and `transposeSheetHref()`. In `sheet-frontend`:
`playerHref()` and `TRANSPOSE_HREF`.

```tsx
// src/SongHeader.tsx
interface Props {
  title: string;
  current: 'notes' | 'sheet';
  /** where the other tab leads, read at the moment of the click so it carries the position */
  otherHref: () => string;
}
<header className="song-header">
  <a className="button" href={songs} aria-label="Back to Songs">{/* the existing back svg */}</a>
  <h1 className="song-title">{title}</h1>
  <nav className="tabs" aria-label="View">
    {/* the current one is <span aria-current="page">, the other an <a> whose
        href is refreshed from otherHref() in onClick, before the browser follows it */}
    Falling notes · Sheet music
  </nav>
</header>
```

```tsx
// src/Menu.tsx
interface Props { label: ReactNode; ariaLabel?: string; children: ReactNode }
<details className="menu">
  <summary className="button" aria-label={ariaLabel}>{label}</summary>
  <div className="menu-items">{children}</div>
</details>
```
`Menu` closes on Escape, on a pointer press outside it, and after a click on
an `<a>` or a `<button data-closes>` inside it (a button that swaps the menu's
content, like Remake's confirm, has no `data-closes`). Its items panel is
absolutely positioned under the summary, right-aligned, above the stage
(`z-index`), and never wider than the viewport.

## Shared CSS (same rules in both `styles.css`)

Class names: `.nav`, `.brand`, `.song-header`, `.tabs`, `.menu`,
`.menu-items`. Current page or tab: `[aria-current='page']` in the accent
colour with an accent underline. `.nav` and `.song-header` are flex rows with
`gap: 8px`, the same horizontal padding and safe-area handling as `.bar`, and
a bottom border in `--border`. Every tap target is at least `var(--tap)` high.
Rules that become unused are removed.

## Transpose editor layout (`sheet-frontend/src/Transposer.tsx`)

```
<div className="editor">
  <aside className="panel">
    Title (field)
    <section> <h2>Key</h2>      From, To, Semitones stepper, Direction, summary line
    <section> <h2>Octave</h2>   the stepper
    <section> <h2>Parts</h2>    one row per part: checkbox + name, then its clef selects
    <section> <h2>Download</h2> Download PDF (primary, full width), Download MEI, New sheet
    the MIDI note line, when fromMidi
  </aside>
  <Preview/>
</div>
```
The back arrow in the old bar goes (the main menu is above). "Another sheet"
is renamed "New sheet". No change to `key.ts`, `musicxml.ts`, the preview or
the downloads.

## Ownership

| Owner | Files |
|---|---|
| lead | this plan |
| ui-tester | `frontend/src/routes.test.ts`, `sheet-frontend/src/routes.test.ts` |
| player-ui-builder | everything else in `frontend/` |
| sheet-ui-builder | everything else in `sheet-frontend/` |
| ui-reviewer | read-only |

## Verification

- `npm test`, `npm run typecheck`, `npm run build` in both frontends.
- Browser at 1366×1024, 1024×1366, a desktop width and 390 px: every screen,
  every control and menu item, the tab switch keeping the position, the
  transpose flow with a PDF.
