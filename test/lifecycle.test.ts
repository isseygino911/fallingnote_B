import assert from 'node:assert/strict';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProcessSong } from '../src/app.ts';
import {
  AUDIO_BYTES,
  SAMPLE_KEY,
  SAMPLE_NOTES,
  UNPEDALLED_NOTES,
  YOUTUBE_URL,
  addReadySong,
  assertError,
  assertNoSuchSong,
  finishJob,
  postUrl,
  request,
  sendJson,
  until,
  useTestServers,
  waitForStatus,
} from './helpers.ts';

const FAILURE_MESSAGE = 'yt-dlp exited with code 1';
const FAILING_URL = 'https://youtu.be/broken';
const PIPELINE_TITLE = 'Title found by the pipeline';

const servers = useTestServers();

/** Fails the job for FAILING_URL and finishes every other job normally. */
const failingProcessSong: ProcessSong = async (job) => {
  if (job.source.kind === 'youtube' && job.source.url === FAILING_URL) {
    throw new Error(FAILURE_MESSAGE);
  }
  return finishJob(job);
};

/**
 * Submits a song whose job waits in 'transcribing' and then reports PIPELINE_TITLE.
 * `finish()` lets the job complete and returns the settled song.
 */
async function startTranscribingSong() {
  const gate = servers.latch();
  const { url } = await servers.start(await servers.dataDir(), async (job, setStatus) => {
    setStatus('transcribing');
    await gate.opened;
    return finishJob(job, PIPELINE_TITLE);
  });
  const { body: created } = await postUrl(url);
  await waitForStatus(url, created.id, 'transcribing');
  return {
    url,
    path: `/api/songs/${created.id}`,
    finish() {
      gate.open();
      return waitForStatus(url, created.id, 'ready', 'error');
    },
  };
}

test('a song moves through the statuses set by processSong and ends ready with title, duration and key', async () => {
  const dataDir = await servers.dataDir();
  const downloaded = servers.latch();
  const transcribed = servers.latch();
  const { url } = await servers.start(dataDir, async (job, setStatus) => {
    setStatus('downloading');
    await downloaded.opened;
    setStatus('transcribing');
    await transcribed.opened;
    return finishJob(job, 'Clair de Lune');
  });

  const { body: created } = await postUrl(url);
  await waitForStatus(url, created.id, 'downloading');
  downloaded.open();
  await waitForStatus(url, created.id, 'transcribing');
  assertError(await request(url, `/api/songs/${created.id}/notes`), 409);
  transcribed.open();
  const ready = await waitForStatus(url, created.id, 'ready', 'error');

  assert.deepEqual(ready, {
    ...created,
    status: 'ready',
    title: 'Clair de Lune',
    duration: SAMPLE_NOTES.duration,
    detectedKey: SAMPLE_KEY,
  });
  const onDisk = JSON.parse(await readFile(join(dataDir, 'songs', created.id, 'notes.json'), 'utf8'));
  assert.deepEqual(onDisk, SAMPLE_NOTES);
  assert.deepEqual((await request(url, `/api/songs/${created.id}/notes`)).body, SAMPLE_NOTES);
});

test('a song keeps its submitted title when processSong supplies none', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const ready = await addReadySong(url);
  assert.equal(ready.title, YOUTUBE_URL);
});

