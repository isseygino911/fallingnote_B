// Contract details these tests pin down where docs/plans/merge.md, sheet-music.md and transpose-sheet.md
// leave them open:
//
// - ONE app: `createApp({ dataDir, processSong, makeScore, convert, allowedOrigins, ... })` from `../src/app.ts`.
//   There is no fake main API; the sheet routes read songs through `src/songs.ts` from `<dataDir>/songs/<id>/`,
//   where `writeSong` below puts real `meta.json`, `notes.json` and `audio.m4a` files.
// - The app's `makeScore(job, signal, onProgress)` gets `job = { dir, notesPath, title, transpose }`. Tests write the
//   shorter `makeScore(songId, dir, signal, transpose, onProgress)` (the `MakeScore` type here) and `adaptMakeScore`
//   converts it; the song id is the name of `job.dir`. `transpose` is the song's saved transpose (0 when it has none).
//   `dir` is `<dataDir>/sheets/<songId>` and already exists when makeScore is called. makeScore writes
//   `score.musicxml` and `timemap.json` into it; resolving means the score is ready, rejecting means
//   `failed` with the Error's message as `error`. Its resolved value is ignored.
// - `writeScore` creates `dir` first, so a cancelled job that writes after its sheet was deleted still
//   leaves files behind for the app to clean up.
// - Tests pass `allowedOrigin` as the comma-separated list of the `ALLOWED_ORIGIN` setting; `start` splits it
//   into the app's `allowedOrigins` array.
// - The sheet status object's `title` is the song's title when the score was requested.
// - A job is `processing` from the moment makeScore is called, `queued` before that.
// - `GET /api/sheets/:id` is 200 `{ status: 'missing' }` for any valid id with no score, known song or not;
//   `POST` for a valid id that is no song is 404; an id that is not a UUID is 400 on every sheet route.
// - Every error response is JSON `{ error: <non-empty string> }`, except the answer of a conversion that has
//   started: that one is NDJSON (see convert.test.ts).
// - `DELETE /api/sheets/:id` is 204 for any valid id, including one that has no score.
// - A deleted score leaves no files in `<dataDir>/sheets/<songId>` (the directory itself may or may not
//   remain), even if its cancelled job writes there afterwards.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, afterEach, before } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Key, NotesFile, SongMeta, SongStatus } from '../shared/types.ts';
import { createApp } from '../src/app.ts';
import type { ProcessSong } from '../src/app.ts';
import { C_MAJOR_PIECE, SAMPLE_PEDALS, shiftPitches } from './fixtures.ts';

type Job = Parameters<ProcessSong>[0];
type JobResult = Awaited<ReturnType<ProcessSong>>;
type AppOptions = Parameters<typeof createApp>[0];

/** The shape tests write; see `adaptMakeScore`. */
export type MakeScore = (
  songId: string,
  dir: string,
  signal: AbortSignal,
  transpose: number,
  onProgress: (fraction: number) => void,
) => Promise<void>;
export type Convert = AppOptions['convert'];
export type SheetStatus = 'missing' | 'queued' | 'processing' | 'ready' | 'failed';
export interface Sheet {
  status: SheetStatus;
  title?: string;
  transpose?: number;
  error?: string;
  progress?: number;
}

/** What a test can change about the one app it starts. */
export interface StartOptions {
  maxUploadBytes?: number;
  makeScore?: MakeScore;
  convert?: Convert;
  /** the comma-separated origins of the `ALLOWED_ORIGIN` setting */
  allowedOrigin?: string;
}

interface Started {
  url: string;
  close: () => Promise<void>;
}

const POLL_INTERVAL_MS = 10;
const POLL_TIMEOUT_MS = 2000;
const PENDING: SongStatus[] = ['queued', 'downloading', 'transcribing'];
const PENDING_SHEET: SheetStatus[] = ['queued', 'processing'];

export const YOUTUBE_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
export const UNKNOWN_ID = 'no-such-song';
export const AUDIO_BYTES = Uint8Array.from({ length: 64 }, (_, i) => i);
export const SONG_TITLE = 'Clair de Lune';
export const MUSICXML_TYPE = 'application/vnd.recordare.musicxml+xml';
export const SCORE_XML =
  '<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="4.0"><work><work-title>Clair de Lune</work-title></work></score-partwise>\n';
export const TIMEMAP: [number, number][] = [
  [0, 0.5],
  [1, 1.25],
  [2.5, 2],
  [4, 3.75],
];
/** Ids that are not UUIDs, including path-traversal shapes. */
export const BAD_IDS = [
  'no-such-song',
  '123',
  `${randomUUID()}x`,
  randomUUID().slice(0, -1),
  '..%2F..%2Fetc%2Fpasswd',
  `..%2Fsheets%2F${randomUUID()}`,
];

