# Transpose an uploaded sheet → PDF

> Superseded for scores: DuET was removed on 2026-11-29. Player sheets and `.mid` uploads now use
> rule-based beat tracking and music21 — see docs/plans/player-sheets-music21.md.

Build plan for a new page in the sheet app: upload a sheet, change its key,
download a PDF. No audio, nothing stored. Read `sheet-music.md` first for the
app's conventions; they all still hold (stack, no new dependencies without
asking the lead, no commits by teammates, one owner per file).

## What it does

`#/transpose` in `sheet-frontend`. The user adds a file, the page shows the
score and the key it found, the user picks a target key (or steps semitones),
the preview re-renders in the new key, and the user downloads a PDF or an MEI
file.

| Input | Becomes MusicXML |
|---|---|
| `.musicxml`, `.xml` | read in the browser, no backend call |
| `.mxl` | backend: unzipped |
| `.mid`, `.midi` | backend: DuET (a multi-track MIDI becomes one piano score; the page says so) |
| `.pdf`, `.png`, `.jpg`, `.jpeg` | backend: Audiveris |

Several pictures may be added as the pages of one sheet, in the order they
were added (numbered list, remove button per picture, then Start). Every other
type is one file per upload.

Not in v1: note editing, a part picker, storing uploads, lyrics (recognition
drops them), real MusicXML export of the transposed score.

## Facts from the test run (2026-11-29)

Scripts are in the session scratchpad under `omr/scripts/`.

- Audiveris 5.11.0 is installed at `/Applications/Audiveris.app`; it bundles
  its own Java. CLI: `Audiveris -batch -export -output <dir> -- <input>`
  writes `<dir>/<input stem>.mxl` (one file, also for a multi-page PDF) plus
  `.omr` and `.log` files. Exit code 0 on success. 10 s for a one-page photo,
  27 s for a 3-page PDF.
- A clean PDF from a notation program is read almost perfectly. A 1290 px wide
  watermarked photo keeps the key, staves, measures and most notes but loses
  about a fifth of them (beamed chords under the watermark). Enlarging the
  picture does not help: 2× is slightly worse, 3× crashes Audiveris.
- Audiveris rasterises a PDF at 300 dpi. A PDF made with jsPDF whose pages are
  `pixels / 300` inches (the picture filling the page) gives back the original
  pixels and is read exactly like the pictures themselves (verified, 2 pages →
  one `.mxl`, double the notes). **Join pictures this way; never scale them.**
- Audiveris often writes no `<time>` and, for a sheet with no key signature,
  no `<key>` at all. No `<key>` means C major. It never writes `<mode>`.
- Verovio's `transpose` option takes an interval name and rewrites the notes
  and every key signature: 4 flats with `-P4` → 3 flats, with `A1` → 3 sharps.
  All of `P1 A1 d1 -A1 -d8 A4 -d5 A5 -d4 M7 -m2 m3 -M6` are accepted. It must
  be set with `setOptions` **before** `loadData`.
- Verovio cannot write MusicXML; `getMEI()` gives the transposed score as MEI,
  which MuseScore 4.2+ opens.

## sheet-backend

### `POST /api/convert?name=<file name>`

- Body: the raw file (`express.raw({ type: () => true, limit: '50mb' })` on
  this route only). The guard applies as for every `/api` route.
- `name` picks the kind by extension, case-insensitive: `.mid`/`.midi` →
  `midi`; `.pdf`/`.png`/`.jpg`/`.jpeg` → `scan`; `.mxl` → `mxl`. Anything
  else, or no `name`: 400 `{ error: 'unsupported file type' }`. Empty body:
  400 `{ error: 'empty file' }`. Over the limit: 413.
- The body is written to `<dataDir>/uploads/<uuid><ext>` and removed when the
  request ends, whatever the outcome. `uploads/` is emptied at startup.
- The work runs on the app's existing one-at-a-time `queue`.
- 200 with the MusicXML text, `Content-Type:
  application/vnd.recordare.musicxml+xml`.
- `convert` rejecting with an error that has `status: 422` → 422
  `{ error: message }` (nothing recognised). Any other rejection → 500
  `{ error: message }`.
- The client going away aborts the signal given to `convert`; a job still
  waiting in the queue is then skipped.

