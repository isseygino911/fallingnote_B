// Route-by-route tests for the API table in docs/plans/sheet-music.md.
// The contract details pinned down by these tests are listed at the top of ./helpers.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  AUDIO_BYTES,
  AUDIO_TYPE,
  BAD_IDS,
  MUSICXML_TYPE,
  SCORE_XML,
  TIMEMAP,
  addReadySheet,
  assertError,
  assertNoScore,
  cachedFiles,
  deleteSheet,
  getSheet,
  postSheet,
  request,
  sheetPath,
  until,
  useSheetServers,
  waitForStatus,
  writeScore,
} from './helpers.ts';
import type { MakeScore } from './helpers.ts';

const servers = useSheetServers();

/** A makeScore that records the arguments of each call. */
function recordingMakeScore() {
  const calls: { songId: string; dir: string; signal: AbortSignal; transpose: number }[] = [];
  const makeScore: MakeScore = async (songId, dir, signal, transpose) => {
    calls.push({ songId, dir, signal, transpose });
    await writeScore(dir);
  };
  return { calls, makeScore };
}

const mediaType = (res: Response) => res.headers.get('content-type')?.split(';')[0].trim();

// The player's transpose

test('POST makes the score in the transpose saved in the player and reports it', async () => {
  const { calls, makeScore } = recordingMakeScore();
  const { url } = await servers.start(await servers.dataDir(), makeScore);
  const plain = servers.addSong();
  const shifted = servers.addSong();
  servers.setTranspose(shifted, -5);
  assert.equal((await addReadySheet(url, plain)).transpose, undefined);
  assert.equal((await addReadySheet(url, shifted)).transpose, -5);
  assert.deepEqual(calls.map((call) => call.transpose), [0, -5]);
});

test('POST remakes a ready score once the transpose saved in the player changes', async () => {
  const { calls, makeScore } = recordingMakeScore();
  const { url } = await servers.start(await servers.dataDir(), makeScore);
  const id = servers.addSong();
  await addReadySheet(url, id);
  assert.equal((await postSheet(url, id)).status, 200);
  servers.setTranspose(id, 3);
  assert.equal((await addReadySheet(url, id)).transpose, 3);
  assert.equal((await postSheet(url, id)).status, 200);
  servers.setTranspose(id, 0);
  assert.equal((await addReadySheet(url, id)).transpose, undefined);
  assert.deepEqual(calls.map((call) => call.transpose), [0, 3, 0]);
});

// GET /api/sheets/:songId

test('GET /api/sheets/:songId returns 200 with status missing for a song that has no score', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const res = await request(url, sheetPath(servers.addSong()));
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'missing');
  assert.equal(res.body.error, undefined);
});

test('GET /api/sheets/:songId returns status missing, not 404, for an id nobody knows', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const res = await request(url, sheetPath(randomUUID()));
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'missing');
});

// POST /api/sheets/:songId

test('POST /api/sheets/:songId returns 202 with a queued or processing status object and starts a job', async () => {
  const held = servers.held();
  const { url } = await servers.start(await servers.dataDir(), held.makeScore);
  const songId = servers.addSong();

  const res = await postSheet(url, songId);

  assert.equal(res.status, 202);
  assert.ok(['queued', 'processing'].includes(res.body.status), `status ${res.body.status}`);
  held.release();
  assert.equal((await waitForStatus(url, songId, 'ready', 'failed')).status, 'ready');
});

test('POST /api/sheets/:songId hands makeScore the song id, its existing cache directory and a live signal', async () => {
  const dataDir = await servers.dataDir();
  const recorder = recordingMakeScore();
  const { url } = await servers.start(dataDir, recorder.makeScore);
  const songId = servers.addSong();
  await addReadySheet(url, songId);

  assert.equal(recorder.calls.length, 1);
  const [call] = recorder.calls;
  assert.equal(call.songId, songId);
  assert.equal(resolve(call.dir), resolve(join(dataDir, 'sheets', songId)));
  assert.ok((await stat(call.dir)).isDirectory());
  assert.ok(call.signal instanceof AbortSignal);
  assert.equal(call.signal.aborted, false);
});

