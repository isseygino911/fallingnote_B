// Score job lifecycle: status transitions, failure and retry, the one-job queue, cancellation and restarts.
// The contract details pinned down by these tests are listed at the top of ./helpers.ts.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  SCORE_XML,
  SONG_TITLE,
  TIMEMAP,
  addReadySheet,
  assertNoScore,
  cachedFiles,
  deleteSheet,
  getSheet,
  postSheet,
  request,
  sheetPath,
  until,
  useTestServers,
  waitForSheet,
  writeScore,
} from './helpers.ts';
import type { MakeScore } from './helpers.ts';

const FAILURE_MESSAGE = 'make_score.py exited with code 1';
const REMADE_XML = '<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="4.0"><part id="remade"/></score-partwise>\n';

const servers = useTestServers();

/** A makeScore whose first call leaves a partial score behind and rejects; later calls succeed. */
function failingOnceMakeScore(): MakeScore {
  let calls = 0;
  return async (_songId, dir) => {
    calls += 1;
    if (calls === 1) {
      await writeFile(join(dir, 'score.musicxml'), '<score-partwise>');
      throw new Error(FAILURE_MESSAGE);
    }
    await writeScore(dir);
  };
}

const scoreText = async (base: string, songId: string) => (await fetch(`${base}${sheetPath(songId)}/score`)).text();

test('a sheet goes from missing to processing to ready, carrying the song title and no error', async () => {
  const held = servers.heldScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, held.makeScore);
  const songId = await servers.addSong(dataDir, SONG_TITLE);
  assert.equal((await getSheet(url, songId)).status, 'missing');

  assert.equal((await postSheet(url, songId)).status, 202);
  const processing = await waitForSheet(url, songId, 'processing', 'ready', 'failed');
  assert.equal(processing.status, 'processing');
  await assertNoScore(url, songId);

  held.release();
  const ready = await waitForSheet(url, songId, 'ready', 'failed');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.title, SONG_TITLE);
  assert.equal(ready.error, undefined);
  assert.equal(await scoreText(url, songId), SCORE_XML);
  assert.deepEqual((await request(url, `${sheetPath(songId)}/timemap`)).body, TIMEMAP);
});

test('a sheet whose makeScore rejects ends failed with the error message and serves no score', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, failingOnceMakeScore());
  const songId = await servers.addSong(dataDir);
  assert.equal((await postSheet(url, songId)).status, 202);

  const failed = await waitForSheet(url, songId, 'ready', 'failed');

  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, FAILURE_MESSAGE);
  await assertNoScore(url, songId);
});

test('POST on a failed sheet returns 202 and retries it to ready without the old error', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, failingOnceMakeScore());
  const songId = await servers.addSong(dataDir);
  await postSheet(url, songId);
  await waitForSheet(url, songId, 'failed');

  const retry = await postSheet(url, songId);
  assert.equal(retry.status, 202);
  assert.ok(['queued', 'processing'].includes(retry.body.status), `status ${retry.body.status}`);
  assert.equal(retry.body.error, undefined);

  const ready = await waitForSheet(url, songId, 'ready', 'failed');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.error, undefined);
  assert.equal(await scoreText(url, songId), SCORE_XML);
});

test('the queue keeps processing after a job fails', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, failingOnceMakeScore());
  const broken = await servers.addSong(dataDir, 'Broken');
  const fine = await servers.addSong(dataDir, 'Fine');
  await postSheet(url, broken);
  await postSheet(url, fine);

  assert.equal((await waitForSheet(url, fine, 'ready', 'failed')).status, 'ready');
  assert.equal((await waitForSheet(url, broken, 'ready', 'failed')).status, 'failed');
});

test('jobs run strictly one at a time in request order, the others waiting as queued', async () => {
  const gate = servers.latch();
  const started: string[] = [];
  let active = 0;
  let maxActive = 0;
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, async (songId, dir) => {
    started.push(songId);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await gate.opened;
    await delay(15);
    await writeScore(dir);
    active -= 1;
  });

  const ids: string[] = [];
  for (const title of ['One', 'Two', 'Three', 'Four']) ids.push(await servers.addSong(dataDir, title));
  for (const id of ids) {
    assert.equal((await postSheet(url, id)).status, 202);
  }
  await until(() => started.length > 0, 'the first job to start');
  await delay(50);

  assert.deepEqual(started, [ids[0]]);
  assert.equal((await getSheet(url, ids[0])).status, 'processing');
  for (const id of ids.slice(1)) {
    assert.equal((await getSheet(url, id)).status, 'queued');
  }

  gate.open();
  for (const id of ids) {
    assert.equal((await waitForSheet(url, id, 'ready', 'failed')).status, 'ready');
  }
  assert.deepEqual(started, ids);
  assert.equal(maxActive, 1);
});

test('POST on a queued sheet returns 200 with status queued and its job runs only once', async () => {
  const gate = servers.latch();
  const started: string[] = [];
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, async (songId, dir) => {
    started.push(songId);
    await gate.opened;
    await writeScore(dir);
  });
  const first = await servers.addSong(dataDir, 'First');
  const waiting = await servers.addSong(dataDir, 'Waiting');
  await postSheet(url, first);
  assert.equal((await postSheet(url, waiting)).status, 202);
  await until(() => started.includes(first), 'the first job to start');

  const again = await postSheet(url, waiting);
  assert.equal(again.status, 200);
  assert.equal(again.body.status, 'queued');

  gate.open();
  await waitForSheet(url, waiting, 'ready');
  assert.deepEqual(started, [first, waiting]);
});

