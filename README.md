# Falling Note — backend

API, transcription and sheet music for the falling-note piano player. Takes a
YouTube link or an uploaded recording of solo piano, downloads it (yt-dlp) and
transcribes it to notes locally with Transkun. From those notes it makes a
two-staff piano score (MusicXML) with rule-based beat tracking and music21,
cached together with a time map that ties score positions to the recording. It
also turns an uploaded sheet (a scan, a PDF, a compressed MusicXML file or a
MIDI file) into MusicXML, for the transpose page.

## Layout

- `src/` — one Express app
  - `app.ts` — song routes and the transcription queue; puts the app together
  - `songs.ts` — the song store, the only code that reads or writes a song's meta
  - `sheets.ts` — score and conversion routes and their one-at-a-time queue
  - `uploads.ts` — the uploaded sheets kept for the Sheets page, and their routes
  - `guard.ts` — which hosts and origins may use the API
  - `pipeline.ts` — a song: yt-dlp → ffmpeg → `transcribe.py` → `make_score.py key`
  - `score.ts` — a song's score: `make_score.py`
  - `convert.ts` — an uploaded sheet → MusicXML (Audiveris, `make_score.py`)
  - `worker.ts` — runs programs and the Python worker
- `test/` — `node:test` suites (fake pipelines, no Python)
- `worker/` — Python 3.12 (uv): `transcribe.py` runs Transkun, `make_score.py`
  makes scores (`score`, `midi`), finds a performance's key (`key`) and unzips `.mxl` files; `bench_player_score.py`
  is the accuracy benchmark; `test_*.py` are its unit tests
- `shared/` — note/song types, key naming and transposing; a copy also lives in the
  frontend repo at `src/shared/`, so change both together
- `data/songs/<id>/` — `meta.json`, `notes.json`, `audio.m4a` (not committed)
- `data/sheets/<id>/` — `meta.json`, `score.musicxml`, `timemap.json` (not committed)
- `data/library/<id>/` — `meta.json`, `score.musicxml`: an uploaded sheet (not committed)
- `docs/plans/` — design plans

## Prerequisites