### Injection

```ts
export type ConvertKind = 'midi' | 'scan' | 'mxl';
/** Resolves to MusicXML text. */
export type Convert = (kind: ConvertKind, input: string, signal: AbortSignal) => Promise<string>;
createApp({ dataDir, mainApi, webDist?, makeScore, convert })
```

Tests inject a fake `convert`; no Java or Python runs in `npm test`.

### The real `convert` (`src/convert.ts`, `createConvert()`)

- `scan`: run Audiveris (path from env `AUDIVERIS`, default
  `/Applications/Audiveris.app/Contents/MacOS/Audiveris`) into a temporary
  directory, then unzip the `.mxl` as below. No `.mxl` produced → an error
  with `status: 422` and message `no music was recognised`. Timeout 10
  minutes. Audiveris missing → a clear error naming `AUDIVERIS`.
- `mxl`: unzip. An `.mxl` is a zip whose `META-INF/container.xml` names the
  root file. No new npm dependency: do it in the Python worker (`zipfile`).
- `midi`: DuET through the worker, reusing `run_duet` and the pedal clean-up
  of `make_score.py` (no title, no timemap). Refactor `make_score.py` rather
  than copy from it; its tests must stay green.
- Share `runWorker` with `src/pipeline.ts` instead of duplicating it.
- Temporary directories are always removed.

## sheet-frontend

### `src/key.ts` (pure, unit-tested)

```ts
export type Mode = 'major' | 'minor';
/** fifths: sharps (positive) or flats (negative) in the signature, -7..7 */
export interface Key { fifths: number; mode: Mode }
export type Direction = 'nearest' | 'up' | 'down';

export const KEYS: Key[];            // all 30: fifths -7..7 major, then -7..7 minor
export function keyName(key: Key): string;                // 'F♯ major', 'E♭ minor', 'C major', 'A minor'
export function transposeInterval(from: Key, to: Key, direction: Direction): string;
export function semitonesBetween(from: Key, to: Key, direction: Direction): number;
export function keyAtSemitones(from: Key, semitones: number): Key;
```

Only the fifths matter for the interval; `to` takes `from`'s mode in the UI.
With `d = to.fifths - from.fifths`:

- `d = 0`: `'P1'`, 0 semitones, for every direction.
- `up`: the rising interval of less than an octave that is `d` fifths away:
  its size is `7d mod 12` semitones and `4d mod 7` staff steps. `d`: 1 `P5`,
  2 `M2`, 3 `M6`, 4 `M3`, 5 `M7`, 6 `A4`, 7 `A1`, 8 `A5`, -1 `P4`, -2 `m7`,
  -3 `m3`, -4 `m6`, -5 `m2`, -6 `d5`, -7 `d8`. The same rule continues to
  ±14 (8 `A5`, 9 `A2`, 10 `A6`, 11 `A3`, 12 `A7`, 13 `AA4`, 14 `AA1`; -8 `d4`,
  -9 `d7`, -10 `d3`, -11 `d6`, -12 `d2`, -13 `dd5`, -14 `dd8`).
- `down`: `'-'` + the `up` interval of `-d`. So `d = 1` → `-P4`, `d = 7` →
  `-d8`.
- `nearest`: `up` when it is 6 semitones or fewer, otherwise `down`.
- `semitonesBetween` is the signed size of that same interval (`-P4` → -5,
  `P5` → 7), so nearest is always -5..6.
- One exception to `7d mod 12`: `A7` (d = 12) is 12 semitones, not 0. So for
  d = 12: up `A7` (+12), down and nearest `-d2` (0). For d = -12: up and
  nearest `d2` (0), down `-A7` (-12).

Pinned by the tests (see the headers of the test files): `convert` gets the
absolute upload path with the body already written; unsupported names include
`.musicxml` and `.xml` (the browser reads those itself); `withTitle` inserts
the title literally and returns the XML unchanged for an empty title.

Examples: F♯ major (6) → C♯ major (7): nearest `-P4` (-5), up `P5` (7).
C major (0) → C♯ major (7): nearest `A1` (+1). C (0) → D♭ (-5): nearest `m2`
(+1).

