import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { SongMeta } from '../shared/types.ts';
import type { ProcessSong } from '../src/app.ts';
import {
  AUDIO_BYTES,
  SAMPLE_NOTES,
  UNKNOWN_ID,
  UNPEDALLED_NOTES,
  YOUTUBE_URL,
  addReadySong,
  assertError,
  assertNoSuchSong,
  finishJob,
  postUrl,
  request,
  sendJson,
  useTestServers,
  waitForStatus,
} from './helpers.ts';

type Job = Parameters<ProcessSong>[0];

const UPLOAD_BYTES = Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x10, 0x20, 0x30]);
const UPLOAD_NAME = 'nocturne.mp3';
/** Far above UPLOAD_BYTES plus multipart framing, far below OVERSIZED_UPLOAD. */
const UPLOAD_LIMIT = 1024;
const OVERSIZED_UPLOAD = new Uint8Array(UPLOAD_LIMIT * 4).fill(0x55);

const servers = useTestServers();

function upload(base: string, field: string, bytes: Uint8Array = UPLOAD_BYTES) {
  const form = new FormData();
  form.append(field, new Blob([bytes]), UPLOAD_NAME);
  return request(base, '/api/songs', { method: 'POST', body: form });
}

/** The entries of dataDir/uploads; a directory that does not exist holds nothing. */
async function leftoverUploads(dataDir: string): Promise<string[]> {
  try {
    return await readdir(join(dataDir, 'uploads'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

function sendMalformedJson(base: string, method: string, path: string) {
  return request(base, path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: '{"url": ',
  });
}

/** A processSong that records each job it is handed (and the uploaded bytes, if any). */
function recordingProcessSong() {
  const jobs: Job[] = [];
  const uploads: Uint8Array[] = [];
  const processSong: ProcessSong = async (job) => {
    jobs.push(job);
    if (job.uploadPath) uploads.push(new Uint8Array(await readFile(job.uploadPath)));
    return finishJob(job);
  };
  return { jobs, uploads, processSong };
}

/** Asserts that each PATCH body is answered with 400 and that the song still reads back as `song`. */
async function assertPatchesRejected(base: string, song: SongMeta, patches: unknown[]): Promise<void> {
  for (const patch of patches) {
    const res = await sendJson(base, 'PATCH', `/api/songs/${song.id}`, patch);
    assert.equal(res.status, 400, JSON.stringify(patch));
    assertError(res, 400);
  }
  assert.deepEqual((await request(base, `/api/songs/${song.id}`)).body, song);
}

/** A ready song the user has already transposed, so a rejected PATCH that still wrote something would show. */
async function addTransposedSong(base: string, transpose: number): Promise<SongMeta> {
  const song = await addReadySong(base);
  const res = await sendJson(base, 'PATCH', `/api/songs/${song.id}`, { transpose });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ...song, transpose });
  return res.body;
}

// POST /api/songs

test('POST /api/songs with a YouTube URL returns 201 and a queued song titled with the URL', async () => {
  const { url } = await servers.start(await servers.dataDir(), servers.held().processSong);
  const res = await postUrl(url);

  assert.equal(res.status, 201);
  assert.equal(typeof res.body.id, 'string');
  assert.notEqual(res.body.id, '');
  assert.equal(res.body.title, YOUTUBE_URL);
  assert.deepEqual(res.body.source, { kind: 'youtube', url: YOUTUBE_URL });
  assert.equal(res.body.status, 'queued');
  assert.equal(new Date(res.body.createdAt).toISOString(), res.body.createdAt);
});

test('POST /api/songs accepts every single-video URL form on the allowed hosts over http and https', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const links = [
    'https://youtube.com/watch?v=abc',
    'https://www.youtube.com/watch?v=abc',
    'https://m.youtube.com/watch?v=abc',
    'https://music.youtube.com/watch?v=abc',
    'http://www.youtube.com/watch?v=abc',
    'https://www.youtube.com/watch?t=10&v=abc',
    'https://www.youtube.com/watch?v=abc&list=PL123',
    'https://youtube.com/shorts/abc',
    'https://www.youtube.com/shorts/abc',
    'https://m.youtube.com/shorts/abc',
    'https://www.youtube.com/live/abc',
    'https://music.youtube.com/live/abc',
    'https://youtu.be/abc',
    'https://youtu.be/abc?t=42',
    'http://youtu.be/abc',
  ];
  for (const link of links) {
    assert.equal((await postUrl(url, link)).status, 201, link);
  }
});