- Node 22.18 or newer (runs the TypeScript directly, no build step)
- [uv](https://docs.astral.sh/uv/) — manages the Python worker environment
- ffmpeg on the `PATH`
- [Audiveris](https://github.com/Audiveris/audiveris/releases) 5.11.0, to read
  scans and PDFs — install the `.dmg` (macOS) or `.deb` (Ubuntu) from the GitHub
  release; it bundles its own Java
- [poppler](https://poppler.freedesktop.org/) (`pdfimages`, `pdfinfo`), to find
  a scanned PDF's resolution so Audiveris reads it at its own size —
  `brew install poppler` (macOS) or `apt install poppler-utils` (Ubuntu)

Audiveris and poppler are only needed for `POST /api/convert` with a scan or
PDF; everything else works without them.

## Setup and run

```sh
npm run setup         # npm install, then uv sync in worker/
npm start             # the app on port 3001
npm run dev           # same, restarting on file changes
npm test
npm run test:worker   # the Python worker's unit tests (unittest, through uv)
npm run typecheck
```

A score takes a few seconds for a three-minute song and some ten for a busy
five-minute one; a performance of over 10,000 chords (about half an hour of busy
playing) is refused as too long. Its accuracy can be measured against synthetic
performances of real piano scores (note accuracy about 96.6%, hold-out about
97.8%, real-song round trip at least 98%):

```sh
cd backend && uv run --project worker python worker/bench_player_score.py [--holdout] [--songs]
```

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3001` | port to listen on |
| `WEB_DIST` | not set | a built frontend to serve from the same address, e.g. `../frontend/dist` |
| `ALLOWED_ORIGIN` | not set | origins whose pages may use the API from elsewhere, comma-separated, e.g. `https://example.com,https://www.example.com` |
| `AUDIVERIS` | `/Applications/Audiveris.app/Contents/MacOS/Audiveris` | the Audiveris executable (on Ubuntu, `/opt/audiveris/bin/Audiveris`) |

## API

Errors are JSON `{ "error": "…" }`. A song id is the UUID `POST /api/songs`
returns.

Who may call: requests are accepted on a local Host (localhost, a private IPv4
address or a `.local` name), and writes only from the same origin. A request
whose `Origin` is listed in `ALLOWED_ORIGIN` is accepted on any Host and
answered with CORS headers, preflight included. Everything else is a 403.

### Songs

An unknown id is a 404 on every `:id` route.

| Route | Behaviour |
|---|---|
| `POST /api/songs` | JSON `{ "url": <YouTube video link> }` or a multipart upload in the field `file` (up to 500 MB). Queues the song and returns its meta, 201. 400 for anything else, 413 over the limit. Songs are processed one at a time. |
| `GET /api/songs` | Every song's meta, newest first. |
| `GET /api/songs/:id` | The meta: `id`, `title`, `source`, `status` (`queued`, `downloading`, `transcribing`, `ready` or `error`), `createdAt`, while it is being made `progress` (0–1 of the whole job), and once ready `duration` and `detectedKey`. A job cut off by a restart is `error` with error `interrupted`. |
| `GET /api/songs/:id/notes` | The transcription. 409 unless ready. |
| `GET /api/songs/:id/audio` | The recording as `audio.m4a`, with `Range` support. |
| `PATCH /api/songs/:id` | JSON with any of `title` (non-empty), `keyOverride` (a key, or `null` to clear it) and `transpose` (integer from -6 to 6). Returns the meta. 400 otherwise. |
| `DELETE /api/songs/:id` | Cancels the song's job and its score's job if one is queued or running, and removes the song and its cached score. 204. |

### Sheet music

An id that is not in the song id format is a 400.

| Route | Behaviour |
|---|---|
| `GET /api/sheets` | The ready scores whose song still exists, newest first: `[{ songId, title, transpose, key, madeAt }]`, with the song's `title` and key (`keyOverride`, else `detectedKey`), the `transpose` the score is written in, and `madeAt`, when it was finished (ISO). |
| `POST /api/sheets/:songId` | Starts making the score unless one is queued, processing or ready; a failed score is retried, and a ready score is remade when the song's saved transpose has changed. The score is written in that transposed key. Returns the status object: 202 when a job was started, 200 otherwise. 404 if there is no such song. |
| `GET /api/sheets/:songId` | The status object `{ status, title?, transpose?, progress?, error?, madeAt? }`, where `status` is `missing`, `queued`, `processing`, `ready` or `failed`, and `progress` (0–1) is there while processing. An unknown id is `missing`, not a 404. A job cut off by a restart is `failed` with error `interrupted`. |
| `GET /api/sheets/:songId/score` | The MusicXML (`application/vnd.recordare.musicxml+xml`). 404 unless ready. |
| `GET /api/sheets/:songId/timemap` | JSON `[[quarter, seconds], …]`, strictly increasing in both columns. 404 unless ready. |
| `DELETE /api/sheets/:songId` | Cancels the song's score job if one is queued or running and removes the cached score. 204. |
| `POST /api/convert?name=<file name>` | The raw file as the body (up to 50 MB); `name` picks the kind by extension: `.pdf`, `.png`, `.jpg`, `.jpeg` are read by Audiveris (about 10 s a page), `.mxl` is unzipped, `.mid`, `.midi` are read with mido and become a two-staff piano score with music21. Answers 200 with a stream of JSON lines (`application/x-ndjson`): `{"progress": 0–1}` as it works, then one last line, `{"musicXml": …}` or `{"error": …, "status": 422 or 500}`, where 422 means no music was recognised or the file could not be read. Nothing is stored. Before the stream starts, a plain JSON error: 400 for another extension or an empty body, 413 over the limit. Runs on the same one-at-a-time queue as the scores; the client leaving cancels it. |

The sheet page plays `GET /api/songs/:id/audio`.

### Uploaded sheets

The sheets read on the transpose page, kept as MusicXML. On every `:id` route,
an id that is not a UUID is a 400 and an unknown one a 404.

| Route | Behaviour |
|---|---|
| `POST /api/library` | JSON `{ fileName, kind, musicXml, settings }` (up to 50 MB), where `kind` is `pdf`, `picture`, `musicxml`, `mxl` or `midi` and `settings` is the transposer's settings (see below) with a non-empty `title`, which becomes the sheet's title. Saves the sheet and returns its meta, 201. A sheet with the same `fileName` is replaced instead: same id, new score and settings, `createdAt` now, 200. 400 for a missing, empty or wrong field, 413 over the limit. If the sheet cannot be written, 500: a new sheet leaves nothing behind and a replaced one keeps its old score. |
| `GET /api/library` | Every uploaded sheet's meta, newest first. |
| `GET /api/library/:id` | The meta: `{ id, title, fileName, kind, createdAt, settings }`. |
| `GET /api/library/:id/score` | The MusicXML (`application/vnd.recordare.musicxml+xml`). |
| `PATCH /api/library/:id` | JSON (up to 64 KB) with any of `title` (non-empty) and `settings` (see below), which replaces the saved one. The title and `settings.title` are kept the same: `title` wins and sets both; without it a non-empty `settings.title` does; an empty or blank `settings.title` keeps the last title. Returns the meta. 400 otherwise, 413 over the limit. |
| `DELETE /api/library/:id` | Removes the sheet. 204. |

`settings` is a JSON object under 16 KB, stored as it comes once its shape is
checked: `to`, a key `{ fifths: <number>, mode: "major" or "minor" }`;
`direction`, one of `nearest`, `up` or `down`; `octaves`, an integer; `shown`,
an array of part ids (strings); `clefs`, an object; and optionally `from`, a
key like `to`. Anything else in it is kept as it is.
