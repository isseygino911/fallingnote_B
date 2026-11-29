# Sheet music (五线谱) — separate app

> Superseded for scores: DuET was removed on 2026-11-29. Player sheets and `.mid` uploads now use
> rule-based beat tracking and music21 — see docs/plans/player-sheets-music21.md.

Build plan for `sheet-backend/` and `sheet-frontend/`, two new repos next to
the existing `backend/` and `frontend/`. The existing `backend/` is not
changed. The existing `frontend/` gets one button.

## What it does (v1)

In the falling-note player, a "Sheet music" button opens the sheet app for
that song in the same tab. On first open the sheet backend makes the score (about
half a minute), shows progress, and caches the result. The page then shows a
two-staff piano score in page layout, plays the original recording, highlights
the notes sounding now, scrolls to keep them in view, and supports speed,
seek, click-a-note-to-seek, "Remake score", PDF download and a back button to
the player.

Not in v1: transpose, note editing, Easy/Medium versions, hand colours, loop,
showing DuET's "unsure" list, a song list, pedal marks.

## Decisions

- Stack as in the main app: Node 22.18+ running TypeScript directly (explicit
  `.ts` imports), Express 5, `node:test`; React 19 + Vite 8 + Vitest; Python
  3.12 worker managed by `uv`.
- New dependencies approved: **DuET** (worker) and **Verovio** (frontend).
  Nothing else new without asking the lead.
- Input comes from the main backend API (`MAIN_API`, default
  `http://localhost:3001`): `GET /api/songs/:id` (meta: title, key,
  keyOverride), `/notes` (NotesFile, see `backend/shared/types.ts`), `/audio`.
- Ports: sheet-backend 3011, sheet-frontend dev server 5174.
- Same-origin API: in dev, Vite proxies `/api` to `localhost:3011` with
  `changeOrigin: false` (see `frontend/vite.config.ts`). For normal use the
  sheet backend serves the built frontend when `WEB_DIST` is set, as
  `backend/src/index.ts` does.
- Host/origin guard copied in pattern from `backend/src/app.ts`.
- One score job at a time (in-process queue).
- Deleting a song in the main app is not propagated. If the main API returns
  404 for the song, the sheet app shows "This song no longer exists".
- Opening the sheet app with no song shows "Open a song in the player and
  press Sheet music".
- No commits by teammates.

## sheet-backend

```
src/app.ts        createApp({ dataDir, mainApi, webDist?, makeScore }) → Express app
src/pipeline.ts   makeScore: fetch meta + notes from mainApi → run worker → files
src/index.ts      PORT (3011), MAIN_API, WEB_DIST
worker/make_score.py, worker/pyproject.toml (+ uv.lock, .python-version)
test/             node:test, fake makeScore and a fake main API (no Python in tests)
data/sheets/<songId>/{meta.json, score.musicxml, timemap.json}   (gitignored)
```

`makeScore(songId, dir, signal)` is injected so tests never run Python, the
same way `processSong` is injected in `backend/src/app.ts`.

| Route | Behaviour |
|---|---|
| `POST /api/sheets/:songId` | 404 if the main API has no such song. Otherwise start a job unless one is queued/processing or the score is ready. Returns the status object (202 when started, 200 otherwise). A failed score is retried. |
| `GET /api/sheets/:songId` | `{ status: 'missing' \| 'queued' \| 'processing' \| 'ready' \| 'failed', title?, error? }`. Never 404 for an unknown id: status is `missing`. |
| `GET /api/sheets/:songId/score` | MusicXML (`application/vnd.recordare.musicxml+xml`), 404 unless ready. |
| `GET /api/sheets/:songId/timemap` | JSON `[[quarter, seconds], …]`, 404 unless ready. |
| `GET /api/sheets/:songId/audio` | Streams the main API's audio, forwarding `Range` and the status/headers that matter (206, Content-Range, Accept-Ranges, Content-Type, Content-Length). |
| `DELETE /api/sheets/:songId` | Cancels a running job for it and removes the cached files. 204. |

`songId` must match the main app's id format (UUID); anything else is 400.

### Worker (`make_score.py <notes.json> <out_dir> --title T`)

Facts verified in a test run (scripts kept for reference in the scratchpad
`spike/scripts/`, mainly `to_midi.py`):

1. Write a performance MIDI from the NotesFile: 480 ticks per beat, tempo
   500000, `note_on`/`note_off` per note (velocity `round(v*127)`, clamped
   1–127), CC64 127/0 per pedal interval, note-offs before note-ons at the
   same tick.
2. Run DuET on it on the **CPU** (`--device cpu`; the Apple GPU is slower and
   uses more memory). DuET is not on PyPI: depend on
   `duet-score @ git+https://github.com/wei-zeng98/DuET@ba5a21466fba4c70c60e851cff65ae47c96de963`.
   It writes `score.musicxml`, `score.npz` and more into a **new** directory.
   Keep DuET's default settings: three variants were measured and none beat
   them.
