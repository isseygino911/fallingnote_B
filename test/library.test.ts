// Tests for the saved-upload routes and the audio sheet list of backend/docs/plans/sheet-list.md.
// Contract details pinned here where the plan leaves them open (agreed with the backend builder):
// - A replacement (same fileName) answers 200 with the same id and a createdAt newer than before.
// - Settings that are not a JSON object (a string, an array, null) are a 400 on PATCH and POST; so are
//   settings over 16 KB and a whitespace-only fileName, musicXml or settings.title.
// - PATCH { title } also sets settings.title; PATCH with neither title nor settings is a 400; without a title
//   a non-empty settings.title sets the title; when both are sent the title wins.
//   An empty or blank settings.title on PATCH keeps the last title, in the settings too.
// - Settings need a `to` key ({ fifths: number, mode: major|minor }), a `direction` (nearest|up|down), integer
//   `octaves`, `shown` (strings) and `clefs` (an object); `from` is optional, and a key when it is there.
// - Only POST takes a large body; PATCH is limited to 64 KB (413 above that).
// - A save whose write fails is a 500: a new upload leaves nothing behind, a replaced one keeps its old score.
// - Errors: 'invalid sheet id' (400) and 'sheet not found' (404).
// - `GET /api/sheets` items are `{ songId, title, transpose, key, madeAt }`; `transpose` is always a number
//   and `key` is left out when the song has none. A sheet whose song directory is gone is not listed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BAD_IDS,
  MUSICXML_TYPE,
  SAMPLE_KEY,
  addReadySheet,
  assertError,
  deleteSheet,
  postSheet,
  request,
  sendJson,
  useTestServers,
  waitForSheet,
} from './helpers.ts';

const servers = useTestServers();

const MUSICXML = '<?xml version="1.0"?>\n<score-partwise><part-list/></score-partwise>\n';
const SETTINGS = {
  title: 'Moonlight',
  to: { fifths: 0, mode: 'major' },
  direction: 'nearest',
  octaves: 0,
  shown: ['P1'],
  clefs: {},
};
const UPLOAD = { fileName: 'moonlight.mid', kind: 'midi', musicXml: MUSICXML, settings: SETTINGS };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Longer than any timestamp resolution, so that a later save has a later createdAt. */
const TICK_MS = 5;

const mediaType = (res: Response) => res.headers.get('content-type')?.split(';')[0].trim();

async function startApp() {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  return { dataDir, url };
}

const save = (url: string, upload: Record<string, unknown> = {}) =>
  sendJson(url, 'POST', '/api/library', { ...UPLOAD, ...upload });

/** Saves an upload, asserts it is new, and returns its meta. */
async function saveNew(url: string, upload: Record<string, unknown> = {}) {
  const res = await save(url, upload);
  assert.equal(res.status, 201);
  return res.body;
}

const list = async (url: string) => (await request(url, '/api/library')).body;
const patch = (url: string, id: string, body: unknown) => sendJson(url, 'PATCH', `/api/library/${id}`, body);
const getMeta = async (url: string, id: string) => (await request(url, `/api/library/${id}`)).body;
const getScore = async (url: string, id: string) => (await fetch(`${url}/api/library/${id}/score`)).text();

/** Settings whose shape the list page could not show. */
const MALFORMED_SETTINGS: Record<string, unknown>[] = [
  { ...SETTINGS, to: undefined },
  { ...SETTINGS, to: 'C' },
  { ...SETTINGS, to: { fifths: '0', mode: 'major' } },
  { ...SETTINGS, to: { fifths: 0, mode: 'dorian' } },
  { ...SETTINGS, from: 'C' },
  { ...SETTINGS, from: { fifths: 0, mode: 'dorian' } },
  { ...SETTINGS, from: null },
  { ...SETTINGS, direction: undefined },
  { ...SETTINGS, direction: 'sideways' },
  { ...SETTINGS, octaves: undefined },
  { ...SETTINGS, octaves: 0.5 },
  { ...SETTINGS, octaves: '1' },
  { ...SETTINGS, shown: undefined },
  { ...SETTINGS, shown: 'P1' },
  { ...SETTINGS, shown: [1] },
  { ...SETTINGS, clefs: undefined },
  { ...SETTINGS, clefs: [] },
  { ...SETTINGS, clefs: null },
];

// POST /api/library

