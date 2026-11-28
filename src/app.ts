import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { detectKey } from '../shared/key.ts';
import type { Key, NotesFile, SongMeta, SongSource } from '../shared/types.ts';

export type ProcessSong = (
  job: { id: string; dir: string; source: SongSource; uploadPath?: string },
  setStatus: (s: 'downloading' | 'transcribing') => void,
  /** aborted when the song is deleted while its job is in flight */
  signal: AbortSignal,
) => Promise<{ title?: string; notes: NotesFile }>;

/** Largest source accepted, whether uploaded or downloaded. */
export const MAX_SOURCE_BYTES = 500 * 1024 * 1024;

/** Furthest the player transposes, in semitones either way. */
const MAX_TRANSPOSE = 6;

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const ID_PATTERN = /^[0-9a-f-]{36}$/;
const UPLOAD_EXTENSION = /^\.[a-z0-9]{1,5}$/i;
const PRIVATE_IPV4 = /^(?:127\.0\.0\.1|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)$/;

/** A link to one video: never a playlist, channel or bare host. */
function isYoutubeUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.hostname === 'youtu.be') return /^\/[\w-]+\/?$/.test(url.pathname);
  if (!YOUTUBE_HOSTS.has(url.hostname)) return false;
  if (url.pathname === '/watch') return Boolean(url.searchParams.get('v'));
  return /^\/(?:shorts|live)\/[\w-]+\/?$/.test(url.pathname);
}

/** The title a song carries until the pipeline finds a better one. */
const placeholderTitle = (source: SongSource) => (source.kind === 'youtube' ? source.url : source.filename);

/** This machine or the home network: localhost, loopback, a private IPv4 address or an mDNS name. */
function isLocalHost(host: URL): boolean {
  const { hostname } = host;
  return hostname === 'localhost' || hostname === '[::1]' || hostname.endsWith('.local') || PRIVATE_IPV4.test(hostname);
}

/** Blocks DNS rebinding (a foreign name resolving here) and cross-site writes from a page on another origin. */
const guardApi: express.RequestHandler = (req, res, next) => {
  const { host, origin } = req.headers;
  const hostUrl = host && URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined;
  // host and port must both match; parsing the Host under the Origin's scheme drops that scheme's default port
  const sameOrigin = (value: string) =>
    URL.canParse(value) && URL.canParse(`${new URL(value).protocol}//${host}`) &&
    new URL(value).host === new URL(`${new URL(value).protocol}//${host}`).host;
  const crossOrigin = req.method !== 'GET' && origin !== undefined && !sameOrigin(origin);
  if (!hostUrl || !isLocalHost(hostUrl) || crossOrigin) {
    res.status(403).json({ error: 'forbidden host or origin' });
    return;
  }
  next();
};

function isKey(value: unknown): value is Key {
  if (typeof value !== 'object' || value === null) return false;
  const { tonic, mode } = value as Record<string, unknown>;
  return Number.isInteger(tonic) && (tonic as number) >= 0 && (tonic as number) <= 11 && (mode === 'major' || mode === 'minor');
}

