# Falling Note — backend

API and transcription for the falling-note piano player. Takes a YouTube link
or an uploaded recording of solo piano, downloads it (yt-dlp), transcribes it
to notes locally with Transkun, and serves the songs to the frontend.

## Layout

- `src/` — Express API, job queue, song store, pipeline (yt-dlp → ffmpeg → worker)
- `test/` — `node:test` suites
- `worker/` — Python 3.12 (uv): `transcribe.py` runs Transkun
- `shared/` — note/song types and key detection; a copy also lives in the
  frontend repo at `src/shared/`, so change both together
- `data/songs/<id>/` — `meta.json`, `notes.json`, `audio.m4a` (not committed)
- `docs/plans/` — design plan

## Prerequisites

- Node 22.18 or newer (runs the TypeScript directly, no build step)
- [uv](https://docs.astral.sh/uv/) — manages the Python worker environment
- ffmpeg on the `PATH`

## Setup and run

```sh
npm run setup   # npm install, then uv sync in worker/
npm start       # API on port 3001 (PORT overrides)
npm run dev     # same, restarting on file changes
npm test
```

To serve a built frontend from the same address (handy on the Mac), point
`WEB_DIST` at it:

```sh
WEB_DIST=../frontend/dist npm start
```
