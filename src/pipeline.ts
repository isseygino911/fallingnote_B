import fs from 'node:fs/promises';
import path from 'node:path';
import type { Key, NotesFile } from '../shared/types.ts';
import { MAX_SOURCE_BYTES } from './app.ts';
import type { ProcessSong } from './app.ts';
import { MINUTE, progressLines, runProgram, runWorkerScript, runYtDlp } from './worker.ts';

const DOWNLOAD_TIMEOUT = 15 * MINUTE;
const CONVERT_TIMEOUT = 15 * MINUTE;
const TRANSCRIBE_TIMEOUT = 60 * MINUTE;
const KEY_TIMEOUT = 5 * MINUTE;

/** The shares of a song's job: the download ends at the first, ffmpeg at the second, and Transkun at the third. */
const DOWNLOADED = 0.1;
const CONVERTED = 0.15;
const TRANSCRIBED = 0.99;

/** What yt-dlp's lines start with, to tell them apart: they share its stdout with its progress. */
const TITLE = 'TITLE ';
const FILE = 'FILE ';

async function downloadYoutube(
  url: string,
  dir: string,
  signal: AbortSignal,
  onProgress: (progress: number) => void,
): Promise<{ title: string; file: string }> {
  const run = (upgrade: boolean) => runYtDlp([
    '--no-playlist',
    '--playlist-items', '1',
    '--match-filters', '!is_live',
    '--max-filesize', String(MAX_SOURCE_BYTES),
    // YouTube's signature challenges need a JS runtime; use the Node that runs this server
    '--js-runtimes', `node:${process.execPath}`,
    '-f', 'bestaudio',
    '--print', `after_move:${TITLE}%(title)s`,
    '--print', `after_move:${FILE}%(filepath)s`,
    // --print silences the progress unless it is asked for; `_percent` is 0–100
    '--progress', '--newline', '--progress-template', 'download:PROGRESS %(progress._percent*0.01)s',
    '-o', path.join(dir, 'source.%(ext)s'),
    url,
  ], { signal, timeout: DOWNLOAD_TIMEOUT, onLine: progressLines(onProgress) }, upgrade);
  // a change at YouTube breaks an older yt-dlp, so a failed download gets one more try on the newest release
  const stdout = await run(false).catch((err) => {
    if (signal.aborted) throw err;
    return run(true);
  });
  const lines = stdout.split('\n');
  const printed = (prefix: string) => lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  const title = printed(TITLE);
  const file = printed(FILE);
  // a filtered-out video is skipped with exit code 0 and nothing printed
  if (title === undefined || !file) throw new Error(`nothing was downloaded: the video is live or larger than ${MAX_SOURCE_BYTES / 1024 ** 2} MB`);
  return { title, file };
}

export const processSong: ProcessSong = async (job, setStatus, signal) => {
  const wav = path.join(job.dir, 'model.wav');
  const notesOut = path.join(job.dir, 'worker-notes.json');
  let source = job.uploadPath;
  try {
    let title: string;
    if (job.source.kind === 'youtube') {
      setStatus('downloading', 0);
      const download = await downloadYoutube(job.source.url, job.dir, signal, (progress) =>
        setStatus('downloading', progress * DOWNLOADED),
      );
      title = download.title;
      source = download.file;
    } else {
      title = path.parse(job.source.filename).name;
    }
    if (!source) throw new Error('upload job without a file');

    setStatus('transcribing', DOWNLOADED);
    await runProgram('ffmpeg', 'ffmpeg', [
      '-loglevel', 'error', '-y', '-i', source,
      '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path.join(job.dir, 'audio.m4a'),
      '-vn', '-ac', '1', '-ar', '44100', wav,
    ], { signal, timeout: CONVERT_TIMEOUT });
    setStatus('transcribing', CONVERTED);
    await runWorkerScript('transcribe.py', [wav, notesOut], {
      signal,
      timeout: TRANSCRIBE_TIMEOUT,
      onLine: progressLines((progress) => setStatus('transcribing', CONVERTED + progress * (TRANSCRIBED - CONVERTED))),
    });
    const notes: NotesFile = JSON.parse(await fs.readFile(notesOut, 'utf8'));
    // the key a sheet of the song opens in, so the player and the sheet name it alike
    const key: Key = JSON.parse(await runWorkerScript('make_score.py', ['key', notesOut], { signal, timeout: KEY_TIMEOUT }));
    return { title, notes, key };
  } finally {
    await Promise.all([wav, notesOut, source].map((file) => file && fs.rm(file, { force: true })));
  }
};
