// Route-by-route tests for the sheet API table in docs/plans/sheet-music.md, on the merged app
// (docs/plans/merge.md): the songs are real files read in-process, there is no second server.
// The contract details pinned down by these tests are listed at the top of ./helpers.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  BAD_IDS,
  MUSICXML_TYPE,
  SCORE_XML,
  SONG_TITLE,
  TIMEMAP,
  addReadySheet,
  assertError,
  assertNoScore,
  cachedFiles,
  deleteSheet,
  getSheet,
  postSheet,
  request,
  sendJson,
  sheetPath,
  until,
  useTestServers,
  waitForSheet,
  writeScore,
} from './helpers.ts';
import type { MakeScore } from './helpers.ts';

const servers = useTestServers();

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

// The song's title and transpose

test('POST makes the score in the transpose saved on the song and reports it, with the song title', async () => {
  const { calls, makeScore } = recordingMakeScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, makeScore);
  const plain = await servers.addSong(dataDir, 'Plain');
  const shifted = await servers.addSong(dataDir, 'Shifted', -5);

  const plainSheet = await addReadySheet(url, plain);
  const shiftedSheet = await addReadySheet(url, shifted);

  assert.equal(plainSheet.transpose, undefined);
  assert.equal(plainSheet.title, 'Plain');
  assert.equal(shiftedSheet.transpose, -5);
  assert.equal(shiftedSheet.title, 'Shifted');
  assert.deepEqual(calls.map((call) => call.transpose), [0, -5]);
});

test('POST remakes a ready score once the transpose saved on the song changes through PATCH', async () => {
  const { calls, makeScore } = recordingMakeScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, makeScore);
  const id = await servers.addSong(dataDir);
  await addReadySheet(url, id);
  assert.equal((await postSheet(url, id)).status, 200);

  assert.equal((await sendJson(url, 'PATCH', `/api/songs/${id}`, { transpose: 3 })).status, 200);
  assert.equal((await addReadySheet(url, id)).transpose, 3);
  assert.equal((await postSheet(url, id)).status, 200);

  assert.equal((await sendJson(url, 'PATCH', `/api/songs/${id}`, { transpose: 0 })).status, 200);
  assert.equal((await addReadySheet(url, id)).transpose, undefined);
  assert.deepEqual(calls.map((call) => call.transpose), [0, 3, 0]);
});

// GET /api/sheets/:songId

test('GET /api/sheets/:songId returns 200 with status missing for a song that has no score', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const res = await request(url, sheetPath(await servers.addSong(dataDir)));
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
  const held = servers.heldScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, held.makeScore);
  const songId = await servers.addSong(dataDir);

  const res = await postSheet(url, songId);

  assert.equal(res.status, 202);
  assert.ok(['queued', 'processing'].includes(res.body.status), `status ${res.body.status}`);
  held.release();
  assert.equal((await waitForSheet(url, songId, 'ready', 'failed')).status, 'ready');
});

test('POST /api/sheets/:songId hands makeScore the song id, its existing cache directory and a live signal', async () => {
  const dataDir = await servers.dataDir();
  const recorder = recordingMakeScore();
  const { url } = await servers.startScoring(dataDir, recorder.makeScore);
  const songId = await servers.addSong(dataDir);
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
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, async (...args) => {
    await gate.opened;
    await recorder.makeScore(...args);
  });
  const songId = await servers.addSong(dataDir);
  assert.equal((await postSheet(url, songId)).status, 202);
  await waitForSheet(url, songId, 'processing');

  const again = await postSheet(url, songId);
  assert.equal(again.status, 200);
  assert.equal(again.body.status, 'processing');

  gate.open();
  await waitForSheet(url, songId, 'ready');
  assert.equal(recorder.calls.length, 1);
});

