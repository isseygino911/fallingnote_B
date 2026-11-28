# Falling-note piano web app (personal tool)

## Context

The iPhone app Falling Note turns a pasted link into a falling-note piano
visualisation by transcribing the audio to notes on a server. The goal is a
personal web version in `web_faallingnote/` (currently empty) that also
transposes a song to an easier key. Research and a grilling pass settled the
design; this plan records it and slices the build.

## Settled decisions

- **Scope:** single user, runs on this Mac at localhost, reachable from the
  iPad over home Wi-Fi. No accounts, login, payments, MySQL, S3 or Redis.
- **Material:** solo piano only.
- **Input:** YouTube link (yt-dlp, home IP) or uploaded audio/video file.
- **Transcription:** Python worker; model picked by a bake-off of Transkun
  vs basic-pitch on the user's own test links, before any app code.
- **Sound:** original recording at the original key; a sampled piano
  (Tone.js + Salamander) takes over whenever the song is transposed.
- **Transpose:** semitone stepper (−6…+6) labelled with key names
  ("F# major → C major (−6)"); detected key is editable.
- **Player v1:** falling notes over an 88-key keyboard, speed, loop a
  section, seek, note names, MIDI export, saved library.
- **Later, not v1:** hand splitting, wait-for-me mode, sheet music,
  any-song mode, public hosting.
- **Language:** TypeScript (server and web).
- **Approved dependencies:** Express, multer, React, Vite, Tone.js +
  Salamander samples, a small MIDI-writing library, Vitest; Python 3.12 via
  `uv` with PyTorch and the winning model. Backend tests use `node:test`.
- **Team models:** build teammates (tester, builder, reviewer) run on Fable.

## Layout

```
web_faallingnote/
  shared/     note types + pure music logic (key detection, transpose, MIDI export)
  server/     Express API, job queue, song store, worker launcher
  worker/     Python: transcribe.py, pyproject.toml (uv, Python 3.12)
  web/        Vite + React player
  data/       songs/<id>/{audio.m4a, notes.json, meta.json}, index.json  (gitignored)
  bakeoff/    throwaway comparison script and outputs (gitignored outputs)
  docs/plans/ this plan
```

## Data and API

`notes.json`: `{ version, duration, notes: [{ t, d, p, v }] }` — seconds,
MIDI pitch, velocity 0–1, sorted by `t`. `meta.json`: title, source, status,
detected key, user key override.

| Route | Purpose |
|---|---|
| `POST /api/songs` | `{url}` or multipart file → creates song, enqueues job |
| `GET /api/songs` | library list |
| `GET /api/songs/:id` | meta + status (client polls while processing) |
| `GET /api/songs/:id/notes` | notes JSON |
| `GET /api/songs/:id/audio` | original audio, range requests |
| `PATCH /api/songs/:id` | key override, title |
| `DELETE /api/songs/:id` | remove song and files |

Jobs run one at a time from an in-process queue. Per job: yt-dlp (or the
upload) → ffmpeg to mono WAV for the model and m4a for playback →
`uv run worker/transcribe.py in.wav out.json` → write `notes.json`, detect
key, mark ready. Failures are stored on the song with the error text.

## Player design

- One `Clock` interface with two implementations: the `<audio>` element
  (original key) and Tone.js Transport (transposed). Speed, loop and seek go
  through the clock, so the canvas and controls are written once.
- Canvas 2D draws notes from a binary-searched window of `notes`;
  transposition is a pitch offset applied at draw and synth time, never
  stored.
- Key detection (Krumhansl–Schmuckler over note durations), transposition
  naming and MIDI export live in `shared/` as pure functions, unit-tested.

## Slices (each ends with build and tests green)

0. **Bake-off** (this session, no teammates). Needs the user's 3–5 test
   links. Set up the `uv` 3.12 environment, update yt-dlp, run both models
   on each link, report processing time and note quality (rendered as MIDI
   files to listen to), recommend one. User picks.
1. **Ingest and worker.** `git init`, scaffolding, `shared/` note types,
   song store, job queue, worker launcher, `transcribe.py`, the API table
   above. Verified with a real link end to end via curl.
2. **Player.** Library page, add-song form with progress, canvas falling
   notes + keyboard, audio clock, speed / loop / seek.
3. **Transpose.** Key detection, stepper with key names, editable key,
   Tone.js sampled-piano clock, automatic switch when offset ≠ 0.
4. **Finish.** Note names on keys and notes, MIDI export, delete/rename in
   the library, error states.

Slices 1–4 use the `/team-build` structure (tester → builder → reviewer,
one owner per file, tests gate completion). That skill can only be started
by the user, so each slice begins with the user typing
`/team-build <slice>`; I then show the task list and file ownership and wait
for the go-ahead, per the skill.

No commits unless asked.

## Risks

- **PyTorch on this Mac:** system Python is 3.14; the worker pins 3.12 via
  `uv`. Confirmed or refuted in slice 0.
- **Model facts are unverified** (speed, accuracy, licences came from memory
  in research). Slice 0 measures speed and quality directly; licences only
  matter if this ever goes public.
- **yt-dlp breakage:** installed build is 2026.08.19; update in slice 0.
  Upload is the fallback.
- **Key detection can guess wrong:** hence the editable key.

## Verification

- `npm test` in `server/` and `web/` (plus `shared/` unit tests) after each
  slice.
- Slice 1: `curl` a YouTube link and an uploaded file through to a ready
  song with plausible `notes.json`.
- Slices 2–4: `verify-app` drives the player in a browser — add a song,
  play, change speed, loop, seek, transpose F#→C and confirm the synth takes
  over and labels read correctly, export MIDI and open it.
- Final check from the iPad over Wi-Fi.

## Status (2026-11-27)

Slices 0–4 are built, reviewed and browser-verified in one session; nothing
is committed. Model chosen: Transkun. Deviations from the plan above:

- No `data/index.json`; the library is read by scanning `data/songs/*/meta.json`.
- MIDI export is hand-written in `shared/midi.ts` (no library).
- Added after review: single-video URLs only, 500 MB cap, atomic meta
  writes, job cancellation on delete, Host/Origin guard on `/api`.
- `@types/node` added as a server dev dependency.

Not yet verified: audible output, and a real iPad (Safari). Known limits:
phone width is view-only; browser back resets position and transpose; the
sampled piano drops notes in a background tab.

## Repo split (2026-11-28)

The single repo became two: `backend/` (was `server/`, plus `worker/`,
`data/`, `docs/` and `shared/types.ts` + `key.ts`) and `frontend/` (was
`web/`, with `src/shared/` holding copies of `types.ts` and `key.ts` plus the
frontend-only `midi.ts` and `hands.ts`). The backend serves a built frontend
only when `WEB_DIST` is set. Deploy: backend is pulled on the VPS; the
frontend's `dist/` is uploaded to Hostinger's file manager.
