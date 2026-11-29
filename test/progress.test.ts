// Progress of song and score jobs. `setStatus(status, progress)` and makeScore's `onProgress(fraction)` report
// 0..1 of the whole job; GET shows the latest value while the job runs, and meta.json is rewritten only when
// Math.floor(progress * 100) changes, so a flood of tiny updates does not hammer the disk.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProcessSong } from '../src/app.ts';
import { finishJob, getSheet, postSheet, postUrl, request, until, useTestServers, waitForSheet, waitForStatus, writeScore } from './helpers.ts';
import type { MakeScore } from './helpers.ts';

const servers = useTestServers();

/** Long enough for a wrongly triggered write to have landed. */
const SETTLE_MS = 100;

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'));

/** Starts a song whose job waits after its first report; `report` is the job's `setStatus`. */
async function startReportingSong() {
  const gate = servers.latch();
  let report: Parameters<ProcessSong>[1] = () => {};
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir, async (job, setStatus) => {
    report = setStatus;
    setStatus('downloading', 0.05);
    await gate.opened;
    return finishJob(job);
  });
  const { body: created } = await postUrl(url);
  await waitForStatus(url, created.id, 'downloading');
  const metaPath = join(dataDir, 'songs', created.id, 'meta.json');
  return {
    url,
    report: (status: 'downloading' | 'transcribing', progress: number) => report(status, progress),
    metaPath,
    get: async () => (await request(url, `/api/songs/${created.id}`)).body,
    metaProgress: async () => (await readJson(metaPath)).progress,
    finish: () => {
      gate.open();
      return waitForStatus(url, created.id, 'ready', 'error');
    },
  };
}

/** Starts a sheet job that waits after storing `onProgress`; the test reports through `report`. */
async function startReportingSheet() {
  const gate = servers.latch();
  let report: (fraction: number) => void = () => {};
  const makeScore: MakeScore = async (_songId, dir, _signal, _transpose, onProgress) => {
    report = onProgress;
    await gate.opened;
    await writeScore(dir);
  };
  const dataDir = await servers.dataDir();
  const { url } = await servers.startScoring(dataDir, makeScore);
  const songId = await servers.addSong(dataDir);
  assert.equal((await postSheet(url, songId)).status, 202);
  await waitForSheet(url, songId, 'processing');
  const metaPath = join(dataDir, 'sheets', songId, 'meta.json');
  return {
    url,
    songId,
    report: (fraction: number) => report(fraction),
    metaPath,
    get: () => getSheet(url, songId),
    metaProgress: async () => (await readJson(metaPath)).progress,
    finish: () => {
      gate.open();
      return waitForSheet(url, songId, 'ready', 'failed');
    },
  };
}

// Songs

test('GET /api/songs/:id shows the progress a job reports with its status', async () => {
  const song = await startReportingSong();
  assert.equal((await song.get()).progress, 0.05);

  song.report('transcribing', 0.5);

  await until(async () => (await song.get()).progress === 0.5, 'the reported progress to show');
  assert.equal((await song.get()).status, 'transcribing');
  assert.equal(await song.metaProgress(), 0.5);
  await song.finish();
});

test('GET /api/songs lists the progress of a song being made', async () => {
  const song = await startReportingSong();
  song.report('transcribing', 0.7);
  await until(async () => (await song.get()).progress === 0.7, 'the reported progress to show');

  const listed = (await request(song.url, '/api/songs')).body;

  assert.equal(listed[0].progress, 0.7);
  await song.finish();
});

test('updates within the same whole percent leave meta.json byte for byte as it was', async () => {
  const song = await startReportingSong();
  song.report('transcribing', 0.5);
  await until(async () => (await song.metaProgress()) === 0.5, 'meta.json to hold 50%');
  const before = await readFile(song.metaPath, 'utf8');

  for (const progress of [0.501, 0.502, 0.504, 0.509]) song.report('transcribing', progress);
  await delay(SETTLE_MS);

  assert.equal(await readFile(song.metaPath, 'utf8'), before);
  song.report('transcribing', 0.51);
  await until(async () => (await song.metaProgress()) === 0.51, 'meta.json to hold 51%');
  await song.finish();
});

test('a finished song is ready', async () => {
  const song = await startReportingSong();
  song.report('transcribing', 0.99);

  assert.equal((await song.finish()).status, 'ready');
});

// Sheets

test('GET /api/sheets/:songId shows the progress makeScore reports while processing', async () => {
  const sheet = await startReportingSheet();

  sheet.report(0.4);

  await until(async () => (await sheet.get()).progress === 0.4, 'the reported progress to show');
  assert.equal((await sheet.get()).status, 'processing');
  assert.equal(await sheet.metaProgress(), 0.4);
  await sheet.finish();
});

test('sheet updates within the same whole percent leave meta.json byte for byte as it was', async () => {
  const sheet = await startReportingSheet();
  sheet.report(0.3);
  await until(async () => (await sheet.metaProgress()) === 0.3, 'meta.json to hold 30%');
  const before = await readFile(sheet.metaPath, 'utf8');

  for (const fraction of [0.301, 0.302, 0.304, 0.309]) sheet.report(fraction);
  await delay(SETTLE_MS);

  assert.equal(await readFile(sheet.metaPath, 'utf8'), before);
  sheet.report(0.31);
  await until(async () => (await sheet.metaProgress()) === 0.31, 'meta.json to hold 31%');
  await sheet.finish();
});

test('a finished sheet is ready', async () => {
  const sheet = await startReportingSheet();
  sheet.report(0.9);

  assert.equal((await sheet.finish()).status, 'ready');
});
