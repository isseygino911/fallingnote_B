# Falling Note — sheet music backend

Makes a two-staff piano score for a song in the falling-note app and serves it
to the sheet frontend. It reads the song's notes from the main backend's API,
turns them into MusicXML locally with [DuET](https://github.com/wei-zeng98/DuET),
and caches the score together with a time map that ties score positions to the
recording. It also turns an uploaded sheet (a scan, a PDF, a compressed
MusicXML file or a MIDI file) into MusicXML, for the transpose page.

## Layout

- `src/` — Express API, one-at-a-time job queue, pipeline (main API → worker), `convert.ts` (uploads → MusicXML)
- `test/` — `node:test` suites (fake main API and fake pipeline, no Python)
- `worker/` — Python 3.12 (uv): `make_score.py` runs DuET and unzips `.mxl` files; `test_*.py` test it without DuET
- `data/sheets/<songId>/` — `meta.json`, `score.musicxml`, `timemap.json` (not committed)
- `docs/plans/` — design plan

## Prerequisites

- Node 22.18 or newer (runs the TypeScript directly, no build step)
- [uv](https://docs.astral.sh/uv/) — manages the Python worker environment
- [Audiveris](https://github.com/Audiveris/audiveris/releases) 5.11.0, to read scans and PDFs — install the `.dmg` (macOS) or `.deb` (Ubuntu) from the GitHub release; it bundles its own Java
- [poppler](https://poppler.freedesktop.org/) (`pdfimages`, `pdfinfo`), to find a scanned PDF's resolution so Audiveris reads it at its own size — `brew install poppler` (macOS) or `apt install poppler-utils` (Ubuntu)
- git — uv installs DuET from GitHub, as it is not on PyPI
- the main backend (`../backend`) running; songs, notes and audio come from it

## Setup and run

```sh
npm run setup   # npm install, then uv sync in worker/
npm start       # API on port 3011 (PORT overrides)
npm run dev     # same, restarting on file changes
npm test
npm run test:worker   # the Python worker's unit tests (unittest, through uv)
npm run typecheck
```

A score takes about half a minute for a five-minute song, and 1 GB of memory
on a Mac CPU; the first run is slower, as it downloads DuET's weights (428 MB)
from Hugging Face.

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3011` | port to listen on |
| `MAIN_API` | `http://localhost:3001` | the main backend's address |
| `AUDIVERIS` | `/Applications/Audiveris.app/Contents/MacOS/Audiveris` | the Audiveris executable (on Ubuntu, `/opt/audiveris/bin/Audiveris`) |
| `WEB_DIST` | not set | a built sheet frontend to serve from the same address, e.g. `../sheet-frontend/dist` |

## API

`songId` is the main app's song id; anything that is not in that format is a
400. Errors are JSON `{ "error": "…" }`. Requests are only accepted on a local
Host (localhost, a private IPv4 address or a `.local` name), and writes only
from the same origin.

| Route | Behaviour |
|---|---|
| `POST /api/sheets/:songId` | Starts making the score unless one is queued, processing or ready; a failed score is retried, and a ready score is remade when the transpose saved in the player has changed. The score is written in that transposed key. Returns the status object: 202 when a job was started, 200 otherwise. 404 if the main API has no such song, 502 if the main API cannot be reached or fails. |
| `GET /api/sheets/:songId` | The status object `{ status, title?, transpose?, error? }`, where `status` is `missing`, `queued`, `processing`, `ready` or `failed`. An unknown id is `missing`, not a 404. A job cut off by a restart is `failed` with error `interrupted`. |
| `GET /api/sheets/:songId/score` | The MusicXML (`application/vnd.recordare.musicxml+xml`). 404 unless ready. |
| `GET /api/sheets/:songId/timemap` | JSON `[[quarter, seconds], …]`, strictly increasing in both columns. 404 unless ready. |
| `GET /api/sheets/:songId/audio` | The main API's audio for the song, passed through with `Range` support. |
| `POST /api/convert?name=<file name>` | The raw file as the body (up to 50 MB); `name` picks the kind by extension: `.pdf`, `.png`, `.jpg`, `.jpeg` are read by Audiveris (about 10 s a page), `.mxl` is unzipped, `.mid`, `.midi` become a two-staff piano score with DuET. Returns the MusicXML. Nothing is stored. 400 for another extension or an empty body, 413 over the limit, 422 when no music was recognised. Runs on the same one-at-a-time queue as the scores; the client leaving cancels it. |
| `DELETE /api/sheets/:songId` | Cancels the song's job if one is queued or running and removes the cached score. 204. |

## Licence note

DuET's code is MIT, but its model weights are licensed
[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/): scores made
with them are for non-commercial use only.