test('POST /api/library returns 201 with the meta of a new upload, titled by settings.title', async () => {
  const { url } = await startApp();

  const res = await save(url);

  assert.equal(res.status, 201);
  assert.match(res.body.id, UUID);
  assert.equal(res.body.title, SETTINGS.title);
  assert.equal(res.body.fileName, UPLOAD.fileName);
  assert.equal(res.body.kind, 'midi');
  assert.deepEqual(res.body.settings, SETTINGS);
  assert.ok(Number.isFinite(Date.parse(res.body.createdAt)), `createdAt ${res.body.createdAt}`);
  assert.equal(res.body.musicXml, undefined);
});

test('POST /api/library accepts every kind of upload', async () => {
  const { url } = await startApp();

  for (const kind of ['pdf', 'picture', 'musicxml', 'mxl', 'midi']) {
    const res = await save(url, { kind, fileName: `file.${kind}` });
    assert.equal(res.status, 201, kind);
    assert.equal(res.body.kind, kind);
  }
  assert.equal((await list(url)).length, 5);
});

test('POST /api/library with a file name that is already saved replaces it: same id, new score and settings', async () => {
  const { url } = await startApp();
  const first = await saveNew(url);
  await delay(TICK_MS);
  const settings = { ...SETTINGS, title: 'Renamed later', octaves: 1 };
  const musicXml = `${MUSICXML}<!-- second -->`;

  const res = await save(url, { musicXml, settings });

  assert.equal(res.status, 200);
  assert.equal(res.body.id, first.id);
  assert.equal(res.body.title, 'Renamed later');
  assert.deepEqual(res.body.settings, settings);
  assert.ok(Date.parse(res.body.createdAt) > Date.parse(first.createdAt));
  assert.equal(await (await fetch(`${url}/api/library/${first.id}/score`)).text(), musicXml);
  assert.deepEqual((await list(url)).map((item: { id: string }) => item.id), [first.id]);
});

test('POST /api/library keeps uploads with different file names apart', async () => {
  const { url } = await startApp();
  const a = await saveNew(url, { fileName: 'a.mid' });
  const b = await saveNew(url, { fileName: 'b.mid' });

  assert.notEqual(a.id, b.id);
  assert.equal((await list(url)).length, 2);
});

test('POST /api/library takes a large body', async () => {
  const { url } = await startApp();
  const musicXml = `<score-partwise>${'<note/>'.repeat(300_000)}</score-partwise>`;

  const meta = await saveNew(url, { musicXml });

  assert.equal(await (await fetch(`${url}/api/library/${meta.id}/score`)).text(), musicXml);
});

test('POST /api/library returns 400 for a missing, empty, blank or oversized field and saves nothing', async () => {
  const { url } = await startApp();
  const bad: Record<string, unknown>[] = [
    { fileName: undefined },
    { fileName: '' },
    { fileName: '   ' },
    { musicXml: undefined },
    { musicXml: '' },
    { musicXml: ' \n ' },
    { kind: undefined },
    { kind: 'docx' },
    { kind: '' },
    { settings: undefined },
    { settings: null },
    { settings: 'text' },
    { settings: [SETTINGS] },
    { settings: { ...SETTINGS, title: undefined } },
    { settings: { ...SETTINGS, title: '' } },
    { settings: { ...SETTINGS, title: '  ' } },
    { settings: { ...SETTINGS, padding: 'x'.repeat(16 * 1024) } },
  ];

  for (const change of bad) {
    assertError(await save(url, change), 400);
  }

  assert.deepEqual(await list(url), []);
});

test('POST /api/library returns 400 for settings of the wrong shape and saves nothing', async () => {
  const { url } = await startApp();

  for (const settings of MALFORMED_SETTINGS) {
    assertError(await save(url, { settings }), 400);
  }

  assert.deepEqual(await list(url), []);
});

test('POST /api/library whose write fails returns 500 and leaves no directory behind', async (t) => {
  const { dataDir, url } = await startApp();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith('meta.json')) throw new Error('disk full');
    rename(from, to);
  });

  assertError(await save(url), 500);

  assert.deepEqual(await readdir(join(dataDir, 'library')), []);
  assert.deepEqual(await list(url), []);
});

test('POST /api/library whose replacing write fails half way keeps the old score and meta', async (t) => {
  const { url } = await startApp();
  const first = await saveNew(url);
  const writeFileSync = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, data: string) => {
    writeFileSync(file, data.slice(0, data.length / 2));
    throw new Error('disk full');
  });

  assertError(await save(url, { musicXml: `${MUSICXML}<!-- second -->` }), 500);

  assert.equal(await getScore(url, first.id), MUSICXML);
  assert.deepEqual(await list(url), [first]);
});

// GET /api/library