test('POST /api/songs hands the job its id, its existing song directory and the source', async () => {
  const dataDir = await servers.dataDir();
  const recorder = recordingProcessSong();
  const { url } = await servers.start(dataDir, recorder.processSong);
  const { body } = await postUrl(url);
  await waitForStatus(url, body.id, 'ready');

  assert.equal(recorder.jobs.length, 1);
  const [job] = recorder.jobs;
  assert.equal(job.id, body.id);
  assert.equal(resolve(job.dir), resolve(join(dataDir, 'songs', body.id)));
  assert.ok((await stat(job.dir)).isDirectory());
  assert.deepEqual(job.source, { kind: 'youtube', url: YOUTUBE_URL });
  assert.equal(job.uploadPath, undefined);
});

test('POST /api/songs with a multipart file returns 201 and a queued song titled with the filename', async () => {
  const { url } = await servers.start(await servers.dataDir(), servers.held().processSong);
  const res = await upload(url, 'file');

  assert.equal(res.status, 201);
  assert.equal(res.body.title, UPLOAD_NAME);
  assert.deepEqual(res.body.source, { kind: 'upload', filename: UPLOAD_NAME });
  assert.equal(res.body.status, 'queued');
});

test('POST /api/songs passes the uploaded file to the job as uploadPath', async () => {
  const recorder = recordingProcessSong();
  const { url } = await servers.start(await servers.dataDir(), recorder.processSong);
  const { body } = await upload(url, 'file');
  await waitForStatus(url, body.id, 'ready');

  assert.deepEqual(recorder.jobs[0].source, { kind: 'upload', filename: UPLOAD_NAME });
  assert.deepEqual(recorder.uploads, [UPLOAD_BYTES]);
});

test('POST /api/songs accepts an upload smaller than maxUploadBytes', async () => {
  const { url } = await servers.start(await servers.dataDir(), undefined, { maxUploadBytes: UPLOAD_LIMIT });
  const res = await upload(url, 'file');

  assert.equal(res.status, 201);
  assert.deepEqual(res.body.source, { kind: 'upload', filename: UPLOAD_NAME });
});

test('POST /api/songs rejects an upload larger than maxUploadBytes with 413, creates no song and leaves no file in uploads', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir, undefined, { maxUploadBytes: UPLOAD_LIMIT });

  assertError(await upload(url, 'file', OVERSIZED_UPLOAD), 413);

  assert.deepEqual((await request(url, '/api/songs')).body, []);
  assert.deepEqual(await readdir(join(dataDir, 'songs')), []);
  assert.deepEqual(await leftoverUploads(dataDir), []);
});

test('POST /api/songs rejects missing and invalid URLs with 400 and creates nothing', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const bodies = [
    {},
    { url: '' },
    { url: 123 },
    { url: 'not a url' },
    { url: 'www.youtube.com/watch?v=abc' },
    { url: 'ftp://www.youtube.com/watch?v=abc' },
    { url: 'https://vimeo.com/12345' },
    { url: 'https://notyoutube.com/watch?v=abc' },
    { url: 'https://youtube.com.evil.example/watch?v=abc' },
    { url: 'https://evil.example/?next=https://youtu.be/abc' },
  ];
  for (const body of bodies) {
    assertError(await sendJson(url, 'POST', '/api/songs', body), 400);
  }
  assert.deepEqual((await request(url, '/api/songs')).body, []);
});