test('deleting a processing or queued sheet returns 204 and its job result is discarded', async () => {
  const dataDir = await servers.dataDir();
  const gate = servers.latch();
  const started: string[] = [];
  const { url } = await servers.startScoring(dataDir, async (songId, dir) => {
    started.push(songId);
    await gate.opened;
    await mkdir(dir, { recursive: true });
    await writeScore(dir);
  });
  const inFlight = await servers.addSong(dataDir, 'In flight');
  const queued = await servers.addSong(dataDir, 'Queued');
  await postSheet(url, inFlight);
  await postSheet(url, queued);
  await until(() => started.includes(inFlight), 'the first job to start');

  for (const id of [inFlight, queued]) {
    assert.equal((await deleteSheet(url, id)).status, 204);
    assert.equal((await getSheet(url, id)).status, 'missing');
  }

  // The queue is serial, so once a later sheet is ready the deleted sheets' jobs have settled.
  const later = await servers.addSong(dataDir, 'Later');
  await postSheet(url, later);
  gate.open();
  assert.equal((await waitForSheet(url, later, 'ready', 'failed')).status, 'ready');

  for (const id of [inFlight, queued]) {
    assert.equal((await getSheet(url, id)).status, 'missing');
    await assertNoScore(url, id);
    await until(async () => (await cachedFiles(dataDir, id)).length === 0, 'the deleted sheet to leave no files');
  }
});

for (const outcome of ['resolves', 'rejects'] as const) {
  test(`deleting a processing sheet aborts its signal, and nothing is cached when the job writes its files and then ${outcome}`, async () => {
    const dataDir = await servers.dataDir();
    const gate = servers.latch();
    const signals = new Map<string, AbortSignal>();
    const rewritten: string[] = [];
    const { url } = await servers.startScoring(dataDir, async (songId, dir, signal) => {
      signals.set(songId, signal);
      await gate.opened;
      await mkdir(dir, { recursive: true });
      await writeScore(dir);
      rewritten.push(songId);
      if (signal.aborted && outcome === 'rejects') throw new Error('cancelled');
    });
    const doomed = await servers.addSong(dataDir, 'Doomed');
    await postSheet(url, doomed);
    await until(() => signals.has(doomed), 'the job to start');
    const signal = signals.get(doomed);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);

    assert.equal((await deleteSheet(url, doomed)).status, 204);
    assert.equal(signal.aborted, true);

    gate.open();
    await until(() => rewritten.includes(doomed), 'the deleted job to write its files');
    // The queue is serial, so once a later sheet is ready the deleted sheet's job has settled.
    const later = await servers.addSong(dataDir, 'Later');
    await addReadySheet(url, later);
    assert.equal(signals.get(later)?.aborted, false);

    await until(async () => (await cachedFiles(dataDir, doomed)).length === 0, 'the deleted sheet to leave no files');
    assert.equal((await getSheet(url, doomed)).status, 'missing');
    await assertNoScore(url, doomed);
  });
}

test('DELETE then POST while a job is processing (Remake score) cancels the old job and ends ready with the new score', async () => {
  const gate = servers.latch();
  let calls = 0;
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, async (_songId, dir, signal) => {
    calls += 1;
    if (calls === 1) {
      // like the real pipeline, the first job stops with an error as soon as it is cancelled
      await Promise.race([
        gate.opened,
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        }),
      ]);
      await writeScore(dir);
      return;
    }
    await writeScore(dir, REMADE_XML);
  });
  const songId = await servers.addSong(dataDir);
  await postSheet(url, songId);
  await waitForSheet(url, songId, 'processing');

  assert.equal((await deleteSheet(url, songId)).status, 204);
  assert.equal((await postSheet(url, songId)).status, 202);

  const remade = await waitForSheet(url, songId, 'ready', 'failed');
  assert.equal(remade.status, 'ready');
  assert.equal(remade.error, undefined);
  assert.equal(calls, 2);
  assert.equal(await scoreText(url, songId), REMADE_XML);
});

test('a ready score survives an app restart on the same data dir and is not made again', async () => {
  const dataDir = await servers.dataDir();
  const first = await servers.startScoring(dataDir);
  const songId = await servers.addSong(dataDir);
  const ready = await addReadySheet(first.url, songId);
  await first.close();

  let remade = 0;
  const second = await servers.startScoring(dataDir, async (_songId, dir) => {
    remade += 1;
    await writeScore(dir, REMADE_XML);
  });

  assert.deepEqual(await getSheet(second.url, songId), ready);
  assert.equal(await scoreText(second.url, songId), SCORE_XML);
  assert.deepEqual((await request(second.url, `${sheetPath(songId)}/timemap`)).body, TIMEMAP);

  const again = await postSheet(second.url, songId);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, ready);
  assert.equal(remade, 0);
});

test('a score deleted before a restart is still missing afterwards', async () => {
  const dataDir = await servers.dataDir();
  const first = await servers.startScoring(dataDir);
  const songId = await servers.addSong(dataDir);
  await addReadySheet(first.url, songId);
  assert.equal((await deleteSheet(first.url, songId)).status, 204);
  await first.close();

  const second = await servers.startScoring(dataDir);
  assert.equal((await getSheet(second.url, songId)).status, 'missing');
  await assertNoScore(second.url, songId);
});