test('GET /api/library lists the uploads newest first', async () => {
  const { url } = await startApp();
  const first = await saveNew(url, { fileName: 'first.mid' });
  await delay(TICK_MS);
  const second = await saveNew(url, { fileName: 'second.mid' });
  await delay(TICK_MS);
  const third = await saveNew(url, { fileName: 'third.mid' });

  assert.deepEqual(await list(url), [third, second, first]);
});

test('GET /api/library lists a replaced upload as the newest', async () => {
  const { url } = await startApp();
  const first = await saveNew(url, { fileName: 'first.mid' });
  await delay(TICK_MS);
  await saveNew(url, { fileName: 'second.mid' });
  await delay(TICK_MS);
  await save(url, { fileName: 'first.mid' });

  assert.deepEqual((await list(url)).map((item: { fileName: string }) => item.fileName), ['first.mid', 'second.mid']);
  assert.equal((await list(url))[0].id, first.id);
});

test('GET /api/library is an empty list when nothing is saved', async () => {
  const { url } = await startApp();

  assert.deepEqual(await request(url, '/api/library'), { status: 200, body: [] });
});

// GET /api/library/:id and /score

test('GET /api/library/:id returns the meta', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  assert.deepEqual(await request(url, `/api/library/${meta.id}`), { status: 200, body: meta });
});

test('GET /api/library/:id/score serves the exact MusicXML sent, with the MusicXML content type', async () => {
  const { url } = await startApp();
  const musicXml = '<?xml version="1.0"?>\n<score-partwise>\n  <part-list/> &amp; “quoted”\n</score-partwise>';
  const meta = await saveNew(url, { musicXml });

  const res = await fetch(`${url}/api/library/${meta.id}/score`);

  assert.equal(res.status, 200);
  assert.equal(mediaType(res), MUSICXML_TYPE);
  assert.equal(await res.text(), musicXml);
});

// PATCH /api/library/:id

test('PATCH /api/library/:id renames the upload, settings.title too, and returns the meta', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  const res = await patch(url, meta.id, { title: 'Nocturne' });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ...meta, title: 'Nocturne', settings: { ...SETTINGS, title: 'Nocturne' } });
  assert.deepEqual(await getMeta(url, meta.id), res.body);
});

test('PATCH /api/library/:id stores the settings as they come, and leaves the score alone', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);
  const settings = {
    ...SETTINGS,
    from: { fifths: 1, mode: 'minor' },
    to: { fifths: 3, mode: 'minor' },
    direction: 'down',
    octaves: -1,
    shown: [],
    extra: { kept: true },
  };

  const res = await patch(url, meta.id, { settings });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.settings, settings);
  assert.deepEqual((await getMeta(url, meta.id)).settings, settings);
  assert.equal(await (await fetch(`${url}/api/library/${meta.id}/score`)).text(), MUSICXML);
});

test('PATCH /api/library/:id with a string settings.title also renames the upload', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  const res = await patch(url, meta.id, { settings: { ...SETTINGS, title: 'From settings' } });

  assert.equal(res.status, 200);
  assert.equal(res.body.title, 'From settings');
  assert.equal((await getMeta(url, meta.id)).title, 'From settings');
});

test('PATCH /api/library/:id with an empty or blank settings.title keeps the last title, in the settings too', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  for (const title of ['', '  ']) {
    const res = await patch(url, meta.id, { settings: { ...SETTINGS, title, octaves: 1 } });

    assert.equal(res.status, 200);
    assert.equal(res.body.title, SETTINGS.title);
    assert.deepEqual(res.body.settings, { ...SETTINGS, octaves: 1 });
    assert.deepEqual(await getMeta(url, meta.id), res.body);
  }
});

test('PATCH /api/library/:id with both a title and a settings.title takes the title for both', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  const res = await patch(url, meta.id, { title: 'Winner', settings: { ...SETTINGS, title: 'Loser' } });

  assert.equal(res.status, 200);
  assert.equal(res.body.title, 'Winner');
  assert.equal(res.body.settings.title, 'Winner');
});

test('PATCH /api/library/:id returns 400 for an empty title and changes nothing', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  for (const title of ['', '  ', 5, null]) {
    assertError(await patch(url, meta.id, { title }), 400);
  }

  assert.deepEqual(await getMeta(url, meta.id), meta);
});

test('PATCH /api/library/:id returns 400 when it carries neither a title nor settings', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  assertError(await patch(url, meta.id, {}), 400);
  assertError(await patch(url, meta.id, { other: 'x' }), 400);

  assert.deepEqual(await getMeta(url, meta.id), meta);
});