test('POST /api/sheets/:songId returns 200 and starts no second job while one is processing', async () => {
  const gate = servers.latch();
  const recorder = recordingMakeScore();
  const { url } = await servers.start(await servers.dataDir(), async (...args) => {
    await gate.opened;
    await recorder.makeScore(...args);
  });
  const songId = servers.addSong();
  assert.equal((await postSheet(url, songId)).status, 202);
  await waitForStatus(url, songId, 'processing');

  const again = await postSheet(url, songId);
  assert.equal(again.status, 200);
  assert.equal(again.body.status, 'processing');

  gate.open();
  await waitForStatus(url, songId, 'ready');
  assert.equal(recorder.calls.length, 1);
});

test('POST /api/sheets/:songId returns 200 with the ready status and starts no job when the score is ready', async () => {
  const recorder = recordingMakeScore();
  const { url } = await servers.start(await servers.dataDir(), recorder.makeScore);
  const songId = servers.addSong();
  const ready = await addReadySheet(url, songId);

  const again = await postSheet(url, songId);

  assert.equal(again.status, 200);
  assert.deepEqual(again.body, ready);
  assert.deepEqual(await getSheet(url, songId), ready);
  assert.equal(recorder.calls.length, 1);
});

test('POST /api/sheets/:songId returns 404 for a song the main API does not have and starts nothing', async () => {
  const dataDir = await servers.dataDir();
  const recorder = recordingMakeScore();
  const { url } = await servers.start(dataDir, recorder.makeScore);
  const songId = randomUUID();

  assertError(await postSheet(url, songId), 404);

  assert.equal((await getSheet(url, songId)).status, 'missing');
  await assertNoScore(url, songId);
  assert.equal(recorder.calls.length, 0);
});

test('POST /api/sheets/:songId returns 502 when the main API cannot be reached and starts nothing', async () => {
  const recorder = recordingMakeScore();
  // nothing listens on port 1
  const { url } = await servers.start(await servers.dataDir(), recorder.makeScore, 'http://127.0.0.1:1');
  const songId = randomUUID();

  assertError(await postSheet(url, songId), 502);

  assert.equal((await getSheet(url, songId)).status, 'missing');
  assert.equal(recorder.calls.length, 0);
});

for (const [what, reply] of [
  ['is not JSON', '<html>not the main API</html>'],
  ['has no title', JSON.stringify({ id: 'a song' })],
  ['has a title that is not a string', JSON.stringify({ title: 7 })],
]) {
  test(`POST /api/sheets/:songId returns 502 when the main API's reply ${what} and starts nothing`, async (t) => {
    const main = createServer((_req, res) => res.end(reply)).listen(0, '127.0.0.1');
    t.after(() => main.close());
    await once(main, 'listening');
    const recorder = recordingMakeScore();
    const mainUrl = `http://127.0.0.1:${(main.address() as AddressInfo).port}`;
    const { url } = await servers.start(await servers.dataDir(), recorder.makeScore, mainUrl);
    const songId = randomUUID();

    assertError(await postSheet(url, songId), 502);

    assert.equal((await getSheet(url, songId)).status, 'missing');
    assert.equal(recorder.calls.length, 0);
  });
}

// GET /api/sheets/:songId/score and /timemap

test('GET score and timemap return 404 for a song with no score', async () => {
  const { url } = await servers.start(await servers.dataDir());
  await assertNoScore(url, servers.addSong());
});

test('GET score and timemap return 404 while the job is processing, even after makeScore has written its files', async () => {
  const gate = servers.latch();
  const written: string[] = [];
  const { url } = await servers.start(await servers.dataDir(), async (songId, dir) => {
    await writeScore(dir);
    written.push(songId);
    await gate.opened;
  });
  const songId = servers.addSong();
  await postSheet(url, songId);
  await until(() => written.includes(songId), 'makeScore to write its files');

  assert.equal((await getSheet(url, songId)).status, 'processing');
  await assertNoScore(url, songId);
});

test('GET /api/sheets/:songId/score serves the MusicXML written by makeScore with the MusicXML content type', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  await addReadySheet(url, songId);

  const res = await fetch(`${url}${sheetPath(songId)}/score`);

  assert.equal(res.status, 200);
  assert.equal(mediaType(res), MUSICXML_TYPE);
  assert.equal(await res.text(), SCORE_XML);
});