export function createApp(opts: {
  dataDir: string;
  processSong: ProcessSong;
  webDist?: string;
  maxUploadBytes?: number;
}): express.Express {
  const songsDir = path.join(opts.dataDir, 'songs');
  fs.mkdirSync(songsDir, { recursive: true });

  const songDir = (id: string) => path.join(songsDir, id);
  const metaPath = (id: string) => path.join(songDir(id), 'meta.json');

  /** A song whose meta.json is missing or damaged does not exist as far as the API is concerned. */
  function readMeta(id: string): SongMeta | undefined {
    if (!ID_PATTERN.test(id)) return undefined;
    try {
      const meta: SongMeta = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
      return meta?.id === id && typeof meta.createdAt === 'string' ? meta : undefined;
    } catch {
      return undefined;
    }
  }

  /** Written beside meta.json and renamed over it, so a crash never leaves half a file. */
  function writeMeta(meta: SongMeta): void {
    const temp = `${metaPath(meta.id)}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(meta, null, 2));
    fs.renameSync(temp, metaPath(meta.id));
  }

  /** Read-modify-write in one synchronous step; a song deleted meanwhile stays deleted. */
  function updateMeta(id: string, change: (meta: SongMeta) => void): SongMeta | undefined {
    const meta = readMeta(id);
    if (!meta) return undefined;
    change(meta);
    writeMeta(meta);
    return meta;
  }

  function listMetas(): SongMeta[] {
    return fs
      .readdirSync(songsDir)
      .map(readMeta)
      .filter((meta) => meta !== undefined)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Marks the song as failed and drops whatever the job left behind, so no partial audio is served. */
  function failSong(id: string, error: string): void {
    const failed = updateMeta(id, (m) => {
      m.status = 'error';
      m.error = error;
    });
    if (!failed) return;
    for (const name of fs.readdirSync(songDir(id))) {
      if (name !== 'meta.json') fs.rmSync(path.join(songDir(id), name), { recursive: true, force: true });
    }
  }

  for (const meta of listMetas()) {
    if (meta.status !== 'ready' && meta.status !== 'error') failSong(meta.id, 'interrupted');
  }

  /** One controller per song whose job is queued or running. */
  const inFlight = new Map<string, AbortController>();

  async function runJob(job: Parameters<ProcessSong>[0], signal: AbortSignal): Promise<void> {
    try {
      if (!readMeta(job.id)) return;
      const result = await opts.processSong(
        job,
        (status) => {
          updateMeta(job.id, (m) => {
            m.status = status;
          });
        },
        signal,
      );
      if (!readMeta(job.id)) return;
      fs.writeFileSync(path.join(job.dir, 'notes.json'), JSON.stringify(result.notes));
      updateMeta(job.id, (m) => {
        // a rename made while processing wins over the pipeline's title
        if (result.title && m.title === placeholderTitle(job.source)) m.title = result.title;
        m.duration = result.notes.duration;
        m.detectedKey = detectKey(result.notes.notes);
        m.status = 'ready';
      });
    } catch (err) {
      failSong(job.id, err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.delete(job.id);
      // a deleted song's job may have written into its directory again
      if (!readMeta(job.id)) fs.rmSync(job.dir, { recursive: true, force: true });
    }
  }

  let queue = Promise.resolve();
  /** createdAt doubles as the sort key, so it must be strictly increasing. */
  let lastCreated = 0;

  const uploadsDir = path.join(opts.dataDir, 'uploads');
  // anything still here was orphaned by a crash mid-upload
  fs.rmSync(uploadsDir, { recursive: true, force: true });
  const upload = multer({
    dest: uploadsDir,
    defParamCharset: 'utf8',
    limits: { fileSize: opts.maxUploadBytes ?? MAX_SOURCE_BYTES, files: 1 },
  });

  const app = express();
  app.use('/api', guardApi);
  app.use(express.json());

  app.param('id', (req, res, next, id: string) => {
    const meta = readMeta(id);
    if (!meta) {
      res.status(404).json({ error: 'song not found' });
      return;
    }
    res.locals.meta = meta;
    next();
  });

  app.post('/api/songs', upload.single('file'), (req, res) => {
    let source: SongSource;
    if (req.file) {
      source = { kind: 'upload', filename: req.file.originalname };
    } else if (isYoutubeUrl(req.body?.url)) {
      source = { kind: 'youtube', url: req.body.url };
    } else {
      res.status(400).json({ error: 'send a YouTube url or an audio/video file' });
      return;
    }

    const id = randomUUID();
    const dir = songDir(id);
    fs.mkdirSync(dir);
    let uploadPath: string | undefined;
    if (req.file) {
      const extension = path.extname(req.file.originalname);
      uploadPath = path.join(dir, `upload${UPLOAD_EXTENSION.test(extension) ? extension : ''}`);
      fs.renameSync(req.file.path, uploadPath);
    }

    lastCreated = Math.max(Date.now(), lastCreated + 1);
    const meta: SongMeta = {
      id,
      title: placeholderTitle(source),
      source,
      status: 'queued',
      createdAt: new Date(lastCreated).toISOString(),
    };
    writeMeta(meta);
    const controller = new AbortController();
    inFlight.set(id, controller);
    queue = queue
      .then(() => runJob({ id, dir, source, uploadPath }, controller.signal))
      .catch((err) => console.error(`job for song ${id} failed outside the pipeline:`, err));
    res.status(201).json(meta);
  });

  app.get('/api/songs', (_req, res) => {
    res.json(listMetas());
  });

  app.get('/api/songs/:id', (_req, res) => {
    res.json(res.locals.meta);
  });

  app.get('/api/songs/:id/notes', (req, res) => {
    if (res.locals.meta.status !== 'ready') {
      res.status(409).json({ error: 'song is not ready' });
      return;
    }
    res.sendFile('notes.json', { root: songDir(req.params.id) });
  });

  app.get('/api/songs/:id/audio', (req, res) => {
    const dir = songDir(req.params.id);
    if (!fs.existsSync(path.join(dir, 'audio.m4a'))) {
      res.status(404).json({ error: 'audio not found' });
      return;
    }
    res.sendFile('audio.m4a', { root: dir });
  });

  app.patch('/api/songs/:id', (req, res) => {
    const { title, keyOverride, transpose } = req.body ?? {};
    const titleOk = title === undefined || (typeof title === 'string' && title.trim() !== '');
    const keyOk = keyOverride === undefined || keyOverride === null || isKey(keyOverride);
    const transposeOk = transpose === undefined || (Number.isInteger(transpose) && Math.abs(transpose) <= MAX_TRANSPOSE);
    if (!titleOk || !keyOk || !transposeOk || (title === undefined && keyOverride === undefined && transpose === undefined)) {
      res.status(400).json({
        error: `expected a non-empty title, a keyOverride (key or null) and/or a transpose (integer from -${MAX_TRANSPOSE} to ${MAX_TRANSPOSE})`,
      });
      return;
    }
    const meta = updateMeta(req.params.id, (m) => {
      if (title !== undefined) m.title = title;
      if (keyOverride === null) delete m.keyOverride;
      else if (keyOverride !== undefined) m.keyOverride = { tonic: keyOverride.tonic, mode: keyOverride.mode };
      if (transpose === 0) delete m.transpose;
      else if (transpose !== undefined) m.transpose = transpose;
    });
    res.json(meta);
  });

  app.delete('/api/songs/:id', (req, res) => {
    inFlight.get(req.params.id)?.abort();
    fs.rmSync(songDir(req.params.id), { recursive: true, force: true });
    res.status(204).end();
  });

  const webDist = opts.webDist;
  if (webDist && fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile('index.html', { root: webDist });
    });
  }

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    let status = err.status ?? 500;
    if (err instanceof multer.MulterError) status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    res.status(status).json({ error: err.message });
  });

  return app;
}
