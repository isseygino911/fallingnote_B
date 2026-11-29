import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { NOTES_FILE, isSongId, writeJson } from './songs.ts';
import type { SongStore } from './songs.ts';
import { eachPercent } from './worker.ts';

/** Called with how far a job is, 0–1. */
type OnProgress = (progress: number) => void;

/** Writes `score.musicxml` and `timemap.json` into `dir`; rejecting marks the sheet as failed. */
export type MakeScore = (
  job: {
    dir: string;
    /** the song's transcription */
    notesPath: string;
    title: string;
    /** semitones to shift every note by */
    transpose: number;
  },
  /** aborted when the sheet is deleted while its job is in flight */
  signal: AbortSignal,
  onProgress: OnProgress,
) => Promise<void>;

/** Resolves to MusicXML text. */
export type Convert = (kind: ConvertKind, input: string, signal: AbortSignal, onProgress: OnProgress) => Promise<string>;
export type ConvertKind = 'midi' | 'scan' | 'mxl';

interface Sheet {
  status: 'queued' | 'processing' | 'ready' | 'failed';
  /** how far the job is, 0–1; set while status is 'processing' */
  progress?: number;
  /** the song's title */
  title: string;
  /** the player's transpose the score is written in, in semitones; absent means 0 */
  transpose?: number;
  /** set when status is 'failed' */
  error?: string;
  /** when the score was finished, ISO; set when status is 'ready' */
  madeAt?: string;
}

/** What a sheet takes from its song. */
type Song = Pick<Sheet, 'title' | 'transpose'>;

export const MUSICXML_TYPE = 'application/vnd.recordare.musicxml+xml';
const NDJSON_TYPE = 'application/x-ndjson';
export const UPLOAD_LIMIT = '50mb';
const CONVERT_KINDS: Record<string, ConvertKind> = {
  '.mid': 'midi',
  '.midi': 'midi',
  '.pdf': 'scan',
  '.png': 'scan',
  '.jpg': 'scan',
  '.jpeg': 'scan',
  '.mxl': 'mxl',
};

