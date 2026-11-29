# Merge the sheet app into backend/ and frontend/

Binding contract for merging `sheet-backend/` into `backend/` and `sheet-frontend/`
into `frontend/`. Read `sheet-music.md`, `transpose-sheet.md` and `ui-tonika.md`
(under `_sheet/docs/plans/` until moved) for what each part does; all their
behaviour stays unless this file changes it.

## Starting point (done by the lead)

- Each sheet repo's tracked files are in `_sheet/` inside `backend/` and
  `frontend/`, brought in as an **uncommitted git merge** (the sheet history is
  joined when the user commits). Do not run git commands that commit, reset,
  stash, checkout or abort. Move files with plain `mv` (or `git mv`); git will
  see the renames at commit time.
- `backend/data/sheets/` already holds the cached sheets.
- When you are done, `_sheet/` no longer exists: every file is merged, moved,
  or deleted as a duplicate.

## Decisions

1. One backend on 3001 serving every `/api` route; one React app.
2. Deleting a song (`DELETE /api/songs/:id`) also removes `data/sheets/<id>/`
   and cancels a queued or running score job for it.
3. Songs are read in-process. The song file reading/writing in
   `backend/src/app.ts` moves into `src/songs.ts`; the song routes and the sheet
   routes both use it. `MAIN_API`, `MAIN_API_TIMEOUT`, the self-HTTP fetches and
   the 502 "main API" path are removed. A sheet for a song that does not exist
   is 404 as before. `GET /api/sheets/:id/audio` serves the song's audio file
   directly (with `Range`) — or the route is removed and the frontend uses
   `/api/songs/:id/audio`; builder's choice, say which.
   `songs.ts` is the single place a database will later replace.
4. One Python worker project `backend/worker/` (one `pyproject.toml`, one
   `uv.lock`) with the union of both dependency lists; `transcribe.py`,
   `make_score.py` and the worker tests side by side. If `uv lock` cannot
   resolve the union, fall back to `worker/transcribe/` and `worker/score/` and
   report it. No new dependency beyond the union.
5. API address. Frontend: `src/api/base.ts` exports
   `API_URL = import.meta.env.VITE_API_URL ?? ''`; every request URL is built
   from it (one place to change). Backend: env `ALLOWED_ORIGIN`, a
   comma-separated list of origins. A request whose `Origin` is in the list
   passes the guard and gets CORS headers (`Access-Control-Allow-Origin` = that
   origin, `Vary: Origin`, and a preflight `OPTIONS` answer allowing the
   methods and headers the app uses). The existing same-origin and
   private-network rules are unchanged. One guard for every route.
6. Paths, not hashes: `/` Songs, `/song/<id>` Falling notes,
   `/song/<id>/sheet` Sheet music, `/transpose` Transpose a sheet. The position
   is a real query string `?t=<seconds>` with the same rules as today's
   `timeFromHash` (finite, ≥ 0, else 0; links add `?t=<floor>` only when > 0).
   `src/router.ts` (no new dependency): current location from
   `location.pathname` + `location.search`, `navigate(to)` with
   `history.pushState`, re-render on `popstate`, and a `<Link>` component
   that handles plain left clicks itself (no reload) and leaves modified
   clicks (meta/ctrl/shift/alt, middle button) to the browser. Moving between
   pages never reloads. `public/.htaccess` (Apache/LiteSpeed, for Hostinger)
   rewrites any path that is not an existing file to `/index.html`.
7. One copy of each shared piece: one `clock/` (loop logic + `duration()` +
   `failed()`), one `SeekBar` (loop points optional), one `AppNav`,
   `SongHeader`, `Menu`, `format.ts`, `routes.ts`, `styles.css`. The
   "shared with …" comments go. `VITE_SHEET_URL` / `VITE_PLAYER_URL` go.
8. Layout: frontend `src/library/`, `src/player/`, `src/sheet/`,
   `src/transpose/`, `src/api/`, `src/clock/`, `src/shared/` plus the shared
   components at `src/`. Backend `src/songs.ts`, `src/sheets.ts` (sheet routes),
   `src/score.ts` (was the sheet pipeline), `src/convert.ts`, `src/worker.ts`.
   Rename freely where an existing name fits better.
9. `./start.sh` (lead-owned) will run only backend and frontend.
10. Docs: the three sheet plans go to `backend/docs/plans/`; READMEs merged and
    rewritten for one app; `.gitignore`s merged (`__pycache__/`, `dist/`).

## Ownership

| Owner | Files |
|---|---|
| lead | this file, `../start.sh` |
| merge-tester | every `*.test.ts` in `frontend/`, `backend/test/**`, `backend/worker/test_*.py` |
| backend-merger | everything else in `backend/` |
| frontend-merger | everything else in `frontend/` |
| merge-reviewer | read-only |

## Verification

`npm test`, `npm run typecheck` in both; `npm run build` in frontend
(`dist/.htaccess` present); worker tests; `uv sync` in `backend/worker`.