test('POST /api/songs rejects YouTube URLs that are not a single video with 400 and creates nothing', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const links = [
    'https://www.youtube.com/playlist?list=PL123',
    'https://music.youtube.com/playlist?list=PL123',
    'https://www.youtube.com/@somechannel',
    'https://www.youtube.com/channel/UC123',
    'https://www.youtube.com/watch',
    'https://www.youtube.com/watch?list=PL123',
    'https://www.youtube.com/shorts',
    'https://www.youtube.com/shorts/',
    'https://www.youtube.com/live',
    'https://www.youtube.com/live/',
    'https://www.youtube.com',
    'https://www.youtube.com/',
    'https://youtube.com',
    'https://m.youtube.com/',
    'https://youtu.be',
    'https://youtu.be/',
  ];
  for (const link of links) {
    const res = await postUrl(url, link);
    assert.equal(res.status, 400, link);
    assertError(res, 400);
  }
  assert.deepEqual((await request(url, '/api/songs')).body, []);
});

test('POST /api/songs with no body returns 400', async () => {
  const { url } = await servers.start(await servers.dataDir());
  assertError(await request(url, '/api/songs', { method: 'POST' }), 400);
});

test('POST /api/songs with a malformed JSON body returns 400 and creates nothing', async () => {
  const { url } = await servers.start(await servers.dataDir());
  assertError(await sendMalformedJson(url, 'POST', '/api/songs'), 400);
  assert.deepEqual((await request(url, '/api/songs')).body, []);
});

test('POST /api/songs with multipart data but no file returns 400', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const form = new FormData();
  form.append('note', 'no file here');
  assertError(await request(url, '/api/songs', { method: 'POST', body: form }), 400);
});

test('POST /api/songs with a file under another field name returns 400', async () => {
  const { url } = await servers.start(await servers.dataDir());
  assertError(await upload(url, 'audio'), 400);
  assert.deepEqual((await request(url, '/api/songs')).body, []);
});

// GET /api/songs

test('GET /api/songs returns an empty list for a new data dir', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const res = await request(url, '/api/songs');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, []);
});

test('GET /api/songs lists songs newest first', async () => {
  const { url } = await servers.start(await servers.dataDir(), servers.held().processSong);
  const ids: string[] = [];
  for (const n of [1, 2, 3]) {
    ids.push((await postUrl(url, `https://youtu.be/song${n}`)).body.id);
    await delay(5);
  }
  const res = await request(url, '/api/songs');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((song: { id: string }) => song.id), ids.toReversed());
});

// GET /api/songs/:id

test('GET /api/songs/:id returns the song meta', async () => {
  const { url } = await servers.start(await servers.dataDir(), servers.held().processSong);
  const created = await postUrl(url);
  const res = await request(url, `/api/songs/${created.body.id}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, created.body);
});

test('GET /api/songs/:id returns 404 for an unknown id', async () => {
  const { url } = await servers.start(await servers.dataDir());
  assertError(await request(url, `/api/songs/${UNKNOWN_ID}`), 404);
});

// GET /api/songs/:id/notes

test('GET /api/songs/:id/notes returns the NotesFile once the song is ready', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  const res = await request(url, `/api/songs/${song.id}/notes`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, SAMPLE_NOTES);
});

for (const notes of [SAMPLE_NOTES, UNPEDALLED_NOTES]) {
  test(`GET /api/songs/:id/notes returns the ${notes.pedals.length} pedal intervals exactly as processSong supplied them`, async () => {
    const { url } = await servers.start(await servers.dataDir(), (job) => finishJob(job, undefined, notes));
    const song = await addReadySong(url);
    const res = await request(url, `/api/songs/${song.id}/notes`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.pedals, notes.pedals);
  });
}

test('GET /api/songs/:id/notes returns 409 while the song is not ready', async () => {
  const { url } = await servers.start(await servers.dataDir(), servers.held().processSong);
  const { body } = await postUrl(url);
  assertError(await request(url, `/api/songs/${body.id}/notes`), 409);
});

test('GET /api/songs/:id/notes returns 404 for an unknown id', async () => {
  const { url } = await servers.start(await servers.dataDir());
  assertError(await request(url, `/api/songs/${UNKNOWN_ID}/notes`), 404);
});

// GET /api/songs/:id/audio

test('GET /api/songs/:id/audio serves the whole audio file', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  const res = await fetch(`${url}/api/songs/${song.id}/audio`);
  assert.equal(res.status, 200);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), AUDIO_BYTES);
});

test('GET /api/songs/:id/audio answers a Range request with 206 and only the requested bytes', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  const res = await fetch(`${url}/api/songs/${song.id}/audio`, { headers: { range: 'bytes=0-3' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 0-3/${AUDIO_BYTES.length}`);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), AUDIO_BYTES.slice(0, 4));
});