/** The `/api` routes for scores and conversions, and `remove`, which drops a song's sheet together with its job. */
export function createSheets(opts: {
  dataDir: string;
  /** an existing directory for request bodies, emptied on every start */
  uploadsDir: string;
  songs: SongStore;
  makeScore: MakeScore;
  convert: Convert;
}): { router: express.Router; remove: (id: string) => void } {
  const { songs, uploadsDir } = opts;
  const sheetsDir = path.join(opts.dataDir, 'sheets');
  fs.mkdirSync(sheetsDir, { recursive: true });

  const sheetDir = (id: string) => path.join(sheetsDir, id);
  const metaPath = (id: string) => path.join(sheetDir(id), 'meta.json');

  /** A sheet whose meta.json is missing or damaged does not exist as far as the API is concerned. */
  function readMeta(id: string): Sheet | undefined {
    try {
      const meta: Sheet = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
      return typeof meta?.status === 'string' ? meta : undefined;
    } catch {
      return undefined;
    }
  }

  const writeMeta = (id: string, meta: Sheet) => writeJson(metaPath(id), meta);

  /** Drops what a failed or cancelled job left behind; a deleted sheet keeps nothing, not even its directory. */
  function dropLeftovers(id: string): void {
    if (!readMeta(id)) {
      fs.rmSync(sheetDir(id), { recursive: true, force: true });
      return;
    }
    for (const name of fs.readdirSync(sheetDir(id))) {
      if (name !== 'meta.json') fs.rmSync(path.join(sheetDir(id), name), { recursive: true, force: true });
    }
  }

  function failSheet(id: string, { title, transpose }: Song, error: string): void {
    writeMeta(id, { status: 'failed', title, transpose, error });
    dropLeftovers(id);
  }

  for (const id of fs.readdirSync(sheetsDir)) {
    const meta = readMeta(id);
    if (meta && meta.status !== 'ready' && meta.status !== 'failed') failSheet(id, meta, 'interrupted');
  }

  /** One controller per sheet whose job is queued or running; removing the sheet aborts it and takes it out. */
  const inFlight = new Map<string, AbortController>();

  async function runJob(id: string, song: Song, signal: AbortSignal): Promise<void> {
    try {
      if (signal.aborted) return;
      writeMeta(id, { ...song, status: 'processing' });
      const current = songs.read(id);
      if (current?.status !== 'ready') throw new Error('the song is not ready');
      await opts.makeScore(
        {
          dir: sheetDir(id),
          notesPath: path.join(songs.dir(id), NOTES_FILE),
          title: current.title,
          transpose: song.transpose ?? 0,
        },
        signal,
        // meta.json is rewritten once per percent, and never for a deleted sheet
        eachPercent((progress) => {
          if (!signal.aborted) writeMeta(id, { ...song, status: 'processing', progress });
        }),
      );
      if (!signal.aborted) writeMeta(id, { ...song, status: 'ready', madeAt: new Date().toISOString() });
    } catch (err) {
      if (!signal.aborted) failSheet(id, song, err instanceof Error ? err.message : String(err));
    } finally {
      // a cancelled job may have written into its directory again, which by now may belong to a newer job
      if (signal.aborted) dropLeftovers(id);
      else inFlight.delete(id);
    }
  }

  let queue = Promise.resolve();

  function remove(id: string): void {
    inFlight.get(id)?.abort();
    inFlight.delete(id);
    fs.rmSync(sheetDir(id), { recursive: true, force: true });
  }

  const router = express.Router();

  router.param('songId', (_req, res, next, id: string) => {
    if (!isSongId(id)) {
      res.status(400).json({ error: 'invalid song id' });
      return;
    }
    next();
  });

  /** The ready sheets whose song still exists, newest first. */
  router.get('/sheets', (_req, res) => {
    const made = fs.readdirSync(sheetsDir).flatMap((songId) => {
      const meta = readMeta(songId);
      const song = songs.read(songId);
      if (meta?.status !== 'ready' || !song) return [];
      return {
        songId,
        title: song.title,
        transpose: meta.transpose ?? 0,
        key: song.keyOverride ?? song.detectedKey,
        // a sheet made before madeAt was written is dated by its meta file
        madeAt: meta.madeAt ?? fs.statSync(metaPath(songId)).mtime.toISOString(),
      };
    });
    res.json(made.sort((a, b) => b.madeAt.localeCompare(a.madeAt)));
  });

  router.post('/sheets/:songId', (req, res) => {
    const id = req.params.songId;
    const song = songs.read(id);
    if (!song) {
      res.status(404).json({ error: 'song not found' });
      return;
    }
    const wanted: Song = { title: song.title, transpose: song.transpose };

    const existing = readMeta(id);
    // a ready score in another key than the player's is remade
    const stale = existing?.status === 'ready' && (existing.transpose ?? 0) !== (wanted.transpose ?? 0);
    if (existing && existing.status !== 'failed' && !stale) {
      res.json(existing);
      return;
    }
    const meta: Sheet = { ...wanted, status: 'queued' };
    fs.mkdirSync(sheetDir(id), { recursive: true });
    writeMeta(id, meta);
    const controller = new AbortController();
    inFlight.set(id, controller);
    queue = queue
      .then(() => runJob(id, wanted, controller.signal))
      .catch((err) => console.error(`job for sheet ${id} failed outside the pipeline:`, err));
    res.status(202).json(meta);
  });

  /** The kind of file a `name` query names, by its extension; anything else is a 400. */
  const convertKind: express.RequestHandler = (req, res, next) => {
    const { name } = req.query;
    const kind = typeof name === 'string' ? CONVERT_KINDS[path.extname(name).toLowerCase()] : undefined;
    if (!kind) {
      res.status(400).json({ error: 'unsupported file type' });
      return;
    }
    res.locals.kind = kind;
    next();
  };

  router.post('/convert', convertKind, express.raw({ type: () => true, limit: UPLOAD_LIMIT }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'empty file' });
      return;
    }
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    // the answer is a stream of JSON lines: the progress, then the score or the error
    res.type(NDJSON_TYPE);
    const send = (line: object) => res.write(`${JSON.stringify(line)}\n`);
    const upload = path.join(uploadsDir, randomUUID() + path.extname(String(req.query.name)).toLowerCase());
    try {
      await fs.promises.writeFile(upload, req.body);
      const onProgress = eachPercent((progress) => send({ progress }));
      // a job whose client has left while it waited in the queue is skipped
      const job = queue.then(() =>
        gone.signal.aborted ? undefined : opts.convert(res.locals.kind, upload, gone.signal, onProgress),
      );
      queue = job.then(() => undefined, () => undefined);
      const musicXml = await job;
      if (musicXml !== undefined) send({ musicXml });
    } catch (err) {
      const { message, status } = err as Error & { status?: number };
      // the 200 is already sent, so the status travels in the line
      send({ error: message, status: status === 422 ? 422 : 500 });
    } finally {
      res.end();
      fs.rmSync(upload, { force: true });
    }
  });

  router.get('/sheets/:songId', (req, res) => {
    res.json(readMeta(req.params.songId) ?? { status: 'missing' });
  });

  /** Serves one of a ready sheet's files; until the sheet is ready the file may be half-written. */
  const sendReady = (file: string, type: string): express.RequestHandler<{ songId: string }> => (req, res) => {
    if (readMeta(req.params.songId)?.status !== 'ready') {
      res.status(404).json({ error: 'score not ready' });
      return;
    }
    res.type(type).sendFile(file, { root: sheetDir(req.params.songId) });
  };
  router.get('/sheets/:songId/score', sendReady('score.musicxml', MUSICXML_TYPE));
  router.get('/sheets/:songId/timemap', sendReady('timemap.json', 'application/json'));

  router.delete('/sheets/:songId', (req, res) => {
    remove(req.params.songId);
    res.status(204).end();
  });

  return { router, remove };
}
