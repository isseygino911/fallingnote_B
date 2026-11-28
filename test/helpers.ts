import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { NotesFile, SongMeta, SongStatus } from '../shared/types.ts';
import { createApp } from '../src/app.ts';
import type { ProcessSong } from '../src/app.ts';
import { C_MAJOR_PIECE, SAMPLE_PEDALS, shiftPitches } from './fixtures.ts';

type Job = Parameters<ProcessSong>[0];
type JobResult = Awaited<ReturnType<ProcessSong>>;

const POLL_INTERVAL_MS = 10;
const POLL_TIMEOUT_MS = 2000;
const PENDING: SongStatus[] = ['queued', 'downloading', 'transcribing'];

export const YOUTUBE_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
export const UNKNOWN_ID = 'no-such-song';
export const AUDIO_BYTES = Uint8Array.from({ length: 64 }, (_, i) => i);

/** What the fake processSong returns: a pedalled F# major piece, so the detected key is not the empty-input default. */
export const SAMPLE_NOTES: NotesFile = {
  version: 1,
  duration: 30,
  notes: shiftPitches(C_MAJOR_PIECE, 6),
  pedals: SAMPLE_PEDALS,
};
export const SAMPLE_KEY = { tonic: 6, mode: 'major' };

/** The same piece played without ever touching the pedal. */
export const UNPEDALLED_NOTES: NotesFile = { ...SAMPLE_NOTES, pedals: [] };

/** The tail of a fake job: writes audio.m4a like the real pipeline and returns the transcription. */
export async function finishJob(job: Job, title?: string, notes: NotesFile = SAMPLE_NOTES): Promise<JobResult> {
  await writeFile(join(job.dir, 'audio.m4a'), AUDIO_BYTES);
  return title === undefined ? { notes } : { title, notes };
}

export const instantProcessSong: ProcessSong = (job) => finishJob(job);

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
          return songs.every((song) => !PENDING.includes(song.status));
        }, 'running jobs to finish');
      }
    } finally {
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

  return {
    dataDir: () => mkdtemp(join(root, 'data-')),

    latch,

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

    async start(
      dataDir: string,
      processSong: ProcessSong = instantProcessSong,
      options: { maxUploadBytes?: number } = {},
    ): Promise<{ url: string; close: () => Promise<void> }> {
      const server = createApp({ dataDir, processSong, ...options }).listen(0);
      await once(server, 'listening');
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      running.set(url, server);
      return { url, close: () => close(url) };
    },
  };
}