test('GET /api/songs/:id/audio returns 404 when the song has no audio file yet', async () => {
  const { url } = await servers.start(await servers.dataDir(), servers.held().processSong);
  const { body } = await postUrl(url);
  assertError(await request(url, `/api/songs/${body.id}/audio`), 404);
});

test('GET /api/songs/:id/audio returns 404 for an unknown id', async () => {
  const { url } = await servers.start(await servers.dataDir());
  assertError(await request(url, `/api/songs/${UNKNOWN_ID}/audio`), 404);
});

// PATCH /api/songs/:id

test('PATCH /api/songs/:id updates the title', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  const res = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, { title: 'Gymnopédie No. 1' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ...song, title: 'Gymnopédie No. 1' });
  assert.deepEqual((await request(url, `/api/songs/${song.id}`)).body, res.body);
});

test('PATCH /api/songs/:id sets a key override and clears it with null', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  const keyOverride = { tonic: 2, mode: 'minor' };

  const set = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, { keyOverride });
  assert.equal(set.status, 200);
  assert.deepEqual(set.body, { ...song, keyOverride });
  assert.deepEqual((await request(url, `/api/songs/${song.id}`)).body, set.body);

  const cleared = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, { keyOverride: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.keyOverride, undefined);
  assert.deepEqual((await request(url, `/api/songs/${song.id}`)).body, song);
});

test('PATCH /api/songs/:id updates title and key override together', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  const patch = { title: 'Renamed', keyOverride: { tonic: 11, mode: 'major' } };
  const res = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, patch);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ...song, ...patch });
});

test('PATCH /api/songs/:id with only a transpose stores every integer from -6 to 6 except 0 and returns it', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  for (const transpose of [-6, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 6]) {
    const res = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, { transpose });
    assert.equal(res.status, 200, `transpose ${transpose}`);
    assert.deepEqual(res.body, { ...song, transpose });
    assert.deepEqual((await request(url, `/api/songs/${song.id}`)).body, res.body);
  }
});

test('PATCH /api/songs/:id with transpose 0 removes the stored transpose from the response and later GETs', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const transposed = await addTransposedSong(url, -2);
  const { transpose: _removed, ...song } = transposed;

  const res = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, { transpose: 0 });
  assert.equal(res.status, 200);
  assert.equal(Object.hasOwn(res.body, 'transpose'), false);
  assert.deepEqual(res.body, song);

  const fetched = (await request(url, `/api/songs/${song.id}`)).body;
  assert.equal(Object.hasOwn(fetched, 'transpose'), false);
  assert.deepEqual(fetched, song);
});

test('PATCH /api/songs/:id with transpose 0 on a song that was never transposed returns it without a transpose', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);

  const res = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, { transpose: 0 });
  assert.equal(res.status, 200);
  assert.equal(Object.hasOwn(res.body, 'transpose'), false);
  assert.deepEqual(res.body, song);
  assert.deepEqual((await request(url, `/api/songs/${song.id}`)).body, song);
});

test('PATCH /api/songs/:id updates title, key override and transpose together', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  const patch = { title: 'Renamed', keyOverride: { tonic: 11, mode: 'major' }, transpose: 4 };
  const res = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, patch);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ...song, ...patch });
  assert.deepEqual((await request(url, `/api/songs/${song.id}`)).body, res.body);
});

test('PATCH /api/songs/:id leaves a stored transpose alone when only the title or key override changes', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addTransposedSong(url, 5);
  const patch = { title: 'Renamed', keyOverride: { tonic: 9, mode: 'minor' } };
  const res = await sendJson(url, 'PATCH', `/api/songs/${song.id}`, patch);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ...song, ...patch });
});

