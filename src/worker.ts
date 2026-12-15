import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WORKER_DIR = path.resolve(import.meta.dirname, '../worker');
const STDERR_TAIL = 1500;
export const MINUTE = 60_000;

interface RunOptions {
  /** kills the process when the caller gives up */
  signal: AbortSignal;
  /** ms after which a stuck process is killed, so it cannot hold the queue */
  timeout: number;
  /** the message when the program does not exist */
  missing?: string;
  /** the exit code that means the input file is bad, a 422 */
  unreadable?: number;
  /** called with each line the program prints, while it runs */
  onLine?: (line: string) => void;
}

/** Runs a program without a shell and resolves to what it printed; on failure the error carries the end of its stderr. */
export async function runProgram(name: string, program: string, args: string[], options: RunOptions): Promise<string> {
  const { signal, timeout, missing, unreadable, onLine } = options;
  try {
    const run = execFileAsync(program, args, { maxBuffer: 64 * 1024 * 1024, signal, timeout });
    if (onLine) {
      // thrown in a stream listener, a handler's error would take the server down; the program is not at fault either
      const report = (line: string) => {
        try {
          onLine(line);
        } catch (err) {
          console.error(`reading a line of ${name} failed:`, err);
        }
      };
      let partial = '';
      run.child.stdout?.on('data', (chunk: string) => {
        const lines = (partial + chunk).split('\n');
        partial = lines.pop() ?? '';
        lines.forEach(report);
      });
      // the last line may come without a line break
      run.child.stdout?.on('end', () => partial && report(partial));
    }
    const { stdout } = await run;
    return stdout;
  } catch (err) {
    const { stderr, message, killed, code } = err as Error & { stderr?: string; killed?: boolean; code?: number | string };
    if (missing && code === 'ENOENT') throw new Error(missing);
    if (unreadable !== undefined && code === unreadable) {
      throw Object.assign(new Error('the file could not be read'), { status: 422 });
    }
    // an overflowing output kills the process too, but that is a failure, not a timeout
    if (killed && !signal.aborted && code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error(`${name} timed out after ${timeout / MINUTE} minutes`);
    }
    throw new Error(`${name} failed: ${(stderr || message).trim().slice(-STDERR_TAIL)}`);
  }
}

/** A handler for `onLine` that reads the `PROGRESS <0..1>` lines the workers print and ignores every other line. */
export function progressLines(onProgress: (progress: number) => void): (line: string) => void {
  return (line) => {
    const progress = Number(/^PROGRESS (\S+)$/.exec(line)?.[1]);
    if (Number.isFinite(progress)) onProgress(Math.min(Math.max(progress, 0), 1));
  };
}

/**
 * Passes a progress on only when its whole percent, or the stage it comes with, differs from the last one passed on.
 * Progress comes in a flood, and this is what keeps each step of it from becoming a write.
 */
export function eachPercent<P extends number | undefined = number, S = void>(
  onProgress: (progress: P, stage: S) => void,
): (progress: P, stage: S) => void {
  let last: string | undefined;
  return (progress, stage) => {
    const shown = `${stage} ${progress === undefined ? '' : Math.floor(progress * 100)}`;
    if (shown === last) return;
    last = shown;
    onProgress(progress, stage);
  };
}

type WorkerOptions = Omit<RunOptions, 'missing'>;

/** Runs a command of the Python worker project, which errors name `name`. */
function runInProject(name: string, args: string[], options: WorkerOptions): Promise<string> {
  return runProgram(name, 'uv', ['run', '--project', WORKER_DIR, ...args], {
    ...options,
    missing: 'uv was not found; install it to run the Python worker',
  });
}

/**
 * Runs the worker project's yt-dlp, with `upgrade` after moving it to its newest release.
 * As a module, not as the `yt-dlp` script: when that script cannot start, `uv` runs another yt-dlp found on the PATH.
 */
export const runYtDlp = (args: string[], options: WorkerOptions, upgrade = false) =>
  runInProject('yt-dlp', [...(upgrade ? ['--upgrade-package', 'yt-dlp'] : []), 'python', '-m', 'yt_dlp', ...args], options);

/** Runs one of the Python scripts in `worker/`. */
export const runWorkerScript = (script: string, args: string[], options: WorkerOptions) =>
  runInProject(script, ['python', path.join(WORKER_DIR, script), ...args], options);