/** What the fake processSong returns: a pedalled F# major piece, with SAMPLE_KEY as its key. */
export const SAMPLE_NOTES: NotesFile = {
  version: 1,
  duration: 30,
  notes: shiftPitches(C_MAJOR_PIECE, 6),
  pedals: SAMPLE_PEDALS,
};
export const SAMPLE_KEY: Key = { tonic: 6, mode: 'major' };

/** The same piece played without ever touching the pedal. */
export const UNPEDALLED_NOTES: NotesFile = { ...SAMPLE_NOTES, pedals: [] };

/** The tail of a fake job: writes audio.m4a like the real pipeline and returns the transcription. */
export async function finishJob(job: Job, title?: string, notes: NotesFile = SAMPLE_NOTES): Promise<JobResult> {
  await writeFile(join(job.dir, 'audio.m4a'), AUDIO_BYTES);
  return title === undefined ? { notes, key: SAMPLE_KEY } : { title, notes, key: SAMPLE_KEY };
}

export const instantProcessSong: ProcessSong = (job) => finishJob(job);

/** The tail of a fake makeScore: writes the two files the real pipeline leaves behind. */
export async function writeScore(dir: string, xml: string = SCORE_XML, timemap: [number, number][] = TIMEMAP): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'score.musicxml'), xml);
  await writeFile(join(dir, 'timemap.json'), JSON.stringify(timemap));
}

export const instantMakeScore: MakeScore = (_songId, dir) => writeScore(dir);

/** The default fake `convert`: no Java or Python runs, the same MusicXML comes back for any input. */
export const instantConvert: Convert = async () => SCORE_XML;

/** Turns a test's makeScore into the app's `makeScore(job, signal, onProgress)`. */
function adaptMakeScore(makeScore: MakeScore): AppOptions['makeScore'] {
  return (job, signal, onProgress) => makeScore(basename(job.dir), job.dir, signal, job.transpose, onProgress);
}

/** Puts a ready song on disk exactly where the app keeps songs, and returns its id. */
export async function writeSong(dataDir: string, title: string = SONG_TITLE, transpose?: number): Promise<string> {
  const id = randomUUID();
  const dir = join(dataDir, 'songs', id);
  await mkdir(dir, { recursive: true });
  const meta: SongMeta = {
    id,
    title,
    source: { kind: 'upload', filename: 'recording.m4a' },
    status: 'ready',
    createdAt: new Date().toISOString(),
    duration: SAMPLE_NOTES.duration,
    detectedKey: SAMPLE_KEY,
    ...(transpose === undefined ? {} : { transpose }),
  };
  await writeFile(join(dir, 'meta.json'), JSON.stringify(meta));
  await writeFile(join(dir, 'notes.json'), JSON.stringify(SAMPLE_NOTES));
  await writeFile(join(dir, 'audio.m4a'), AUDIO_BYTES);
  return id;
}