test('a title set while the song is processing survives a different title from processSong', async () => {
  const song = await startTranscribingSong();
  const renamed = await sendJson(song.url, 'PATCH', song.path, { title: 'My own name' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.title, 'My own name');

  const ready = await song.finish();

  assert.equal(ready.status, 'ready');
  assert.equal(ready.title, 'My own name');
  assert.equal(ready.duration, SAMPLE_NOTES.duration);
  assert.deepEqual(ready.detectedKey, SAMPLE_KEY);
});

test('a key override set while the song is processing does not stop the pipeline title replacing the placeholder', async () => {
  const song = await startTranscribingSong();
  const keyOverride = { tonic: 2, mode: 'minor' };
  assert.equal((await sendJson(song.url, 'PATCH', song.path, { keyOverride })).status, 200);

  const ready = await song.finish();

  assert.equal(ready.status, 'ready');
  assert.equal(ready.title, PIPELINE_TITLE);
  assert.deepEqual(ready.keyOverride, keyOverride);
});

test('a transpose set while the song is processing survives completion and does not stop the pipeline title replacing the placeholder', async () => {
  const song = await startTranscribingSong();
  const patched = await sendJson(song.url, 'PATCH', song.path, { transpose: -4 });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.transpose, -4);
  assert.equal(patched.body.status, 'transcribing');

  const ready = await song.finish();

  assert.equal(ready.status, 'ready');
  assert.equal(ready.transpose, -4);
  assert.equal(ready.title, PIPELINE_TITLE);
  assert.equal(ready.duration, SAMPLE_NOTES.duration);
  assert.deepEqual(ready.detectedKey, SAMPLE_KEY);
});

test('a song whose processSong rejects ends in error with the error message', async () => {
  const { url } = await servers.start(await servers.dataDir(), failingProcessSong);
  const { body: created } = await postUrl(url, FAILING_URL);
  const failed = await waitForStatus(url, created.id, 'ready', 'error');

  assert.deepEqual(failed, { ...created, status: 'error', error: FAILURE_MESSAGE });
  assertError(await request(url, `/api/songs/${created.id}/notes`), 409);
});

test('the queue keeps processing after a job fails', async () => {
  const { url } = await servers.start(await servers.dataDir(), failingProcessSong);
  const { body: broken } = await postUrl(url, FAILING_URL);
  const { body: fine } = await postUrl(url);

  assert.equal((await waitForStatus(url, fine.id, 'ready', 'error')).status, 'ready');
  assert.equal((await waitForStatus(url, broken.id, 'ready', 'error')).status, 'error');
});

test('jobs run strictly one at a time in submission order', async () => {
  const gate = servers.latch();
  const started: string[] = [];
  let active = 0;
  let maxActive = 0;
  const { url } = await servers.start(await servers.dataDir(), async (job) => {
    started.push(job.id);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await gate.opened;
    await delay(15);
    const result = await finishJob(job);
    active -= 1;
    return result;
  });

  const ids: string[] = [];
  for (const n of [1, 2, 3, 4]) {
    ids.push((await postUrl(url, `https://youtu.be/song${n}`)).body.id);
  }
  await until(() => started.length > 0, 'the first job to start');
  await delay(50);

  assert.deepEqual(started, [ids[0]]);
  for (const id of ids.slice(1)) {
    assert.equal((await request(url, `/api/songs/${id}`)).body.status, 'queued');
  }

  gate.open();
  for (const id of ids) {
    assert.equal((await waitForStatus(url, id, 'ready', 'error')).status, 'ready');
  }
  assert.deepEqual(started, ids);
  assert.equal(maxActive, 1);
});

test('deleting an in-flight or queued song returns 204 and its job result is discarded', async () => {
  const dataDir = await servers.dataDir();
  const gate = servers.latch();
  const started: string[] = [];
  const { url } = await servers.start(dataDir, async (job) => {
    started.push(job.id);
    await gate.opened;
    return { title: 'Came back', notes: SAMPLE_NOTES, key: SAMPLE_KEY };
  });

  const { body: inFlight } = await postUrl(url, 'https://youtu.be/in-flight');
  const { body: queued } = await postUrl(url, 'https://youtu.be/queued');
  await until(() => started.includes(inFlight.id), 'the first job to start');

  for (const id of [inFlight.id, queued.id]) {
    const res = await request(url, `/api/songs/${id}`, { method: 'DELETE' });
    assert.equal(res.status, 204);
    assertError(await request(url, `/api/songs/${id}`), 404);
  }
  assert.deepEqual((await request(url, '/api/songs')).body, []);

  // The queue is serial, so once a later song is ready the deleted songs' jobs have settled.
  const { body: later } = await postUrl(url, 'https://youtu.be/later');
  gate.open();
  const ready = await waitForStatus(url, later.id, 'ready', 'error');
  assert.equal(ready.status, 'ready');

  assert.deepEqual((await request(url, '/api/songs')).body, [ready]);
  for (const id of [inFlight.id, queued.id]) {
    assertError(await request(url, `/api/songs/${id}`), 404);
    assertError(await request(url, `/api/songs/${id}/notes`), 404);
    await assert.rejects(stat(join(dataDir, 'songs', id)), { code: 'ENOENT' });
  }
});