test('PATCH /api/songs/:id rejects empty and invalid bodies with 400 and leaves the song unchanged', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  await assertPatchesRejected(url, song, [
    {},
    { artist: 'none of title, keyOverride or transpose' },
    { title: '' },
    { title: '   ' },
    { title: ' \t\n' },
    { title: 42 },
    { keyOverride: 'C major' },
    { keyOverride: { tonic: 0 } },
    { keyOverride: { mode: 'major' } },
    { keyOverride: { tonic: 12, mode: 'major' } },
    { keyOverride: { tonic: -1, mode: 'minor' } },
    { keyOverride: { tonic: 1.5, mode: 'major' } },
    { keyOverride: { tonic: '0', mode: 'major' } },
    { keyOverride: { tonic: 0, mode: 'dorian' } },
    { title: 'Valid title', keyOverride: { tonic: 99, mode: 'major' } },
    { title: '   ', keyOverride: { tonic: 0, mode: 'major' } },
  ]);
});

test('PATCH /api/songs/:id rejects out-of-range, fractional and non-number transposes with 400 and leaves the song unchanged', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addTransposedSong(url, 3);
  await assertPatchesRejected(url, song, [
    { transpose: 7 },
    { transpose: -7 },
    { transpose: 1.5 },
    { transpose: '2' },
    { transpose: null },
    { transpose: true },
    { transpose: 7, title: 'Valid title' },
    { transpose: null, keyOverride: { tonic: 0, mode: 'major' } },
  ]);
});

test('PATCH /api/songs/:id rejects a valid transpose sent with an invalid title or key override, changing nothing', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addTransposedSong(url, 3);
  await assertPatchesRejected(url, song, [
    { transpose: 5, title: '   ' },
    { transpose: 5, title: 42 },
    { transpose: 5, keyOverride: { tonic: 99, mode: 'major' } },
    { transpose: 0, keyOverride: 'C major' },
    { transpose: 5, title: 'Valid title', keyOverride: { tonic: 0, mode: 'dorian' } },
  ]);
});

test('PATCH /api/songs/:id with a malformed JSON body returns 400 and leaves the song unchanged', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  assertError(await sendMalformedJson(url, 'PATCH', `/api/songs/${song.id}`), 400);
  assert.deepEqual((await request(url, `/api/songs/${song.id}`)).body, song);
});

test('PATCH /api/songs/:id returns 404 for an unknown id', async () => {
  const { url } = await servers.start(await servers.dataDir());
  assertError(await sendJson(url, 'PATCH', `/api/songs/${UNKNOWN_ID}`, { title: 'x' }), 404);
});

// DELETE /api/songs/:id

test('DELETE /api/songs/:id returns 204, removes the song directory and forgets the song', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const doomed = await addReadySong(url, 'https://youtu.be/doomed');
  const kept = await addReadySong(url, 'https://youtu.be/kept');

  const res = await request(url, `/api/songs/${doomed.id}`, { method: 'DELETE' });
  assert.equal(res.status, 204);
  assert.equal(res.body, undefined);

  await assert.rejects(stat(join(dataDir, 'songs', doomed.id)), { code: 'ENOENT' });
  assert.ok((await stat(join(dataDir, 'songs', kept.id))).isDirectory());
  await assertNoSuchSong(url, doomed.id);
  assert.deepEqual((await request(url, '/api/songs')).body, [kept]);
});

test('DELETE /api/songs/:id returns 404 for an unknown id', async () => {
  const { url } = await servers.start(await servers.dataDir());
  assertError(await request(url, `/api/songs/${UNKNOWN_ID}`, { method: 'DELETE' }), 404);
});

// :id validation

test('every :id route returns 404 for ids that are not a known UUID, including path-traversal shapes', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const song = await addReadySong(url);
  const ids = [
    randomUUID(),
    'no-such-song',
    '123',
    `${song.id}x`,
    song.id.slice(0, -1),
    '..%2F..%2Fetc%2Fpasswd',
    '..%2Findex.json',
    `..%2Fsongs%2F${song.id}`,
    `.%2F${song.id}`,
  ];

  for (const id of ids) {
    await assertNoSuchSong(url, id);
  }

  assert.deepEqual((await request(url, '/api/songs')).body, [song]);
  assert.ok((await stat(join(dataDir, 'songs', song.id))).isDirectory());
  assert.equal((await request(url, `/api/songs/${song.id}/notes`)).status, 200);
});
