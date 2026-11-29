import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { MUSICXML_TYPE, UPLOAD_LIMIT } from './sheets.ts';
import { createClock, isSongId, writeAtomic, writeJson } from './songs.ts';

const KINDS = ['pdf', 'picture', 'musicxml', 'mxl', 'midi'] as const;
const DIRECTIONS = ['nearest', 'up', 'down'];
const SCORE_FILE = 'score.musicxml';
/** Largest `settings` kept, as JSON. */
const MAX_SETTINGS_BYTES = 16 * 1024;
/** Largest body of the routes that take no score. */
const SMALL_LIMIT = '64kb';

/** The transposer's settings, stored as they come once their shape is checked; only the frontend reads them. */
type Settings = Record<string, unknown>;

interface Upload {
  id: string;
  title: string;
  /** the uploaded file's name; a later upload with the same name replaces this one */
  fileName: string;
  /** what the file was before it was read into MusicXML */
  kind: (typeof KINDS)[number];
  /** when the sheet was last uploaded, ISO */
  createdAt: string;
  settings: Settings;
}

const isFilled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const isKind = (value: unknown): value is Upload['kind'] => KINDS.some((kind) => kind === value);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A key as the transposer writes it. */
const isKey = (value: unknown) =>
  isObject(value) && typeof value.fifths === 'number' && (value.mode === 'major' || value.mode === 'minor');

/** The parts the frontend reads must be right, or one bad record would break the list page or its transposer. */
function isSettings(value: unknown): value is Settings {
  if (!isObject(value)) return false;
  const { from, to, direction, octaves, shown, clefs } = value;
  const keysOk = (from === undefined || isKey(from)) && isKey(to);
  const moveOk = DIRECTIONS.includes(direction as string) && Number.isInteger(octaves);
  const shownOk = Array.isArray(shown) && shown.every((id) => typeof id === 'string');
  return keysOk && moveOk && shownOk && isObject(clefs) && Buffer.byteLength(JSON.stringify(value)) < MAX_SETTINGS_BYTES;
}

const SETTINGS_SHAPE = `an object under ${MAX_SETTINGS_BYTES / 1024} KB with a \`to\` key, a \`direction\` (${DIRECTIONS.join(', ')}), whole \`octaves\`, \`shown\` part ids, \`clefs\` and maybe a \`from\` key`;

/** The `/api/library` routes: the uploaded sheets, one directory each under `<dataDir>/library`. */
export function createUploads(opts: { dataDir: string }): express.Router {
  const libraryDir = path.join(opts.dataDir, 'library');
  fs.mkdirSync(libraryDir, { recursive: true });

  const dir = (id: string) => path.join(libraryDir, id);
  const metaPath = (id: string) => path.join(dir(id), 'meta.json');

  /** An upload whose meta.json is missing or damaged does not exist as far as the API is concerned. */
  function read(id: string): Upload | undefined {
    try {
      const meta: Upload = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
      return meta?.id === id && typeof meta.createdAt === 'string' ? meta : undefined;
    } catch {
      return undefined;
    }
  }

  const write = (meta: Upload) => writeJson(metaPath(meta.id), meta);

  /** Newest first. */
  function list(): Upload[] {
    return fs
      .readdirSync(libraryDir)
      .map(read)
      .filter((meta) => meta !== undefined)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  const now = createClock();

  const router = express.Router();

  router.param('id', (_req, res, next, id: string) => {
    if (!isSongId(id)) {
      res.status(400).json({ error: 'invalid sheet id' });
      return;
    }
    const meta = read(id);
    if (!meta) {
      res.status(404).json({ error: 'sheet not found' });
      return;
    }
    res.locals.meta = meta;
    next();
  });

  router.post('/library', express.json({ limit: UPLOAD_LIMIT }), (req, res) => {
    const { fileName, kind, musicXml, settings } = req.body ?? {};
    if (!isFilled(fileName) || !isKind(kind) || !isFilled(musicXml) || !isSettings(settings) || !isFilled(settings.title)) {
      res.status(400).json({
        error: `expected a fileName, a kind (${KINDS.join(', ')}), the musicXml and settings (${SETTINGS_SHAPE}) with a title, all non-empty`,
      });
      return;
    }
    const replaced = list().find((meta) => meta.fileName === fileName);
    const id = replaced?.id ?? randomUUID();
    const meta: Upload = { id, title: settings.title, fileName, kind, createdAt: now(), settings };
    try {
      fs.mkdirSync(dir(id), { recursive: true });
      writeAtomic(path.join(dir(id), SCORE_FILE), musicXml);
      write(meta);
    } catch (err) {
      // a new upload that could not be written whole is not kept in part; a replaced one keeps what it had
      if (!replaced) fs.rmSync(dir(id), { recursive: true, force: true });
      throw err;
    }
    res.status(replaced ? 200 : 201).json(meta);
  });

  router.get('/library', (_req, res) => {
    res.json(list());
  });

  router.get('/library/:id', (_req, res) => {
    res.json(res.locals.meta);
  });

  router.get('/library/:id/score', (req, res) => {
    res.type(MUSICXML_TYPE).sendFile(SCORE_FILE, { root: dir(req.params.id) });
  });

  router.patch('/library/:id', express.json({ limit: SMALL_LIMIT }), (req, res) => {
    const { title, settings } = req.body ?? {};
    const titleOk = title === undefined || isFilled(title);
    const settingsOk = settings === undefined || isSettings(settings);
    if (!titleOk || !settingsOk || (title === undefined && settings === undefined)) {
      res.status(400).json({
        error: `expected a non-empty title and/or settings (${SETTINGS_SHAPE})`,
      });
      return;
    }
    const meta: Upload = res.locals.meta;
    if (settings !== undefined) {
      meta.settings = settings;
      if (isFilled(settings.title)) meta.title = settings.title;
    }
    if (title !== undefined) meta.title = title;
    // the transposer's title field lives in the settings, so the two are kept the same
    meta.settings.title = meta.title;
    write(meta);
    res.json(meta);
  });

  router.delete('/library/:id', (req, res) => {
    fs.rmSync(dir(req.params.id), { recursive: true, force: true });
    res.status(204).end();
  });

  return router;
}
