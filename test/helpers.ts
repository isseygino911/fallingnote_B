// Contract details these tests pin down where docs/plans/sheet-music.md leaves them open:
//
// - `createApp({ dataDir, mainApi, makeScore, convert })` is exported from `../src/app.ts` (`convert` is
//   specified in docs/plans/transpose-sheet.md; convert.test.ts pins its details). `mainApi` is the
//   main backend's base URL without a trailing slash (e.g. `http://127.0.0.1:3001`).
// - `makeScore(songId, dir, signal, transpose): Promise<void>`. `transpose` is the song's saved transpose
//   in the main API (0 when it has none).
//   `dir` is `<dataDir>/sheets/<songId>` and already
//   exists when makeScore is called. makeScore writes `score.musicxml` and `timemap.json` into it;
//   resolving means the score is ready, rejecting means `failed` with the Error's message as `error`.
//   Its resolved value is ignored.
// - The status object's `title` is the main API's title for the song (the app reads it when it
//   checks that the song exists); it is present at least once the score is ready.
// - A job is `processing` from the moment makeScore is called, `queued` before that.
// - Every error response (400, 403, 404, 502) is JSON `{ error: <non-empty string> }`, as in backend/.
// - `DELETE` is 204 for any valid id, including one that has no score.
// - `/audio` passes the main API's 404 through for a song it does not have.
// - A deleted score leaves no files in `<dataDir>/sheets/<songId>` (the directory itself may or may
//   not remain), even if its cancelled job writes there afterwards.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.ts';

export type MakeScore = Parameters<typeof createApp>[0]['makeScore'];
export type Convert = Parameters<typeof createApp>[0]['convert'];
export type SheetStatus = 'missing' | 'queued' | 'processing' | 'ready' | 'failed';
export interface Sheet {
  status: SheetStatus;
  title?: string;
  transpose?: number;
  error?: string;
}

const POLL_INTERVAL_MS = 10;
const POLL_TIMEOUT_MS = 2000;
const PENDING: SheetStatus[] = ['queued', 'processing'];

export const SONG_TITLE = 'Clair de Lune';
export const MUSICXML_TYPE = 'application/vnd.recordare.musicxml+xml';
export const AUDIO_TYPE = 'audio/mp4';
export const AUDIO_BYTES = Uint8Array.from({ length: 64 }, (_, i) => i);
export const SCORE_XML =
  '<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="4.0"><work><work-title>Clair de Lune</work-title></work></score-partwise>\n';
export const TIMEMAP: [number, number][] = [
  [0, 0.5],
  [1, 1.25],
  [2.5, 2],
  [4, 3.75],
];
export const BAD_IDS = [
  'no-such-song',
  '123',
  `${randomUUID()}x`,
  randomUUID().slice(0, -1),
  '..%2F..%2Fetc%2Fpasswd',
  `..%2Fsheets%2F${randomUUID()}`,
];

/** What the fake main API serves at /notes: enough of a NotesFile for a pipeline to read. */
const MAIN_NOTES = {
  version: 1,
  duration: 4,
  notes: [
    { t: 0.5, d: 0.5, p: 60, v: 0.8 },
    { t: 1.25, d: 0.5, p: 64, v: 0.8 },
  ],
  pedals: [],
};

/** The tail of a fake makeScore: writes the two files the real pipeline leaves behind. */
export async function writeScore(dir: string, xml: string = SCORE_XML, timemap: [number, number][] = TIMEMAP): Promise<void> {
  await writeFile(join(dir, 'score.musicxml'), xml);
  await writeFile(join(dir, 'timemap.json'), JSON.stringify(timemap));
}

export const instantMakeScore: MakeScore = (_songId, dir) => writeScore(dir);

/** The default fake `convert`: no Java or Python runs, the same MusicXML comes back for any input. */
export const instantConvert: Convert = async () => SCORE_XML;

export async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(POLL_INTERVAL_MS);
  }
}

export async function request(base: string, path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path, init);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

export const sheetPath = (songId: string) => `/api/sheets/${songId}`;

export function postSheet(base: string, songId: string) {
  return request(base, sheetPath(songId), { method: 'POST' });
}

export function deleteSheet(base: string, songId: string) {
  return request(base, sheetPath(songId), { method: 'DELETE' });
}

export async function getSheet(base: string, songId: string): Promise<Sheet> {
  const res = await request(base, sheetPath(songId));
  assert.equal(res.status, 200);
  return res.body;
}

export function assertError(res: { status: number; body: any }, status: number): void {
  assert.equal(res.status, status);
  assert.equal(typeof res.body?.error, 'string');
  assert.notEqual(res.body.error, '');
}

/** Asserts that neither the score nor the timemap is served for the song. */
export async function assertNoScore(base: string, songId: string): Promise<void> {
  assertError(await request(base, `${sheetPath(songId)}/score`), 404);
  assertError(await request(base, `${sheetPath(songId)}/timemap`), 404);
}

/** Polls the sheet until it reaches one of the given statuses and returns its status object. */
export async function waitForStatus(base: string, songId: string, ...statuses: SheetStatus[]): Promise<Sheet> {
  let sheet: Sheet | undefined;
  await until(async () => {
    sheet = await getSheet(base, songId);
    return statuses.includes(sheet.status);
  }, `sheet ${songId} to become ${statuses.join(' or ')}`);
  return sheet!;
}