test('PATCH /api/library/:id returns 400 for settings over 16 KB and keeps the old settings', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);
  const huge = { ...SETTINGS, padding: 'x'.repeat(16 * 1024) };

  assertError(await patch(url, meta.id, { settings: huge }), 400);

  assert.deepEqual((await getMeta(url, meta.id)).settings, SETTINGS);
});

test('PATCH /api/library/:id returns 400 for settings that are not an object', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  for (const settings of ['text', [1], null, 7]) {
    assertError(await patch(url, meta.id, { settings }), 400);
  }

  assert.deepEqual(await getMeta(url, meta.id), meta);
});

test('PATCH /api/library/:id returns 400 for settings of the wrong shape and changes nothing', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  for (const settings of MALFORMED_SETTINGS) {
    assertError(await patch(url, meta.id, { settings }), 400);
  }

  assert.deepEqual(await getMeta(url, meta.id), meta);
});

test('PATCH /api/library/:id returns 413 for a body over 64 KB', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  assertError(await patch(url, meta.id, { title: 'x'.repeat(64 * 1024) }), 413);

  assert.deepEqual(await getMeta(url, meta.id), meta);
});

// DELETE /api/library/:id

test('DELETE /api/library/:id returns 204, then 404 everywhere, and leaves other uploads alone', async () => {
  const { url } = await startApp();
  const doomed = await saveNew(url, { fileName: 'doomed.mid' });
  const kept = await saveNew(url, { fileName: 'kept.mid' });

  const res = await request(url, `/api/library/${doomed.id}`, { method: 'DELETE' });

  assert.equal(res.status, 204);
  assert.equal(res.body, undefined);
  assertError(await request(url, `/api/library/${doomed.id}`), 404);
  assertError(await request(url, `/api/library/${doomed.id}/score`), 404);
  assertError(await request(url, `/api/library/${doomed.id}`, { method: 'DELETE' }), 404);
  assert.deepEqual(await list(url), [kept]);
  assert.equal((await fetch(`${url}/api/library/${kept.id}/score`)).status, 200);
});

test('an upload saved again after it was deleted is a new upload', async () => {
  const { url } = await startApp();
  const first = await saveNew(url);
  await request(url, `/api/library/${first.id}`, { method: 'DELETE' });

  const again = await save(url);

  assert.equal(again.status, 201);
  assert.equal((await list(url)).length, 1);
});

// :id validation

test('every library route returns 400 "invalid sheet id" for an id that is not a UUID', async () => {
  const { url } = await startApp();
  const meta = await saveNew(url);

  for (const id of BAD_IDS) {
    const path = `/api/library/${id}`;
    for (const [method, suffix, body] of [
      ['GET', '', undefined],
      ['GET', '/score', undefined],
      ['PATCH', '', { title: 'x' }],
      ['DELETE', '', undefined],
    ] as const) {
      const res = await request(url, path + suffix, {
        method,
        ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      assertError(res, 400);
      assert.equal(res.body.error, 'invalid sheet id', `${method} ${path}${suffix}`);
    }
  }

  assert.deepEqual(await list(url), [meta]);
});

test('every library route returns 404 "sheet not found" for a UUID nobody saved', async () => {
  const { url } = await startApp();
  const id = randomUUID();
  const path = `/api/library/${id}`;

  for (const res of [
    await request(url, path),
    await request(url, `${path}/score`),
    await patch(url, id, { title: 'x' }),
    await request(url, path, { method: 'DELETE' }),
  ]) {
    assertError(res, 404);
    assert.equal(res.body.error, 'sheet not found');
  }
});

// Persistence

test('saved uploads, their score and their settings survive a new app on the same data dir', async () => {
  const dataDir = await servers.dataDir();
  const first = await servers.start(dataDir);
  const meta = await saveNew(first.url);
  const patched = (await patch(first.url, meta.id, { title: 'Kept title' })).body;
  await first.close();

  const { url } = await servers.start(dataDir);

  assert.deepEqual(await list(url), [patched]);
  assert.deepEqual(await getMeta(url, meta.id), patched);
  assert.equal(await (await fetch(`${url}/api/library/${meta.id}/score`)).text(), MUSICXML);
});

// GET /api/sheets: the ready audio sheets

const listSheets = async (url: string) => {
  const res = await request(url, '/api/sheets');
  assert.equal(res.status, 200);
  return res.body;
};
const songIds = (items: { songId: string }[]) => items.map((item) => item.songId);

test('GET /api/sheets is an empty list when no sheet is made', async () => {
  const { url } = await startApp();

  assert.deepEqual(await listSheets(url), []);
});

test('GET /api/sheets lists a ready sheet with its song title, key, transpose and an ISO madeAt', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir, 'Shifted', -5);
  const before = Date.now();
  await addReadySheet(url, songId);
  const after = Date.now();

  const [item, ...rest] = await listSheets(url);

  assert.deepEqual(rest, []);
  assert.equal(item.songId, songId);
  assert.equal(item.title, 'Shifted');
  assert.equal(item.transpose, -5);
  assert.deepEqual(item.key, SAMPLE_KEY);
  assert.equal(new Date(item.madeAt).toISOString(), item.madeAt);
  assert.ok(Date.parse(item.madeAt) >= before - 1000 && Date.parse(item.madeAt) <= after + 1000, `madeAt ${item.madeAt}`);
});