for (const outcome of ['resolves', 'rejects'] as const) {
  test(`deleting an in-flight song aborts its signal, and no directory is left when the job recreates files and then ${outcome}`, async () => {
    const dataDir = await servers.dataDir();
    const gate = servers.latch();
    const signals = new Map<string, AbortSignal>();
    const recreated: string[] = [];
    const { url } = await servers.start(dataDir, async (job, _setStatus, signal) => {
      signals.set(job.id, signal);
      await gate.opened;
      await mkdir(job.dir, { recursive: true });
      const result = await finishJob(job);
      recreated.push(job.id);
      if (signal.aborted && outcome === 'rejects') throw new Error('cancelled');
      return result;
    });

    const { body: doomed } = await postUrl(url, 'https://youtu.be/doomed');
    await until(() => signals.has(doomed.id), 'the job to start');
    const signal = signals.get(doomed.id);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);

    assert.equal((await request(url, `/api/songs/${doomed.id}`, { method: 'DELETE' })).status, 204);
    assert.equal(signal.aborted, true);

    gate.open();
    await until(() => recreated.includes(doomed.id), 'the deleted job to recreate its files');
    // The queue is serial, so once a later song is ready the deleted song's job has settled.
    const later = await addReadySong(url, 'https://youtu.be/later');
    assert.equal(signals.get(later.id)?.aborted, false);

    const doomedDir = join(dataDir, 'songs', doomed.id);
    await until(
      () => stat(doomedDir).then(() => false, (err) => err.code === 'ENOENT'),
      'the deleted song directory to be removed again',
    );
    assertError(await request(url, `/api/songs/${doomed.id}`), 404);
    assert.deepEqual((await request(url, '/api/songs')).body, [later]);
  });
}

test('songs left unfinished by a previous instance become errors with the message "interrupted"', async () => {
  const dataDir = await servers.dataDir();
  const neverFinishes = new Promise<never>(() => {});
  const first = await servers.start(dataDir, async (_job, setStatus) => {
    setStatus('transcribing');
    return neverFinishes;
  });
  const { body: inFlight } = await postUrl(first.url, 'https://youtu.be/in-flight');
  await delay(5);
  const { body: queued } = await postUrl(first.url, 'https://youtu.be/queued');
  await waitForStatus(first.url, inFlight.id, 'transcribing');
  assert.equal((await request(first.url, `/api/songs/${queued.id}`)).body.status, 'queued');
  await first.close();

  const second = await servers.start(dataDir);
  const interrupted = [
    { ...queued, status: 'error', error: 'interrupted' },
    { ...inFlight, status: 'error', error: 'interrupted' },
  ];
  assert.deepEqual((await request(second.url, '/api/songs')).body, interrupted);
  assertError(await request(second.url, `/api/songs/${inFlight.id}/notes`), 409);

  const later = await addReadySong(second.url);
  assert.deepEqual((await request(second.url, '/api/songs')).body, [later, ...interrupted]);
});