/** Requests a score and waits for the fake makeScore to finish it. */
export async function addReadySheet(base: string, songId: string): Promise<Sheet> {
  assert.equal((await postSheet(base, songId)).status, 202);
  const settled = await waitForStatus(base, songId, 'ready', 'failed');
  assert.equal(settled.status, 'ready');
  return settled;
}

/** The files cached for a song; a directory that does not exist holds nothing. */
export async function cachedFiles(dataDir: string, songId: string): Promise<string[]> {
  try {
    return await readdir(join(dataDir, 'sheets', songId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

function sendJsonResponse(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Serves AUDIO_BYTES the way the main backend's sendFile does: whole, or one `bytes=a-b` range. */
function serveAudio(req: IncomingMessage, res: ServerResponse): void {
  const headers = { 'content-type': AUDIO_TYPE, 'accept-ranges': 'bytes' };
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  if (!range) {
    res.writeHead(200, { ...headers, 'content-length': AUDIO_BYTES.length });
    res.end(AUDIO_BYTES);
    return;
  }
  const last = AUDIO_BYTES.length - 1;
  const start = Number(range[1]);
  const end = range[2] ? Math.min(Number(range[2]), last) : last;
  res.writeHead(206, {
    ...headers,
    'content-range': `bytes ${start}-${end}/${AUDIO_BYTES.length}`,
    'content-length': end - start + 1,
  });
  res.end(AUDIO_BYTES.subarray(start, end + 1));
}

interface Latch {
  opened: Promise<void>;
  open: () => void;
}

interface Started {
  url: string;
  close: () => Promise<void>;
}

/**
 * Per-file fixture: one temp root (removed afterwards), one fake main API, a fresh data dir per
 * call, and sheet servers that are drained of running jobs and closed after each test.
 */
export function useSheetServers() {
  let root = '';
  let mainUrl = '';
  /** Song id → title, for every song the fake main API has. */
  const songs = new Map<string, string>();
  /** Song id → the transpose saved in the player, for the songs that have one. */
  const transposes = new Map<string, number>();
  const running = new Map<string, Server>();
  const latches: Latch[] = [];

  const main = createServer((req, res) => {
    const match = /^\/api\/songs\/([^/]+)(\/notes|\/audio)?$/.exec(req.url ?? '');
    const title = match ? songs.get(match[1]) : undefined;
    if (!match || title === undefined) {
      sendJsonResponse(res, 404, { error: 'song not found' });
    } else if (match[2] === '/notes') {
      sendJsonResponse(res, 200, MAIN_NOTES);
    } else if (match[2] === '/audio') {
      serveAudio(req, res);
    } else {
      sendJsonResponse(res, 200, {
        id: match[1],
        title,
        source: { kind: 'upload', filename: 'recording.m4a' },
        status: 'ready',
        createdAt: '2026-01-01T00:00:00.000Z',
        duration: MAIN_NOTES.duration,
        detectedKey: { tonic: 0, mode: 'major' },
        transpose: transposes.get(match[1]),
      });
    }
  });

  async function closeServer(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  async function close(url: string): Promise<void> {
    const server = running.get(url);
    if (!server) return;
    running.delete(url);
    await closeServer(server);
  }

  async function startApp(options: Parameters<typeof createApp>[0]): Promise<Started> {
    const server = createApp(options).listen(0);
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    running.set(url, server);
    return { url, close: () => close(url) };
  }

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'sheet-test-'));
    main.listen(0, '127.0.0.1');
    await once(main, 'listening');
    mainUrl = `http://127.0.0.1:${(main.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const latch of latches.splice(0)) latch.open();
    try {
      for (const url of running.keys()) {
        await until(async () => {
          const sheets = await Promise.all([...songs.keys()].map((id) => getSheet(url, id)));
          return sheets.every((sheet) => !PENDING.includes(sheet.status));
        }, 'running jobs to finish');
      }
    } finally {
      for (const url of [...running.keys()]) await close(url);
    }
  });

  after(async () => {
    await closeServer(main);
    await rm(root, { recursive: true, force: true });
  });

  /** A promise that jobs can wait on; opened by the test, or automatically when the test ends. */
  function latch(): Latch {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const created = { opened, open };
    latches.push(created);
    return created;
  }

  return {
    dataDir: () => mkdtemp(join(root, 'data-')),

    latch,

    /** Adds a song to the fake main API and returns its id. */
    addSong(title: string = SONG_TITLE): string {
      const id = randomUUID();
      songs.set(id, title);
      return id;
    },

    /** Saves a transpose for a song in the fake main API, as the player does; 0 clears it. */
    setTranspose(id: string, semitones: number): void {
      if (semitones === 0) transposes.delete(id);
      else transposes.set(id, semitones);
    },

    /** A makeScore that keeps every job unfinished until `release()` (or the end of the test). */
    held(): { makeScore: MakeScore; release: () => void } {
      const gate = latch();
      return {
        makeScore: async (_songId, dir) => {
          await gate.opened;
          await writeScore(dir);
        },
        release: gate.open,
      };
    },

    /** `mainApi` replaces the fake main API, for tests of a main API that misbehaves. */
    start(dataDir: string, makeScore: MakeScore = instantMakeScore, mainApi: string = mainUrl): Promise<Started> {
      return startApp({ dataDir, mainApi, makeScore, convert: instantConvert });
    },

    /** An app whose `convert` is the given fake; `makeScore` and the main API are the defaults. */
    startConverting(dataDir: string, convert: Convert, makeScore: MakeScore = instantMakeScore): Promise<Started> {
      return startApp({ dataDir, mainApi: mainUrl, makeScore, convert });
    },
  };
}
