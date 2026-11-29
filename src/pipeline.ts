import fs from 'node:fs/promises';
import path from 'node:path';
import type { NotesFile } from '../shared/types.ts';
import { MAX_SOURCE_BYTES } from './app.ts';
import type { ProcessSong } from './app.ts';
import { MINUTE, runProgram, runWorkerTool, runWorkerScript } from './worker.ts';

const DOWNLOAD_TIMEOUT = 15 * MINUTE;
const CONVERT_TIMEOUT = 15 * MINUTE;
const TRANSCRIBE_TIMEOUT = 60 * MINUTE;

async function downloadYoutube(url: string, dir: string, signal: AbortSignal): Promise<{ title: string; file: string }> {
  const stdout = await runWorkerTool('yt-dlp', [
    '--no-playlist',
    '--playlist-items', '1',
    '--match-filters', '!is_live',
    '--max-filesize', String(MAX_SOURCE_BYTES),
    // YouTube's signature challenges need a JS runtime; use the Node that runs this server
    '--js-runtimes', `node:${process.execPath}`,
    '-f', 'bestaudio',
    '--print', 'after_move:title',
    '--print', 'after_move:filepath',
    '-o', path.join(dir, 'source.%(ext)s'),
    url,
  ], { signal, timeout: DOWNLOAD_TIMEOUT });
  const [title, file] = stdout.trim().split('\n');
  // a filtered-out video is skipped with exit code 0 and nothing printed
  if (!file) throw new Error(`nothing was downloaded: the video is live or larger than ${MAX_SOURCE_BYTES / 1024 ** 2} MB`);
  return { title, file };
}

export const processSong: ProcessSong = async (job, setStatus, signal) => {
  const wav = path.join(job.dir, 'model.wav');
  const notesOut = path.join(job.dir, 'worker-notes.json');
  let source = job.uploadPath;
  try {
    let title: string;
    if (job.source.kind === 'youtube') {
      setStatus('downloading');
      const download = await downloadYoutube(job.source.url, job.dir, signal);
      title = download.title;
      source = download.file;
    } else {
      title = path.parse(job.source.filename).name;
    }
    if (!source) throw new Error('upload job without a file');

    setStatus('transcribing');
    await runProgram('ffmpeg', 'ffmpeg', [
      '-loglevel', 'error', '-y', '-i', source,
      '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path.join(job.dir, 'audio.m4a'),
      '-vn', '-ac', '1', '-ar', '44100', wav,
    ], { signal, timeout: CONVERT_TIMEOUT });
    await runWorkerScript('transcribe.py', [wav, notesOut], { signal, timeout: TRANSCRIBE_TIMEOUT });
    const notes: NotesFile = JSON.parse(await fs.readFile(notesOut, 'utf8'));
    return { title, notes };
  } finally {
    await Promise.all([wav, notesOut, source].map((file) => file && fs.rm(file, { force: true })));
  }
};