3. Post-process `score.musicxml`:
   - set the title to the song title (DuET uses the file name);
   - remove pedal markings (DuET writes some that Verovio rejects);
   - fail the job if the first measure has no `<key>` (DuET always writes
     one; inserting our own would not match DuET's accidentals).
4. Write `timemap.json`: `score.npz["notes"]` rows are index-aligned with the
   notes returned by `duet.midi.read_performance_midi(midi)` (`ref_onset` in
   seconds); column 1 is the score onset in quarter notes. Skip grace notes
   (`is_grace`). One anchor per distinct quarter position (median seconds),
   then drop anchors that do not increase in seconds, so the list is strictly
   increasing in both columns.

Measured: about 24 s and 1 GB of memory for a 5½-minute song on the Mac CPU.
DuET's weights (428 MB) download from Hugging Face on first run.

## sheet-frontend

```
src/main.tsx, App.tsx     hash route `#/song/<id>`; anything else → the "open a song" message
src/api.ts                calls to /api/sheets/…
src/Sheet.tsx             status polling, Verovio rendering, playback UI
src/clock/                copy of frontend/src/clock/{clock.ts, audioClock.ts}
src/timemap.ts            pure functions, unit-tested
```

- Verovio (`verovio` on npm, WASM build) is loaded lazily so it never blocks
  the first paint. Check its current docs for the ESM/WASM import.
- Render all pages as SVG, stacked vertically, sized to the container width;
  re-render on resize (debounced).
- `renderToTimemap()` gives entries with `qstamp`, `on` (note ids) and `off`.
  Verovio's `qstamp` equals the quarter positions in our timemap (checked:
  98–100% identical positions).
- Each animation frame: `clock.now()` seconds → quarter position by linear
  interpolation over the anchors → the last Verovio entry with
  `qstamp <= quarter` → highlight its `on` notes (one accent colour; all other
  notes black) and scroll that system into view when it changes.
- Click a note: its `qstamp` → seconds through the anchors → `clock.seek`.
- Controls: play/pause, speed (same steps as the main player), seek bar,
  Remake score (DELETE then POST, with a confirm), Download PDF, back to the
  player (`VITE_PLAYER_URL`, default this host on port 5173).

`src/timemap.ts` contract (anchors are `[quarter, seconds][]`, strictly
increasing):
- `secondsToQuarter(anchors, seconds): number` and
  `quarterToSeconds(anchors, quarter): number` — linear interpolation, clamped
  to the first/last anchor.
- `entryIndexAt(qstamps: number[], quarter: number): number` — index of the
  last value `<= quarter`, or `-1` before the first.

## Button in the main frontend

`frontend/src/player/Player.tsx`: a "Sheet music" button next to MIDI export
that opens `<sheet url>#/song/<id>` in the same tab, where the sheet URL is
`import.meta.env.VITE_SHEET_URL ?? `${location.protocol}//${location.hostname}:3011/``.

## Rulings after the tests were written

The contract pinned in the comment at the top of `sheet-backend/test/helpers.ts`
is binding. In addition:

- `POST` always asks the main API for the song first. 404 there → 404. Main
  API unreachable or 5xx → 502 `{ error }`.
- The frontend always starts with `POST` (it is idempotent). A 404 shows "This
  song no longer exists", even if a cached score exists.
- A sheet found queued or processing at startup (the app was stopped mid-job)
  is reported as `failed` with error `interrupted`, so the next POST retries.
- Id format: the same check as the main app, `/^[0-9a-f-]{36}$/`.
- The score's key comes from DuET alone. The planned fallback to the main
  app's key was removed after review as unreachable.
- Timemap anchors keep the longest strictly-increasing run; fewer than 2
  anchors fails the job.
- `title` is only promised on `ready`.
- The score is written in the key selected in the player: every note is shifted
  by the song's saved `transpose` before DuET runs, so DuET picks the matching
  key signature. The status object carries `transpose` (absent means 0), and
  `POST` remakes a ready score whose `transpose` differs from the main API's.
  The recording still plays at its original pitch.
- The download is a PDF made in the browser with jsPDF (approved): the score is
  laid out again on A4 and each page goes in as a 300 dpi picture, because a
  PDF library's own fonts cannot write every title or the note in a tempo mark.
- `./start.sh` in the folder above the four repos builds the sheet page and
  starts both backends and the player.

## Ownership

| Owner | Files |
|---|---|
| lead | this plan |
| sheet-tester | `sheet-backend/test/**`, `sheet-frontend/src/**/*.test.ts` |
| backend-builder | everything else in `sheet-backend/` |
| frontend-builder | everything else in `sheet-frontend/`, and the button in `frontend/src/player/Player.tsx` |
| reviewer | read-only |

## Accuracy (measured before building)

Full chain on four real concert recordings (audio → Transkun → DuET), scored
against the published scores with MUSTER: 6.5% mean error (pitch 1.5, missing
5.5, extra 4.2, onset 6.6, note length 14.7). From perfect MIDI: 6.1%.
YouTube-quality compression: no change. DuET setting variants: no gain.

Later: keep the evaluation as a script in this repo, tune readability settings
(8va, clef changes, tempo marks), and show DuET's `review.json` choices.

## Verification

- `npm test` and `npm run typecheck` in both new repos; `frontend/` tests stay
  green.
- Real run: `POST /api/sheets/<real id>`, poll to `ready`, the MusicXML has a
  title and `<key>`, and the timemap increases.
- Browser: press Sheet music in the player; progress, then the score; the
  highlight follows the audio at 1× and 0.5× and after a seek; clicking a note
  jumps there; the PDF downloads; Remake works.