/** The files cached for a song's score; a directory that does not exist holds nothing. */
export async function cachedFiles(dataDir: string, songId: string): Promise<string[]> {
  try {
    return await readdir(join(dataDir, 'sheets', songId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

export async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(POLL_INTERVAL_MS);
  }
}

export async function request(
  base: string,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path, init);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

export function sendJson(base: string, method: string, path: string, body: unknown) {
  return request(base, path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function postUrl(base: string, url: string = YOUTUBE_URL) {
  return sendJson(base, 'POST', '/api/songs', { url });
}

export function assertError(res: { status: number; body: any }, status: number): void {
  assert.equal(res.status, status);
  assert.equal(typeof res.body?.error, 'string');
  assert.notEqual(res.body.error, '');
}

/** Asserts that every :id route answers 404 for the given id. */
export async function assertNoSuchSong(base: string, id: string): Promise<void> {
  const path = `/api/songs/${id}`;
  assertError(await request(base, path), 404);
  assertError(await request(base, `${path}/notes`), 404);
  assertError(await request(base, `${path}/audio`), 404);
  assertError(await sendJson(base, 'PATCH', path, { title: 'Hijacked' }), 404);
  assertError(await request(base, path, { method: 'DELETE' }), 404);
}

/** Polls the song until it reaches one of the given statuses and returns its meta. */
export async function waitForStatus(base: string, id: string, ...statuses: SongStatus[]): Promise<SongMeta> {
  let meta: SongMeta | undefined;
  await until(async () => {
    meta = (await request(base, `/api/songs/${id}`)).body;
    return statuses.includes(meta!.status);
  }, `song ${id} to become ${statuses.join(' or ')}`);
  return meta!;
}

/** Submits a link and waits for the fake pipeline to finish it. */
export async function addReadySong(base: string, url: string = YOUTUBE_URL): Promise<SongMeta> {
  const created = await postUrl(base, url);
  assert.equal(created.status, 201);
  return waitForStatus(base, created.body.id, 'ready');
}

// Sheet routes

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

/** Asserts that neither the score nor the timemap is served for the song. */
export async function assertNoScore(base: string, songId: string): Promise<void> {
  assertError(await request(base, `${sheetPath(songId)}/score`), 404);
  assertError(await request(base, `${sheetPath(songId)}/timemap`), 404);
}

/** Polls the sheet until it reaches one of the given statuses and returns its status object. */
export async function waitForSheet(base: string, songId: string, ...statuses: SheetStatus[]): Promise<Sheet> {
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
  const settled = await waitForSheet(base, songId, 'ready', 'failed');
  assert.equal(settled.status, 'ready');
  return settled;
}

interface Latch {
  opened: Promise<void>;
  open: () => void;
}

/**
 * Per-file fixture: one temp root (removed afterwards), a fresh data dir per
 * call, and servers that are drained of running jobs and closed after each test.
 */
export function useTestServers() {
  let root = '';
  const running = new Map<string, Server>();
  const latches: Latch[] = [];
  /** Ids of the songs `addSong` wrote, whose score jobs must finish before a server is closed. */
  const songIds: string[] = [];

  async function close(url: string): Promise<void> {
    const server = running.get(url);
    if (!server) return;
    running.delete(url);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'fallingnote-test-'));
  });

  afterEach(async () => {
    for (const latch of latches.splice(0)) latch.open();
    try {
      for (const url of running.keys()) {
        await until(async () => {
          const songs: SongMeta[] = (await request(url, '/api/songs')).body;
          const sheets = await Promise.all(songIds.map((id) => getSheet(url, id)));
          return songs.every((song) => !PENDING.includes(song.status)) && sheets.every((sheet) => !PENDING_SHEET.includes(sheet.status));
        }, 'running jobs to finish');
      }
    } finally {
      songIds.length = 0;
      for (const url of [...running.keys()]) await close(url);
    }
  });

  after(async () => {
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

  async function start(
    dataDir: string,
    processSong: ProcessSong = instantProcessSong,
    { makeScore = instantMakeScore, convert = instantConvert, allowedOrigin, maxUploadBytes }: StartOptions = {},
  ): Promise<Started> {
    const server = createApp({
      dataDir,
      processSong,
      makeScore: adaptMakeScore(makeScore),
      convert,
      maxUploadBytes,
      allowedOrigins: allowedOrigin?.split(','),
    }).listen(0);
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    running.set(url, server);
    return { url, close: () => close(url) };
  }

  return {
    dataDir: () => mkdtemp(join(root, 'data-')),

    latch,

    /** Writes a ready song into the data dir (see `writeSong`); a score requested for it is drained after the test. */
    async addSong(dataDir: string, title?: string, transpose?: number): Promise<string> {
      const id = await writeSong(dataDir, title, transpose);
      songIds.push(id);
      return id;
    },

    /** A processSong that keeps every job unfinished until `release()` (or the end of the test). */
    held(): { processSong: ProcessSong; release: () => void } {
      const gate = latch();
      return {
        processSong: async (job) => {
          await gate.opened;
          return finishJob(job);
        },
        release: gate.open,
      };
    },

    /** A makeScore that keeps every job unfinished until `release()` (or the end of the test). */
    heldScore(): { makeScore: MakeScore; release: () => void } {
      const gate = latch();
      return {
        makeScore: async (_songId, dir) => {
          await gate.opened;
          await writeScore(dir);
        },
        release: gate.open,
      };
    },

    start,

    /** An app whose `makeScore` is the given fake; the song pipeline and `convert` are the instant defaults. */
    startScoring: (dataDir: string, makeScore: MakeScore = instantMakeScore): Promise<Started> =>
      start(dataDir, instantProcessSong, { makeScore }),

    /** An app whose `convert` is the given fake; `makeScore` and the song pipeline are the instant defaults. */
    startConverting: (dataDir: string, convert: Convert, makeScore: MakeScore = instantMakeScore): Promise<Started> =>
      start(dataDir, instantProcessSong, { convert, makeScore }),
  };
}
