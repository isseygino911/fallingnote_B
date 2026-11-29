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
}

/** Runs a program without a shell and resolves to what it printed; on failure the error carries the end of its stderr. */
export async function runProgram(name: string, program: string, args: string[], options: RunOptions): Promise<string> {
  const { signal, timeout, missing, unreadable } = options;
  try {
    const { stdout } = await execFileAsync(program, args, { maxBuffer: 64 * 1024 * 1024, signal, timeout });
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

type WorkerOptions = Omit<RunOptions, 'missing'>;

/** Runs a command of the Python worker project, which errors name `name`. */
function runInProject(name: string, args: string[], options: WorkerOptions): Promise<string> {
  return runProgram(name, 'uv', ['run', '--project', WORKER_DIR, ...args], {
    ...options,
    missing: 'uv was not found; install it to run the Python worker',
  });
}

/** Runs a tool installed in the Python worker project. */
export const runWorkerTool = (tool: string, args: string[], options: WorkerOptions) =>
  runInProject(tool, [tool, ...args], options);

/** Runs one of the Python scripts in `worker/`. */
export const runWorkerScript = (script: string, args: string[], options: WorkerOptions) =>
  runInProject(script, ['python', path.join(WORKER_DIR, script), ...args], options);