test('GET /api/sheets reports transpose 0 for a song that has none', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  await addReadySheet(url, await servers.addSong(dataDir));

  const [item] = await listSheets(url);

  assert.equal(item.transpose, 0);
});

test('GET /api/sheets uses the key override of the song, and its current title', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir, 'Before');
  await addReadySheet(url, songId);
  const keyOverride = { tonic: 2, mode: 'minor' };
  assert.equal((await sendJson(url, 'PATCH', `/api/songs/${songId}`, { title: 'After', keyOverride })).status, 200);

  const [item] = await listSheets(url);

  assert.equal(item.title, 'After');
  assert.deepEqual(item.key, keyOverride);
});

test('GET /api/sheets leaves the key out for a song that has none', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir);
  const metaPath = join(dataDir, 'songs', songId, 'meta.json');
  const { detectedKey: _detectedKey, ...meta } = JSON.parse(await readFile(metaPath, 'utf8'));
  await writeFile(metaPath, JSON.stringify(meta));
  await addReadySheet(url, songId);

  const [item] = await listSheets(url);

  assert.equal(item.songId, songId);
  assert.equal('key' in item, false);
});

test('GET /api/sheets lists the newest sheet first', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const older = await servers.addSong(dataDir, 'Older');
  const newer = await servers.addSong(dataDir, 'Newer');
  await addReadySheet(url, older);
  await delay(TICK_MS);
  await addReadySheet(url, newer);

  assert.deepEqual(songIds(await listSheets(url)), [newer, older]);
});

test('GET /api/sheets leaves out sheets that are queued, processing or failed', async () => {
  const held = servers.heldScore();
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, async (songId, dir, signal, transpose, onProgress) => {
    if (transpose === 1) throw new Error('no score');
    await held.makeScore(songId, dir, signal, transpose, onProgress);
  });
  const failing = await servers.addSong(dataDir, 'Failing', 1);
  const running = await servers.addSong(dataDir, 'Running');
  const queued = await servers.addSong(dataDir, 'Queued');
  await postSheet(url, failing);
  await waitForSheet(url, failing, 'failed');
  await postSheet(url, running);
  await postSheet(url, queued);
  await waitForSheet(url, running, 'processing');

  assert.deepEqual(await listSheets(url), []);
});

test('GET /api/sheets drops a sheet that was deleted, and lists the rest', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const doomed = await servers.addSong(dataDir, 'Doomed');
  const kept = await servers.addSong(dataDir, 'Kept');
  await addReadySheet(url, doomed);
  await addReadySheet(url, kept);

  await deleteSheet(url, doomed);

  assert.deepEqual(songIds(await listSheets(url)), [kept]);
});

test('GET /api/sheets does not list a sheet whose song is gone', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const gone = await servers.addSong(dataDir, 'Gone');
  const kept = await servers.addSong(dataDir, 'Kept');
  await addReadySheet(url, gone);
  await addReadySheet(url, kept);
  await rm(join(dataDir, 'songs', gone), { recursive: true });

  assert.deepEqual(songIds(await listSheets(url)), [kept]);
});

test('GET /api/sheets keeps its madeAt across a new app on the same data dir', async () => {
  const dataDir = await servers.dataDir();
  const first = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir);
  await addReadySheet(first.url, songId);
  const [before] = await listSheets(first.url);
  await first.close();

  const { url } = await servers.start(dataDir);

  assert.deepEqual(await listSheets(url), [before]);
});

test('GET /api/sheets is the list, not a sheet id: /api/sheets/<non-UUID> is still a 400', async () => {
  const { url } = await startApp();

  assert.deepEqual(await listSheets(url), []);
  assertError(await request(url, '/api/sheets/not-an-id'), 400);
});
