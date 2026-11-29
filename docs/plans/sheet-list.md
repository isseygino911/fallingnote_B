# Sheet list: audio sheets and saved uploads

## Context
Song sheets are cached on disk (`data/sheets/<songId>/`), but there is no page that lists them. Uploads on the transpose page (PDF, picture, MusicXML, MXL, MIDI) are converted and then thrown away.

The user wants a **Sheets** page with two sections:
1. **With audio**: sheets made from songs.
2. **Without audio**: uploads, which are now saved automatically.

Data was already cleared, and `data/` is already git-ignored, so nothing more is needed there.

Decisions settled with the user:
- Uploads are saved automatically once they read successfully.
- An upload with the **same file name replaces** the earlier entry. That resets its saved settings.
- The audio section lists **only sheets that are made** (status `ready`).
- **Sheets** is a new main-menu tab at `/sheets`, giving Songs · Sheets · Transpose a sheet.
- A saved upload reopens in the transposer with its **last title, key, direction, octaves, parts and clefs**, saved as they change.
- Row actions:
  - **Delete** for both kinds. For an audio sheet this deletes only the sheet; the song stays.
  - **Rename** for uploads only. Audio sheets take their song's title.
  - **Download PDF** for both.
- Rows are ordered newest first and show title · key · **date and time** made, plus the file type for uploads.

## Backend (`backend/`)
New module **`src/uploads.ts`** (the uploaded-sheet store and its routes), mounted in `app.ts`:
- Storage is **`data/library/<uuid>/`**:
  - `meta.json` holds `{ id, title, fileName, kind, createdAt, settings }`.
  - `score.musicxml` holds the sheet as it was read.
  - `data/uploads/` is not used for this: it is the temporary body folder and is emptied on start.
  - Meta is written atomically, the same tmp-and-rename way `sheets.ts` does it.
- `POST /api/library` takes JSON `{ fileName, kind, musicXml, settings }`:
  - `kind` is one of `pdf`, `picture`, `musicxml`, `mxl` or `midi`.
  - The body can be up to 50 MB.
  - The title is taken from `settings.title`.
  - If an entry with the same `fileName` exists, it is replaced: same id, new content and settings, `createdAt` set to now.
  - Returns the meta (201 for a new entry, 200 for a replacement).
  - 400 if a field is missing or empty.
- `GET /api/library/:id/score` returns the MusicXML.
- `PATCH /api/library/:id` takes `{ title?, settings? }`:
  - `title` must be non-empty.
  - `settings` is a JSON object under 16 KB, stored as it comes. Only the frontend reads it.
  - Returns the meta.
- `DELETE /api/library/:id` returns 204.
- `GET /api/sheets` (new, in `sheets.ts`):
  - Lists the ready audio sheets, newest first.
  - Each item is `{ songId, title, transpose, key, madeAt }`, where `key` is the song's `keyOverride ?? detectedKey`, from `songs.read`.
- `sheets.ts`: when a sheet turns ready, write `madeAt` (ISO) into its meta.
- The UUID check on ids follows the same pattern as `isSongId`.
- `GET /api/library` returns the uploads, newest first.

Conversion (`/api/convert`) stays stateless. The **frontend** saves the MusicXML it ends up with. That gives one save path for every kind, including MusicXML, which the browser reads itself.

## Frontend (`frontend/src/`)
- **`api/library.ts`**: `listUploads`, `getUpload`, `saveUpload`, `getUploadScore`, `updateUpload`, `deleteUpload`.
- `GET /api/library/:id` returns one upload's meta (backend).
- **`api/sheets.ts`**: add `listSheets()`.
- **`routes.ts`**:
  - `SHEETS_PATH = '/sheets'`;
  - `uploadPath(id)` = `/sheets/<id>`;
  - pages `'sheets'` and `'upload'`;
  - tests added in `routes.test.ts`.
- **`AppNav.tsx`, `App.tsx`**: add the Sheets tab and route `/sheets/<id>` to the transposer for that upload.
- **`transpose/arrange.ts`** (new, pure): `arrange(musicXml, settings) → { source, interval, fileTitle }`.
  - It holds the logic now inline in `Transposer.tsx`: withParts → withClefs → withTitle, plus `transposeInterval`.
  - The Transposer and the list's Download PDF both use it, so the logic isn't repeated.
  - `TransposeSettings` = `{ title, to: Key, direction, octaves, shown: string[], clefs }`.
  - Unit tests go in `arrange.test.ts`.
- **`transpose/Transposer.tsx`**:
  - New props: `initialSettings?` and `onSettingsChange(settings)`, called debounced (the existing 400 ms).
  - It uses `arrange`.
- **`transpose/Transpose.tsx`**:
  - After a successful read it calls `saveUpload({ fileName, kind, musicXml, settings })`, with the starting settings from `arrange.ts`'s `initialSettings(musicXml, title)`. Then it navigates to `/sheets/<id>`.
  - The file name is the original name, or `<first picture>.pdf` for pictures.
  - If saving fails, it still opens the transposer and shows a notice that the sheet wasn't saved.
- **`library/SheetList.tsx`**, a new page with two sections, "With audio" and "Without audio":
  - Empty states.
  - Rows show title · key · `date time` (local, e.g. "29 Nov 2026, 19:42") · file type for uploads.
  - The row menu reuses the existing `Menu.tsx` pattern from `SongRow.tsx`.
  - Audio row: click opens `sheetPath(songId)`; Download PDF does `getScore` + `downloadPdf`; Delete does `deleteSheet`.
  - Upload row: click opens `/sheets/<id>`; Rename; Delete; Download PDF does `getUploadScore` + `arrange` + `downloadPdf`.
  - Key labels:
    - audio rows use `transposedKeyLabel(key, transpose)`;
    - upload rows use `keyName(settings.to)`. The settings are always present, since the save sends the starting settings with the key read from the MusicXML.
- **`transpose/UploadSheet.tsx`** (new): loads one upload (`getUploadScore` + meta) and renders the `Transposer` with saved settings. Settings changes go to `updateUpload`.
- Styles go in `styles.css`, following the `.songs` list rules.

## Team (sandbox rules, one owner per file)
| Name | Role | Model | Owns |
|---|---|---|---|
| `list-tester` | qa-test | Sonnet | `backend/test/library.test.ts`, the `sheets.test.ts` additions, `frontend/src/transpose/arrange.test.ts`, `routes.test.ts` additions |
| `list-back` | team-builder | Fable 5.2 | `backend/src/uploads.ts`, `sheets.ts`, `app.ts`, `README.md` API table |
| `list-front` | team-builder | Fable 5.2 | every frontend file above |

Then `list-reviewer` (code-review, Sonnet, read-only) reviews once both builders are done. Teammates shut down as they finish.

## Verification
- In `backend/`: `npm test`, `npm run test:worker`, `npm run typecheck`.
- In `frontend/`: `npm test`, `npm run typecheck`, `npm run build`. I re-run all of these myself.
- End to end in the browser (verify-app):
  - make a song's sheet, and check it appears under With audio with date and time;
  - upload a MIDI and a MusicXML, and check both appear under Without audio;
  - change the key, reopen, and check the key is kept;
  - upload the same file again, and check it replaces the entry;
  - check rename, delete, and Download PDF from the list for both kinds.
- No commit.
