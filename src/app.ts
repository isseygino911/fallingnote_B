import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import express from 'express';

/** Writes `score.musicxml` and `timemap.json` into `dir`; rejecting marks the sheet as failed. */
export type MakeScore = (
  songId: string,
  dir: string,
  /** aborted when the sheet is deleted while its job is in flight */
  signal: AbortSignal,
  /** semitones to shift every note by */
  transpose: number,
) => Promise<void>;

/** Resolves to MusicXML text. */
export type Convert = (kind: ConvertKind, input: string, signal: AbortSignal) => Promise<string>;
export type ConvertKind = 'midi' | 'scan' | 'mxl';

interface Sheet {
  status: 'queued' | 'processing' | 'ready' | 'failed';
  /** the main API's title for the song */
  title: string;
  /** the main player's transpose the score is written in, in semitones; absent means 0 */
  transpose?: number;
  /** set when status is 'failed' */
  error?: string;
}

/** What a sheet takes from the main API's song. */
type Song = Pick<Sheet, 'title' | 'transpose'>;

const MUSICXML_TYPE = 'application/vnd.recordare.musicxml+xml';
/** ms the main API gets to answer with a song's meta or notes */
export const MAIN_API_TIMEOUT = 10_000;
const AUDIO_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
const UPLOAD_LIMIT = '50mb';
const CONVERT_KINDS: Record<string, ConvertKind> = {
  '.mid': 'midi',
  '.midi': 'midi',
  '.pdf': 'scan',
  '.png': 'scan',
  '.jpg': 'scan',
  '.jpeg': 'scan',
  '.mxl': 'mxl',
};
const ID_PATTERN = /^[0-9a-f-]{36}$/;
const PRIVATE_IPV4 = /^(?:127\.0\.0\.1|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)$/;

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

export function createApp(opts: {
  dataDir: string;
  /** the main backend's base URL, without a trailing slash */
  mainApi: string;
  webDist?: string;
  makeScore: MakeScore;
  convert: Convert;
}): express.Express {
  const sheetsDir = path.join(opts.dataDir, 'sheets');
  fs.mkdirSync(sheetsDir, { recursive: true });

  const uploadsDir = path.join(opts.dataDir, 'uploads');
  // uploads belong to requests, which a restart has ended
  fs.rmSync(uploadsDir, { recursive: true, force: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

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

  /** Written beside meta.json and renamed over it, so a crash never leaves half a file. */
  function writeMeta(id: string, meta: Sheet): void {
    const temp = `${metaPath(id)}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(meta, null, 2));
    fs.renameSync(temp, metaPath(id));
  }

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

  /** One controller per sheet whose job is queued or running; DELETE aborts it and takes it out. */
  const inFlight = new Map<string, AbortController>();

  async function runJob(id: string, song: Song, signal: AbortSignal): Promise<void> {
    try {
      if (signal.aborted) return;
      writeMeta(id, { ...song, status: 'processing' });
      await opts.makeScore(id, sheetDir(id), signal, song.transpose ?? 0);
      if (!signal.aborted) writeMeta(id, { ...song, status: 'ready' });
    } catch (err) {
      if (!signal.aborted) failSheet(id, song, err instanceof Error ? err.message : String(err));
    } finally {
      // a cancelled job may have written into its directory again, which by now may belong to a newer job
      if (signal.aborted) dropLeftovers(id);
      else inFlight.delete(id);
    }
  }

  let queue = Promise.resolve();

  /** Asks the main API; when it cannot be reached the client gets a 502. */
  async function fetchMain(route: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(opts.mainApi + route, init);
    } catch (err) {
      throw Object.assign(new Error('the main API cannot be reached', { cause: err }), { status: 502 });
    }
  }

  const app = express();
  app.use('/api', guardApi);

  app.param('songId', (_req, res, next, id: string) => {
    if (!ID_PATTERN.test(id)) {
      res.status(400).json({ error: 'invalid song id' });
      return;
    }
    next();
  });

  app.post('/api/sheets/:songId', async (req, res) => {
    const id = req.params.songId;
    const song = await fetchMain(`/api/songs/${id}`, { signal: AbortSignal.timeout(MAIN_API_TIMEOUT) });
    if (!song.ok) {
      if (song.status === 404) res.status(404).json({ error: 'song not found' });
      else res.status(502).json({ error: `the main API answered ${song.status}` });
      return;
    }
    const body = (await song.json().catch(() => null)) as { title?: unknown; transpose?: unknown } | null;
    const title = body?.title;
    if (typeof title !== 'string') {
      res.status(502).json({ error: 'the main API sent no song title' });
      return;
    }
    const wanted: Song = { title, transpose: Number.isInteger(body?.transpose) ? (body?.transpose as number) : undefined };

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

  app.post('/api/convert', convertKind, express.raw({ type: () => true, limit: UPLOAD_LIMIT }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'empty file' });
      return;
    }
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const upload = path.join(uploadsDir, randomUUID() + path.extname(String(req.query.name)).toLowerCase());
    try {
      await fs.promises.writeFile(upload, req.body);
      // a job whose client has left while it waited in the queue is skipped
      const job = queue.then(() => (gone.signal.aborted ? undefined : opts.convert(res.locals.kind, upload, gone.signal)));
      queue = job.then(() => undefined, () => undefined);
      const musicXml = await job;
      if (musicXml !== undefined) res.type(MUSICXML_TYPE).send(musicXml);
    } catch (err) {
      const { message, status } = err as Error & { status?: number };
      res.status(status === 422 ? 422 : 500).json({ error: message });
    } finally {
      fs.rmSync(upload, { force: true });
    }
  });

  app.get('/api/sheets/:songId', (req, res) => {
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
  app.get('/api/sheets/:songId/score', sendReady('score.musicxml', MUSICXML_TYPE));
  app.get('/api/sheets/:songId/timemap', sendReady('timemap.json', 'application/json'));

  app.get('/api/sheets/:songId/audio', async (req, res) => {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const { range } = req.headers;
    const upstream = await fetchMain(`/api/songs/${req.params.songId}/audio`, {
      headers: range ? { range } : {},
      signal: gone.signal,
    });
    res.status(upstream.status);
    for (const name of AUDIO_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    if (!upstream.body) {
      res.end();
      return;
    }
    // the headers are sent, so a stream cut short on either side can only end the response
    await pipeline(Readable.fromWeb(upstream.body as ReadableStream), res).catch(() => undefined);
  });

  app.delete('/api/sheets/:songId', (req, res) => {
    const id = req.params.songId;
    inFlight.get(id)?.abort();
    inFlight.delete(id);
    fs.rmSync(sheetDir(id), { recursive: true, force: true });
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
    res.status(err.status ?? 500).json({ error: err.message });
  });

  return app;
}