test('songs, edits (title, key override, transpose), notes and audio persist across createApp instances on the same data dir', async () => {
  const dataDir = await servers.dataDir();
  const first = await servers.start(dataDir, failingProcessSong);
  const ready = await addReadySong(first.url);
  await delay(5);
  const { body: broken } = await postUrl(first.url, FAILING_URL);
  await waitForStatus(first.url, broken.id, 'error');
  const patch = { title: 'Renamed', keyOverride: { tonic: 0, mode: 'major' }, transpose: -3 };
  assert.equal((await sendJson(first.url, 'PATCH', `/api/songs/${ready.id}`, patch)).status, 200);
  const listedBeforeRestart = (await request(first.url, '/api/songs')).body;
  await first.close();

  const second = await servers.start(dataDir);
  const list = await request(second.url, '/api/songs');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body, listedBeforeRestart);
  assert.deepEqual(
    list.body.map((song: { id: string }) => song.id),
    [broken.id, ready.id],
  );
  assert.deepEqual((await request(second.url, `/api/songs/${ready.id}`)).body, {
    ...ready,
    ...patch,
  });
  assert.deepEqual((await request(second.url, `/api/songs/${ready.id}/notes`)).body, SAMPLE_NOTES);
  const audio = await fetch(`${second.url}/api/songs/${ready.id}/audio`);
  assert.equal(audio.status, 200);
  assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), AUDIO_BYTES);
});

test('a transpose removed with 0 is still absent after a restart', async () => {
  const dataDir = await servers.dataDir();
  const first = await servers.start(dataDir);
  const ready = await addReadySong(first.url);
  const path = `/api/songs/${ready.id}`;
  assert.equal((await sendJson(first.url, 'PATCH', path, { transpose: 6 })).status, 200);
  assert.equal((await sendJson(first.url, 'PATCH', path, { transpose: 0 })).status, 200);
  await first.close();

  const second = await servers.start(dataDir);
  const restored = (await request(second.url, path)).body;
  assert.equal(Object.hasOwn(restored, 'transpose'), false);
  assert.deepEqual(restored, ready);
});

for (const notes of [SAMPLE_NOTES, UNPEDALLED_NOTES]) {
  test(`the ${notes.pedals.length} pedal intervals supplied by processSong are in notes.json on disk and served after a restart`, async () => {
    const dataDir = await servers.dataDir();
    const first = await servers.start(dataDir, (job) => finishJob(job, undefined, notes));
    const ready = await addReadySong(first.url);
    await first.close();

    const second = await servers.start(dataDir);
    const onDisk = JSON.parse(await readFile(join(dataDir, 'songs', ready.id, 'notes.json'), 'utf8'));
    assert.deepEqual(onDisk.pedals, notes.pedals);
    const served = await request(second.url, `/api/songs/${ready.id}/notes`);
    assert.equal(served.status, 200);
    assert.deepEqual(served.body, notes);
  });
}

test('song directories whose meta.json is unparsable or missing are skipped, and the healthy songs are still served', async () => {
  const dataDir = await servers.dataDir();
  const first = await servers.start(dataDir);
  const older = await addReadySong(first.url, 'https://youtu.be/older');
  const garbled = await addReadySong(first.url, 'https://youtu.be/garbled');
  const metaless = await addReadySong(first.url, 'https://youtu.be/metaless');
  const newer = await addReadySong(first.url, 'https://youtu.be/newer');
  await first.close();

  await writeFile(join(dataDir, 'songs', garbled.id, 'meta.json'), '{"id": "trunca\u0000ted,,');
  await rm(join(dataDir, 'songs', metaless.id, 'meta.json'));

  const second = await servers.start(dataDir);
  const list = await request(second.url, '/api/songs');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body, [newer, older]);
  await assertNoSuchSong(second.url, garbled.id);
  await assertNoSuchSong(second.url, metaless.id);

  assert.deepEqual((await request(second.url, `/api/songs/${older.id}`)).body, older);
  assert.deepEqual((await request(second.url, `/api/songs/${newer.id}/notes`)).body, SAMPLE_NOTES);
});
