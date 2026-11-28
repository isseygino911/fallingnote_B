// scanResolution in src/convert.ts: which PDFs are read at their pictures' own resolution.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanResolution } from '../src/convert.ts';

const HEADER = [
  'page   num  type   width height color comp bpc  enc interp  object ID x-ppi y-ppi size ratio',
  '--------------------------------------------------------------------------------------------',
];
const row = (page: number, width: number, ppi: number, type = 'image') =>
  `   ${page}     ${page - 1} ${type}    ${width}  1842  rgb     3   8  jpeg   no         ${page}  0   ${ppi}   ${ppi}  241K 3.5%`;
const list = (...rows: string[]) => [...HEADER, ...rows, ''].join('\n');
const info = (pages: number, width = 619.2) => `Title: x\nPages:           ${pages}\nPage size:       ${width} x 884.16 pts\n`;

test('a low-resolution scan is read at its own resolution', () => {
  assert.equal(scanResolution(list(row(1, 1290, 150), row(2, 1290, 150)), info(2)), 150);
});

test('a scan at 300 dpi or more is left alone', () => {
  assert.equal(scanResolution(list(row(1, 2480, 300)), info(1, 595.276)), undefined);
});

test('a PDF with no pictures is left alone', () => {
  assert.equal(scanResolution(list(), info(3)), undefined);
});

test('a page without a picture means the PDF is not a scan', () => {
  assert.equal(scanResolution(list(row(1, 1290, 150)), info(2)), undefined);
});

test('a small picture on the page is not the page', () => {
  assert.equal(scanResolution(list(row(1, 300, 150)), info(1)), undefined);
});

test('a picture with a mask is left alone', () => {
  assert.equal(scanResolution(list(row(1, 1290, 150), row(1, 1290, 150, 'smask')), info(1)), undefined);
});