test('POST /api/sheets/:songId returns 200 with the ready status and starts no job when the score is ready', async () => {
  const recorder = recordingMakeScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, recorder.makeScore);
  const songId = await servers.addSong(dataDir);
  const ready = await addReadySheet(url, songId);

  const again = await postSheet(url, songId);

  assert.equal(again.status, 200);
  assert.deepEqual(again.body, ready);
  assert.deepEqual(await getSheet(url, songId), ready);
  assert.equal(recorder.calls.length, 1);
});

test('POST /api/sheets/:songId returns 404 for a song that does not exist and starts nothing', async () => {
  const recorder = recordingMakeScore();
  const { url } = await servers.startScoring(await servers.dataDir(), recorder.makeScore);
  const songId = randomUUID();

  assertError(await postSheet(url, songId), 404);

  assert.equal((await getSheet(url, songId)).status, 'missing');
  await assertNoScore(url, songId);
  assert.equal(recorder.calls.length, 0);
});

test('POST /api/sheets/:songId returns 404 for a song that was deleted and starts nothing', async () => {
  const recorder = recordingMakeScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, recorder.makeScore);
  const songId = await servers.addSong(dataDir);
  assert.equal((await request(url, `/api/songs/${songId}`, { method: 'DELETE' })).status, 204);

  assertError(await postSheet(url, songId), 404);

  assert.equal(recorder.calls.length, 0);
});

// GET /api/sheets/:songId/score and /timemap

test('GET score and timemap return 404 for a song with no score', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  await assertNoScore(url, await servers.addSong(dataDir));
});

test('GET score and timemap return 404 while the job is processing, even after makeScore has written its files', async () => {
  const gate = servers.latch();
  const written: string[] = [];
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, async (songId, dir) => {
    await writeScore(dir);
    written.push(songId);
    await gate.opened;
  });
  const songId = await servers.addSong(dataDir);
  await postSheet(url, songId);
  await until(() => written.includes(songId), 'makeScore to write its files');

  assert.equal((await getSheet(url, songId)).status, 'processing');
  await assertNoScore(url, songId);
});

test('GET /api/sheets/:songId/score serves the MusicXML written by makeScore with the MusicXML content type', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir);
  await addReadySheet(url, songId);

  const res = await fetch(`${url}${sheetPath(songId)}/score`);

  assert.equal(res.status, 200);
  assert.equal(mediaType(res), MUSICXML_TYPE);
  assert.equal(await res.text(), SCORE_XML);
});

test('GET /api/sheets/:songId/timemap serves the anchors written by makeScore as JSON', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir);
  await addReadySheet(url, songId);

  const res = await fetch(`${url}${sheetPath(songId)}/timemap`);

  assert.equal(res.status, 200);
  assert.equal(mediaType(res), 'application/json');
  assert.deepEqual(await res.json(), TIMEMAP);
});

// DELETE /api/sheets/:songId

test('DELETE /api/sheets/:songId returns 204, removes the cached files and leaves other scores alone', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const doomed = await servers.addSong(dataDir, 'Doomed');
  const kept = await servers.addSong(dataDir, 'Kept');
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

test('DELETE /api/sheets/:songId leaves the song itself alone', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir, SONG_TITLE);
  await addReadySheet(url, songId);

  assert.equal((await deleteSheet(url, songId)).status, 204);

  assert.equal((await request(url, `/api/songs/${songId}`)).body.title, SONG_TITLE);
});

test('DELETE /api/sheets/:songId returns 204 for a song that has no score', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir);
  assert.equal((await deleteSheet(url, songId)).status, 204);
  assert.equal((await getSheet(url, songId)).status, 'missing');
});

test('a score deleted and requested again is made again', async () => {
  const recorder = recordingMakeScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, recorder.makeScore);
  const songId = await servers.addSong(dataDir);
  await addReadySheet(url, songId);
  assert.equal((await deleteSheet(url, songId)).status, 204);

  await addReadySheet(url, songId);

  assert.equal(recorder.calls.length, 2);
  assert.equal((await fetch(`${url}${sheetPath(songId)}/score`)).status, 200);
});

