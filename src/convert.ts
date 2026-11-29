import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runMakeScore } from './score.ts';
import type { Convert } from './sheets.ts';
import { MINUTE, runProgram } from './worker.ts';

const AUDIVERIS = process.env.AUDIVERIS ?? '/Applications/Audiveris.app/Contents/MacOS/Audiveris';
const AUDIVERIS_TIMEOUT = 10 * MINUTE;

/** The resolution Audiveris draws a PDF at unless told otherwise. */
const PDF_DPI = 300;
/** A picture at least this share of the page's width is the page itself, not a logo on it. */
const FULL_PAGE = 0.8;
/** poppler's exit code for a PDF it cannot open. */
const POPPLER_UNREADABLE = 1;
/** The share of reading a scan that is Audiveris; the rest is make_score.py. */
const RECOGNISED = 0.9;
/** The steps Audiveris takes each sheet through, in its order. */
const STEPS = [
  'LOAD', 'BINARY', 'SCALE', 'GRID', 'HEADERS', 'STEM_SEEDS', 'BEAMS', 'LEDGERS', 'HEADS', 'STEMS',
  'REDUCTION', 'CUE_BEAMS', 'TEXTS', 'MEASURES', 'CHORDS', 'CURVES', 'SYMBOLS', 'LINKS', 'RHYTHMS', 'PAGE',
];

/**
 * A handler for the lines Audiveris prints in batch mode, which reports how far through its sheets it is.
 * It prints `INFO  [book]  Book 560  | 4 sheets in <file>` once, and `INFO  [book#2]  StepMonitoring 98   | GRID`
 * as sheet 2 starts its GRID step. A sheet it gives up on skips its later steps.
 */
export function audiverisProgress(onProgress: (progress: number) => void): (line: string) => void {
  let sheets = 1;
  return (line) => {
    const count = /\| (\d+) sheets in /.exec(line);
    if (count) sheets = Number(count[1]);
    // a book of one sheet does not number it
    const [, sheet = '1', name] = /^INFO\s+\[[^\]]*?(?:#(\d+))?\]\s+StepMonitoring\s+\d+\s+\| (\w+)$/.exec(line) ?? [];
    const step = STEPS.indexOf(name);
    if (step !== -1) onProgress((Number(sheet) - 1 + step / STEPS.length) / sheets);
  };
}

/**
 * The resolution of a scanned PDF's pictures, from the output of `pdfimages -list` and `pdfinfo`, when it is
 * below the 300 dpi Audiveris draws at. Drawn at 300, such pictures are enlarged, and Audiveris reads an
 * enlarged picture worse than the picture itself. Undefined for any other PDF: one that is not one full-page
 * picture per page, or whose pictures are sharp enough already.
 */
export function scanResolution(imageList: string, info: string): number | undefined {
  const pages = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1]);
  const pageWidth = Number(/^Page size:\s+([\d.]+)/m.exec(info)?.[1]);
  // columns: page num type width height color comp bpc enc interp object ID x-ppi y-ppi size ratio
  const rows = imageList
    .split('\n')
    .slice(2)
    .filter((line) => line.trim())
    .map((line) => line.trim().split(/\s+/))
    .map((cells) => ({ page: Number(cells[0]), type: cells[2], width: Number(cells[3]), ppi: Number(cells[12]) }));
  const onePerPage = rows.length === pages && rows.every((row, index) => row.page === index + 1);
  const fullPage = rows.every((row) => row.type === 'image' && (row.width / row.ppi) * 72 >= FULL_PAGE * pageWidth);
  if (!rows.length || !onePerPage || !fullPage) return undefined;
  const ppi = Math.max(...rows.map((row) => row.ppi));
  return ppi < PDF_DPI ? ppi : undefined;
}

/** Audiveris options that make it read a low-resolution scanned PDF at the scan's own size. */
async function pdfOptions(input: string, signal: AbortSignal): Promise<string[]> {
  const poppler = (program: string, args: string[]) =>
    runProgram(program, program, args, {
      signal,
      timeout: MINUTE,
      unreadable: POPPLER_UNREADABLE,
      missing: `${program} was not found; install poppler`,
    });
  const resolution = scanResolution(await poppler('pdfimages', ['-list', input]), await poppler('pdfinfo', [input]));
  return resolution ? ['-constant', `org.audiveris.omr.image.ImageLoading.pdfResolution=${resolution}`] : [];
}

/** Runs Audiveris on a picture or PDF; resolves to the `.mxl` it wrote, or rejects with a 422 when it wrote none. */
async function recognise(input: string, dir: string, signal: AbortSignal, onProgress: (progress: number) => void): Promise<string> {
  const options = path.extname(input).toLowerCase() === '.pdf' ? await pdfOptions(input, signal) : [];
  await runProgram('Audiveris', AUDIVERIS, ['-batch', '-export', ...options, '-output', dir, '--', input], {
    signal,
    timeout: AUDIVERIS_TIMEOUT,
    missing: `Audiveris was not found at ${AUDIVERIS}; set AUDIVERIS to its executable`,
    onLine: audiverisProgress(onProgress),
  });
  // a book of several movements is written as <stem>.mvt1.mxl, <stem>.mvt2.mxl, …
  const mxl = (await fs.readdir(dir)).filter((name) => name.endsWith('.mxl')).sort()[0];
  if (!mxl) throw Object.assign(new Error('no music was recognised'), { status: 422 });
  return path.join(dir, mxl);
}

export function createConvert(): Convert {
  return async (kind, input, signal, onProgress) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'convert-'));
    const musicXml = path.join(dir, 'score.musicxml');
    try {
      if (kind === 'scan') {
        const mxl = await recognise(input, dir, signal, (progress) => onProgress(progress * RECOGNISED));
        onProgress(RECOGNISED);
        await runMakeScore(['mxl', mxl, musicXml], signal);
      } else {
        await runMakeScore([kind, input, musicXml], signal, onProgress);
      }
      return await fs.readFile(musicXml, 'utf8');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
}
