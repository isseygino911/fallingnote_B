import os from 'node:os';
import path from 'node:path';
import { createApp } from './app.ts';
import { createConvert } from './convert.ts';
import { createMakeScore } from './pipeline.ts';

const root = path.resolve(import.meta.dirname, '..');
const port = Number(process.env.PORT ?? 3011);
const mainApi = (process.env.MAIN_API ?? 'http://localhost:3001').replace(/\/+$/, '');

const app = createApp({
  dataDir: path.join(root, 'data'),
  mainApi,
  // optional: a built frontend to serve from the same address, e.g. ../sheet-frontend/dist
  webDist: process.env.WEB_DIST && path.resolve(process.env.WEB_DIST),
  makeScore: createMakeScore(mainApi),
  convert: createConvert(),
});

app.listen(port, '0.0.0.0', () => {
  console.log(`Falling Note sheet music: http://localhost:${port}`);
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((address) => address?.family === 'IPv4' && !address.internal);
  if (lan) console.log(`On the iPad (same Wi-Fi): http://${lan.address}:${port}`);
});