// DELETE /api/songs/:id takes the song's score with it (docs/plans/merge.md, decision 2)

test('DELETE /api/songs/:id removes the cached score and leaves other scores alone', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const doomed = await servers.addSong(dataDir, 'Doomed');
  const kept = await servers.addSong(dataDir, 'Kept');
  await addReadySheet(url, doomed);
  const keptSheet = await addReadySheet(url, kept);
  assert.notDeepEqual(await cachedFiles(dataDir, doomed), []);

  assert.equal((await request(url, `/api/songs/${doomed}`, { method: 'DELETE' })).status, 204);

  assert.deepEqual(await cachedFiles(dataDir, doomed), []);
  assert.equal((await getSheet(url, doomed)).status, 'missing');
  await assertNoScore(url, doomed);
  assert.deepEqual(await getSheet(url, kept), keptSheet);
  assert.notDeepEqual(await cachedFiles(dataDir, kept), []);
});

test('DELETE /api/songs/:id aborts the running score job of that song and its files do not come back', async () => {
  const gate = servers.latch();
  const signals = new Map<string, AbortSignal>();
  const rewritten: string[] = [];
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, async (songId, dir, signal) => {
    signals.set(songId, signal);
    await gate.opened;
    await writeScore(dir);
    rewritten.push(songId);
  });
  const doomed = await servers.addSong(dataDir, 'Doomed');
  await postSheet(url, doomed);
  await until(() => signals.has(doomed), 'the score job to start');
  assert.equal(signals.get(doomed)?.aborted, false);

  assert.equal((await request(url, `/api/songs/${doomed}`, { method: 'DELETE' })).status, 204);

  assert.equal(signals.get(doomed)?.aborted, true);
  assert.equal((await getSheet(url, doomed)).status, 'missing');
  gate.open();
  await until(() => rewritten.includes(doomed), 'the cancelled job to write its files');
  // the queue is serial, so once a later score is ready the cancelled job has settled
  await addReadySheet(url, await servers.addSong(dataDir, 'Later'));
  await until(async () => (await cachedFiles(dataDir, doomed)).length === 0, 'the deleted song to leave no score files');
  assert.equal((await getSheet(url, doomed)).status, 'missing');
  await assertNoScore(url, doomed);
});

test('DELETE /api/songs/:id cancels the queued score job of that song before it starts', async () => {
  const gate = servers.latch();
  const started: string[] = [];
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, async (songId, dir) => {
    started.push(songId);
    await gate.opened;
    await writeScore(dir);
  });
  const running = await servers.addSong(dataDir, 'Running');
  const queued = await servers.addSong(dataDir, 'Queued');
  await postSheet(url, running);
  await postSheet(url, queued);
  await until(() => started.includes(running), 'the first score job to start');
  assert.equal((await getSheet(url, queued)).status, 'queued');

  assert.equal((await request(url, `/api/songs/${queued}`, { method: 'DELETE' })).status, 204);
  gate.open();
  await waitForSheet(url, running, 'ready');
  // the queue is serial, so once the later score is ready the cancelled job has had its turn
  await addReadySheet(url, await servers.addSong(dataDir, 'Later'));

  assert.deepEqual(started.filter((id) => id === queued), []);
  assert.equal((await getSheet(url, queued)).status, 'missing');
  assert.deepEqual(await cachedFiles(dataDir, queued), []);
});

// :songId validation

test('every route returns 400 for ids that are not UUIDs, including path-traversal shapes, and starts nothing', async () => {
  const recorder = recordingMakeScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, recorder.makeScore);
  const songId = await servers.addSong(dataDir);
  const ready = await addReadySheet(url, songId);

  for (const id of BAD_IDS) {
    const path = `/api/sheets/${id}`;
    for (const suffix of ['', '/score', '/timemap']) {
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
