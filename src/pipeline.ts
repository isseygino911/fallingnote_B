import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NotesFile } from '../shared/types.ts';
import { MAX_SOURCE_BYTES } from './app.ts';
import type { ProcessSong } from './app.ts';

const execFileAsync = promisify(execFile);
const WORKER_DIR = path.resolve(import.meta.dirname, '../worker');
const STDERR_TAIL = 1500;
const MINUTE = 60_000;
const DOWNLOAD_TIMEOUT = 15 * MINUTE;
const CONVERT_TIMEOUT = 15 * MINUTE;
const TRANSCRIBE_TIMEOUT = 60 * MINUTE;

interface RunOptions {
  /** kills the process when the song is deleted */
  signal: AbortSignal;
  /** ms after which a stuck process is killed, so it cannot hold the queue */
  timeout: number;
  label?: string;
}

/** Runs a command without a shell; on failure the error carries the end of its stderr. */
async function run(command: string, args: string[], { signal, timeout, label = command }: RunOptions): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, { maxBuffer: 64 * 1024 * 1024, signal, timeout });
    return stdout;
  } catch (err) {
    const { stderr, message, killed } = err as Error & { stderr?: string; killed?: boolean };
    if (killed && !signal.aborted) throw new Error(`${label} timed out after ${timeout / MINUTE} minutes`);
    throw new Error(`${label} failed: ${(stderr || message).trim().slice(-STDERR_TAIL)}`);
  }
}

const runInWorker = (args: string[], options: RunOptions) =>
  run('uv', ['run', '--project', WORKER_DIR, ...args], { ...options, label: args[0] });

async function downloadYoutube(url: string, dir: string, signal: AbortSignal): Promise<{ title: string; file: string }> {
  const stdout = await runInWorker([
    'yt-dlp',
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
    await run('ffmpeg', [
      '-loglevel', 'error', '-y', '-i', source,
      '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path.join(job.dir, 'audio.m4a'),
      '-vn', '-ac', '1', '-ar', '44100', wav,
    ], { signal, timeout: CONVERT_TIMEOUT });
    await runInWorker(['python', path.join(WORKER_DIR, 'transcribe.py'), wav, notesOut], { signal, timeout: TRANSCRIBE_TIMEOUT });
    const notes: NotesFile = JSON.parse(await fs.readFile(notesOut, 'utf8'));
    return { title, notes };
  } finally {
    await Promise.all([wav, notesOut, source].map((file) => file && fs.rm(file, { force: true })));
  }
};
