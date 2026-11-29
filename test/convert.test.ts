// Tests for POST /api/convert in docs/plans/transpose-sheet.md, with a fake `convert` injected into
// createApp (no Java or Python runs). Details pinned here where the plan leaves them open:
//
// - `convert(kind, input, signal, onProgress)` is handed the upload's absolute path `<dataDir>/uploads/<uuid><ext>`,
//   where `<ext>` is the extension of `name` (compared case-insensitively here), and the file already holds the
//   request body when convert is called.
// - A bad name or an empty body is answered with a plain JSON error before anything streams. Once the conversion
//   has started the answer is 200 `application/x-ndjson`: `{"progress": n}` lines, then one final line,
//   `{"musicXml": "..."}` or `{"error": "...", "status": 422 | 500}`.
// - An error with a `status` other than 422 (say 404) is still a 500.
// - 413 is only checked for its status; the error body is whatever the framework sends.
// - The upload file is gone shortly after the response (the test polls), not necessarily before it.
// - The name is checked before the body, but a request with a bad name and an empty body is not tested.
// - The conversion queue is shared with the score jobs, as in the sheet backend before the merge.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { assertError, getSheet, postSheet, until, useTestServers, waitForSheet } from './helpers.ts';
import type { Convert, MakeScore } from './helpers.ts';

const servers = useTestServers();

/** Long enough for a wrongly started job to have started, or for the server to notice a closed socket. */
const SETTLE_MS = 100;
const LIMIT_BYTES = 50 * 1024 * 1024;
const BYTES = Buffer.from([0, 1, 2, 250, 251, 252, 10, 13, 0, 255]);
const MUSICXML_RESULT = '<score-partwise version="4.0"><!-- é --></score-partwise>';

interface Call {
  kind: Parameters<Convert>[0];
  input: string;
  signal: AbortSignal;
  /** what the upload file held at the moment convert was called */
  content: Buffer;
}

/** A fake convert that records each call (including the file's content) and answers with `answer(call)`. */
function recordingConvert(answer: (call: Call) => Promise<string> = async () => MUSICXML_RESULT) {
  const calls: Call[] = [];
  const convert: Convert = async (kind, input, signal) => {
    const call = { kind, input, signal, content: await readFile(input) };
    calls.push(call);
    return answer(call);
  };
  return { calls, convert };
}

/** Starts an app with the given fake convert; returns its url, its data dir and its uploads directory. */
async function startConverting(convert: Convert, makeScore?: MakeScore) {
  const dataDir = await servers.dataDir();
  const { url } = await servers.startConverting(dataDir, convert, makeScore);
  return { url, dataDir, uploads: join(dataDir, 'uploads') };
}

function postConvert(url: string, name: string | undefined, body: Uint8Array = BYTES, init: RequestInit = {}): Promise<Response> {
  const query = name === undefined ? '' : `?name=${encodeURIComponent(name)}`;
  return fetch(`${url}/api/convert${query}`, { method: 'POST', body, ...init });
}

async function errorOf(res: Response): Promise<{ status: number; body: any }> {
  return { status: res.status, body: await res.json() };
}