`keyAtSemitones(from, n)` (n in -5..6, for the stepper): the key with
`from`'s mode, fifths in -7..7, that is `n` semitones from `from` modulo 12.
Of several spellings, the fewest accidentals wins; 6 sharps beats 6 flats.
`n = 0` returns `from`. So from C major: +1 → D♭ (-5), not C♯ (7).

### `src/musicxml.ts` (pure, unit-tested, string-based: tests run in Node)

- `keyFromMusicXml(xml): Key`: the key the piece starts in: the first `<key>`
  of the first measure (before the first `</measure>`), its `<fifths>` and
  `<mode>`; no `<mode>` → major; no `<key>` in the first measure → C major,
  even when a later measure changes key.
- `withTitle(xml, title): string`: sets the score's title so Verovio prints
  it: replaces the text of an existing `<work-title>` (and `<movement-title>`
  if present), otherwise inserts `<work><work-title>…</work-title></work>`
  right after the opening `<score-partwise …>` tag. The title is XML-escaped.
  An empty title removes nothing and inserts nothing.

### Routes, API, page

- `src/routes.ts`: `export const TRANSPOSE_HREF = '#/transpose'` and
  `isTransposeHash(hash): boolean` (exactly `#/transpose`).
- `src/api.ts`: `convertFile(file: Blob, name: string, signal): Promise<string>`
  → `POST /api/convert?name=…`; throws `Error(body.error)` on failure.
- `src/pictures.ts`: `picturesToPdf(files: File[]): Promise<Blob>` with jsPDF,
  pages of `pixels / 300` inches, one picture per page in order.
- `src/Transpose.tsx`: the page.
  - Add files (picker + drop). Pictures collect in the numbered list; another
    type starts at once and replaces the list.
  - "Reading the sheet…" with Cancel (aborts the request).
  - Errors are shown with a way to start over.
  - Once loaded: title field (pre-filled from the first file's name without
    its extension); "From" key select (pre-set by `keyFromMusicXml`, all 30
    keys, correctable); "To" key select (the 15 keys of the From mode);
    semitone stepper -5..+6 (sets To through `keyAtSemitones` and direction
    back to nearest); direction: Nearest / Up / Down; a line saying what
    happens, e.g. "Down a perfect 4th (−5)" is optional, the semitone figure
    is not.
  - Preview: every page stacked, like `Score.tsx`'s layout, without the clock,
    highlight or click-to-seek. Share the layout code with `Score.tsx` rather
    than copying it. A new interval or title means a new toolkit load
    (`setOptions({ transpose })` then `loadData(withTitle(xml, title))`);
    debounce the title.
  - Download PDF (`downloadPdf` in `src/pdf.ts` gains an optional Verovio
    options argument for `{ transpose }`), Download MEI (`getMEI()`), and
    "Another sheet".
  - A link back to the player (`playerHref()`).
  - For MIDI, a note: "A MIDI file becomes a two-staff piano score."
- `src/App.tsx`: `#/transpose` shows the page; the no-song notice gains a
  "Transpose a sheet" link.

## Main frontend

`frontend/src/routes.ts` gets the sheet URL rule (moved out of
`Player.tsx`'s `sheetHref`) plus `TRANSPOSE_SHEET_HREF`-style helper;
`frontend/src/library/Library.tsx` gets a "Transpose a sheet" link.

## Ownership

| Owner | Files |
|---|---|
| lead | this plan |
| transpose-tester | `sheet-backend/test/**`, `sheet-frontend/src/{key,musicxml,routes}.test.ts`, `frontend/src/routes.test.ts` |
| convert-builder | everything else in `sheet-backend/` (incl. `worker/`, README) |
| page-builder | everything else in `sheet-frontend/`, and `frontend/src/**` except tests |
| reviewer | read-only |

## Verification

- `npm test` and `npm run typecheck` in `sheet-backend/`, `sheet-frontend/`
  and `frontend/`; `npm run test:worker` in `sheet-backend/`.
- curl `POST /api/convert?name=x.pdf` with the test PDF, and with a MIDI and
  an `.mxl`: each returns MusicXML.
- Browser: upload a MusicXML, a MIDI, a PDF and two pictures; change the key;
  the preview shows the new signature; PDF and MEI download; the Library link
  opens the page.