test('GET /api/sheets/:songId/timemap serves the anchors written by makeScore as JSON', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  await addReadySheet(url, songId);

  const res = await fetch(`${url}${sheetPath(songId)}/timemap`);

  assert.equal(res.status, 200);
  assert.equal(mediaType(res), 'application/json');
  assert.deepEqual(await res.json(), TIMEMAP);
});

// GET /api/sheets/:songId/audio

test('GET /api/sheets/:songId/audio streams the whole of the main API audio with its headers', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  await addReadySheet(url, songId);

  const res = await fetch(`${url}${sheetPath(songId)}/audio`);

  assert.equal(res.status, 200);
  assert.equal(mediaType(res), AUDIO_TYPE);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-length'), String(AUDIO_BYTES.length));
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), AUDIO_BYTES);
});

test('GET /api/sheets/:songId/audio forwards a Range request and answers 206 with Content-Range and only those bytes', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  await addReadySheet(url, songId);

  const res = await fetch(`${url}${sheetPath(songId)}/audio`, { headers: { range: 'bytes=10-19' } });

  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 10-19/${AUDIO_BYTES.length}`);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-length'), '10');
  assert.equal(mediaType(res), AUDIO_TYPE);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), AUDIO_BYTES.slice(10, 20));
});

test('GET /api/sheets/:songId/audio returns 404 for a song the main API does not have', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const res = await fetch(`${url}${sheetPath(randomUUID())}/audio`);
  assert.equal(res.status, 404);
  await res.arrayBuffer();
});

// DELETE /api/sheets/:songId

test('DELETE /api/sheets/:songId returns 204, removes the cached files and leaves other scores alone', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const doomed = servers.addSong('Doomed');
  const kept = servers.addSong('Kept');
  await addReadySheet(url, doomed);
  const keptSheet = await addReadySheet(url, kept);

  const res = await deleteSheet(url, doomed);

  assert.equal(res.status, 204);
  assert.equal(res.body, undefined);
  assert.equal((await getSheet(url, doomed)).status, 'missing');
  await assertNoScore(url, doomed);
  assert.deepEqual(await cachedFiles(dataDir, doomed), []);

  assert.deepEqual(await getSheet(url, kept), keptSheet);
  assert.equal((await fetch(`${url}${sheetPath(kept)}/score`)).status, 200);
});

test('DELETE /api/sheets/:songId returns 204 for a song that has no score', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  assert.equal((await deleteSheet(url, songId)).status, 204);
  assert.equal((await getSheet(url, songId)).status, 'missing');
});

test('a score deleted and requested again is made again', async () => {
  const recorder = recordingMakeScore();
  const { url } = await servers.start(await servers.dataDir(), recorder.makeScore);
  const songId = servers.addSong();
  await addReadySheet(url, songId);
  assert.equal((await deleteSheet(url, songId)).status, 204);

  await addReadySheet(url, songId);

  assert.equal(recorder.calls.length, 2);
  assert.equal((await fetch(`${url}${sheetPath(songId)}/score`)).status, 200);
});

// :songId validation

test('every route returns 400 for ids that are not UUIDs, including path-traversal shapes, and starts nothing', async () => {
  const recorder = recordingMakeScore();
  const { url } = await servers.start(await servers.dataDir(), recorder.makeScore);
  const songId = servers.addSong();
  const ready = await addReadySheet(url, songId);

  for (const id of BAD_IDS) {
    const path = `/api/sheets/${id}`;
    for (const suffix of ['', '/score', '/timemap', '/audio']) {
      const res = await request(url, path + suffix);
      assert.equal(res.status, 400, `GET ${path}${suffix}`);
      assertError(res, 400);
    }
    for (const method of ['POST', 'DELETE']) {
      const res = await request(url, path, { method });
      assert.equal(res.status, 400, `${method} ${path}`);
      assertError(res, 400);
    }
  }

  assert.equal(recorder.calls.length, 1);
  assert.deepEqual(await getSheet(url, songId), ready);
});