/** The lines of an NDJSON answer, parsed. */
async function ndjsonOf(res: Response): Promise<any[]> {
  const text = await res.text();
  assert.equal(text.endsWith('\n'), true, 'every NDJSON line ends with a newline');
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

const mediaType = (res: Response) => res.headers.get('content-type')?.split(';')[0].trim();

const uploadsEmpty = async (uploads: string) => (await readdir(uploads).catch(() => [])).length === 0;

async function untilUploadsEmpty(uploads: string): Promise<void> {
  await until(() => uploadsEmpty(uploads), 'the uploads directory to be empty');
}

/** A node:http POST, because fetch does not allow the Host and Origin headers to be set. */
function rawPost(url: string, name: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${url}/api/convert?name=${name}`, { method: 'POST', headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(BYTES);
  });
}

// The kind, by extension

const KINDS: [string, Call['kind']][] = [
  ['song.mid', 'midi'],
  ['song.midi', 'midi'],
  ['SONG.MID', 'midi'],
  ['song.pdf', 'scan'],
  ['song.png', 'scan'],
  ['song.jpg', 'scan'],
  ['song.jpeg', 'scan'],
  ['PAGE.PNG', 'scan'],
  ['Page.JpEg', 'scan'],
  ['song.mxl', 'mxl'],
  ['SONG.MXL', 'mxl'],
  ['my song (1) é.mxl', 'mxl'],
];

for (const [name, kind] of KINDS) {
  test(`POST /api/convert?name=${name} converts it as ${kind}, from a file holding the body`, async () => {
    const { calls, convert } = recordingConvert();
    const { url, uploads } = await startConverting(convert);

    const res = await postConvert(url, name);

    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, kind);
    assert.deepEqual(calls[0].content, BYTES);
    assert.equal(extname(calls[0].input).toLowerCase(), extname(name).toLowerCase());
    assert.equal(calls[0].input.startsWith(`${uploads}/`), true, calls[0].input);
  });
}

test('POST /api/convert takes the body whatever its Content-Type says', async () => {
  const { calls, convert } = recordingConvert();
  const { url } = await startConverting(convert);

  const res = await postConvert(url, 'song.pdf', BYTES, { headers: { 'content-type': 'text/plain' } });

  assert.equal(res.status, 200);
  assert.deepEqual(calls[0].content, BYTES);
});

// Failures before convert

for (const name of ['notes.txt', 'score.musicxml', 'score.xml', 'noextension', 'song.mid.txt', '', undefined]) {
  test(`POST /api/convert with name ${JSON.stringify(name)} is 400 unsupported file type and converts nothing`, async () => {
    const { calls, convert } = recordingConvert();
    const { url, uploads } = await startConverting(convert);

    const res = await postConvert(url, name);

    assert.equal(mediaType(res), 'application/json');
    const answer = await errorOf(res);
    assertError(answer, 400);
    assert.equal(answer.body.error, 'unsupported file type');
    assert.equal(calls.length, 0);
    await untilUploadsEmpty(uploads);
  });
}

test('POST /api/convert with an empty body is 400 empty file and converts nothing', async () => {
  const { calls, convert } = recordingConvert();
  const { url, uploads } = await startConverting(convert);

  const res = await postConvert(url, 'song.pdf', new Uint8Array());

  assert.equal(mediaType(res), 'application/json');
  const answer = await errorOf(res);
  assertError(answer, 400);
  assert.equal(answer.body.error, 'empty file');
  assert.equal(calls.length, 0);
  await untilUploadsEmpty(uploads);
});

test('POST /api/convert with a body over 50 MB is 413 and converts nothing', async () => {
  const { calls, convert } = recordingConvert();
  const { url, uploads } = await startConverting(convert);

  const res = await postConvert(url, 'song.pdf', Buffer.alloc(LIMIT_BYTES + 1, 1));

  assert.equal(res.status, 413);
  assert.equal(calls.length, 0);
  await untilUploadsEmpty(uploads);
});

// The answer

test('POST /api/convert answers 200 as application/x-ndjson with the MusicXML as its one final line', async () => {
  const { convert } = recordingConvert();
  const { url } = await startConverting(convert);

  const res = await postConvert(url, 'song.mxl');

  assert.equal(res.status, 200);
  assert.equal(mediaType(res), 'application/x-ndjson');
  assert.deepEqual(await ndjsonOf(res), [{ musicXml: MUSICXML_RESULT }]);
});

test('POST /api/convert streams each progress fraction convert reports before the MusicXML', async () => {
  const { url } = await startConverting(async (_kind, _input, _signal, onProgress) => {
    onProgress(0.25);
    onProgress(0.5);
    onProgress(1);
    return MUSICXML_RESULT;
  });

  const lines = await ndjsonOf(await postConvert(url, 'song.pdf'));

  assert.deepEqual(lines, [{ progress: 0.25 }, { progress: 0.5 }, { progress: 1 }, { musicXml: MUSICXML_RESULT }]);
});

test('POST /api/convert sends a progress line while convert is still running', async () => {
  const gate = servers.latch();
  const { url } = await startConverting(async (_kind, _input, _signal, onProgress) => {
    onProgress(0.4);
    await gate.opened;
    return MUSICXML_RESULT;
  });

  const res = await postConvert(url, 'song.mid');
  const reader = res.body!.getReader();
  const first = await reader.read();

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(first.value)), { progress: 0.4 });
  gate.open();
  await reader.cancel();
});

test('POST /api/convert ends the stream with a 422 error line when convert rejects with a status 422 error', async () => {
  const { convert } = recordingConvert(async () => {
    throw Object.assign(new Error('no music was recognised'), { status: 422 });
  });
  const { url } = await startConverting(convert);

  const res = await postConvert(url, 'song.png');

  assert.equal(res.status, 200);
  assert.deepEqual(await ndjsonOf(res), [{ error: 'no music was recognised', status: 422 }]);
});

test('POST /api/convert ends the stream with a 500 error line when convert rejects with any other error', async () => {
  let failure: Error = new Error('Audiveris crashed');
  const { convert } = recordingConvert(async () => {
    throw failure;
  });
  const { url } = await startConverting(convert);

  assert.deepEqual(await ndjsonOf(await postConvert(url, 'song.png')), [{ error: 'Audiveris crashed', status: 500 }]);

  failure = Object.assign(new Error('some other status'), { status: 404 });
  assert.deepEqual(await ndjsonOf(await postConvert(url, 'song.png')), [{ error: 'some other status', status: 500 }]);
});

test('POST /api/convert keeps the progress lines sent before a failure', async () => {
  const { url } = await startConverting(async (_kind, _input, _signal, onProgress) => {
    onProgress(0.3);
    throw new Error('Audiveris crashed');
  });

  assert.deepEqual(await ndjsonOf(await postConvert(url, 'song.png')), [
    { progress: 0.3 },
    { error: 'Audiveris crashed', status: 500 },
  ]);
});

// The upload file

test('POST /api/convert leaves no upload behind after success and after failure', async () => {
  let fail = false;
  const { convert } = recordingConvert(async () => {
    if (fail) throw new Error('boom');
    return MUSICXML_RESULT;
  });
  const { url, uploads } = await startConverting(convert);

  assert.equal((await postConvert(url, 'a.mid')).status, 200);
  await untilUploadsEmpty(uploads);
  fail = true;
  assert.deepEqual(await ndjsonOf(await postConvert(url, 'b.mid')), [{ error: 'boom', status: 500 }]);
  await untilUploadsEmpty(uploads);
});

test('the uploads directory is emptied at startup', async () => {
  const dataDir = await servers.dataDir();
  const uploads = join(dataDir, 'uploads');
  await mkdir(uploads);
  await writeFile(join(uploads, 'stale.pdf'), BYTES);

  await servers.startConverting(dataDir, recordingConvert().convert);

  assert.deepEqual(await readdir(uploads), []);
});

// The queue

test('POST /api/convert waits for a running score job before it converts', async () => {
  const held = servers.heldScore();
  const { calls, convert } = recordingConvert();
  const { url, dataDir } = await startConverting(convert, held.makeScore);
  const songId = await servers.addSong(dataDir);
  assert.equal((await postSheet(url, songId)).status, 202);
  await waitForSheet(url, songId, 'processing');

  const pending = postConvert(url, 'song.mid');
  await delay(SETTLE_MS);
  assert.equal(calls.length, 0);

  held.release();
  assert.equal((await pending).status, 200);
  assert.equal(calls.length, 1);
});

test('a score job waits for a running conversion before it starts', async () => {
  const gate = servers.latch();
  const { calls, convert } = recordingConvert(async () => {
    await gate.opened;
    return MUSICXML_RESULT;
  });
  const { url, dataDir } = await startConverting(convert);
  const pending = postConvert(url, 'song.mid');
  await until(() => calls.length === 1, 'the conversion to start');
  const songId = await servers.addSong(dataDir);

  assert.equal((await postSheet(url, songId)).status, 202);
  await delay(SETTLE_MS);
  assert.equal((await getSheet(url, songId)).status, 'queued');

  gate.open();
  assert.equal((await pending).status, 200);
  assert.equal((await waitForSheet(url, songId, 'ready', 'failed')).status, 'ready');
});

test('conversions run one at a time', async () => {
  let active = 0;
  let most = 0;
  const { convert } = recordingConvert(async () => {
    active += 1;
    most = Math.max(most, active);
    await delay(30);
    active -= 1;
    return MUSICXML_RESULT;
  });
  const { url } = await startConverting(convert);

  const results = await Promise.all(['a.mid', 'b.pdf', 'c.mxl'].map((name) => postConvert(url, name)));

  assert.deepEqual(results.map((res) => res.status), [200, 200, 200]);
  assert.equal(most, 1);
});

// The client going away

test('a client that disconnects aborts the signal given to convert and its upload is removed', async () => {
  const gate = servers.latch();
  const { calls, convert } = recordingConvert(() => gate.opened.then(() => MUSICXML_RESULT));
  const { url, uploads } = await startConverting(convert);
  const client = new AbortController();
  const pending = postConvert(url, 'song.pdf', BYTES, { signal: client.signal });
  await until(() => calls.length === 1, 'the conversion to start');
  assert.equal(calls[0].signal.aborted, false);

  client.abort();

  await assert.rejects(pending);
  await until(() => calls[0].signal.aborted, 'the signal to be aborted');
  gate.open();
  await untilUploadsEmpty(uploads);
});

test('a job still waiting in the queue is skipped when its client disconnects', async () => {
  const gate = servers.latch();
  const { calls, convert } = recordingConvert(() => gate.opened.then(() => MUSICXML_RESULT));
  const { url, uploads } = await startConverting(convert);
  const first = postConvert(url, 'first.pdf');
  await until(() => calls.length === 1, 'the first conversion to start');
  const client = new AbortController();
  const second = postConvert(url, 'second.pdf', BYTES, { signal: client.signal });
  await delay(SETTLE_MS);

  client.abort();
  await assert.rejects(second);
  // the server learns of the closed socket a moment after the client does
  await delay(SETTLE_MS);
  gate.open();

  assert.equal((await first).status, 200);
  await delay(SETTLE_MS);
  assert.equal(calls.length, 1);
  await untilUploadsEmpty(uploads);
});

// The host/origin guard

test('POST /api/convert is 403 on a disallowed Host or another origin, and converts nothing', async () => {
  const { calls, convert } = recordingConvert();
  const { url } = await startConverting(convert);

  assert.equal(await rawPost(url, 'song.pdf', { host: 'evil.example' }), 403);
  assert.equal(await rawPost(url, 'song.pdf', { origin: 'http://evil.example' }), 403);
  assert.equal(calls.length, 0);
});

test('POST /api/convert accepts an Origin that matches the Host', async () => {
  const { calls, convert } = recordingConvert();
  const { url } = await startConverting(convert);

  assert.equal(await rawPost(url, 'song.pdf', { origin: url }), 200);
  assert.equal(calls.length, 1);
});
