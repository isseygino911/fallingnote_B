import os from 'node:os';
import path from 'node:path';
import { createApp } from './app.ts';
import { processSong } from './pipeline.ts';

const root = path.resolve(import.meta.dirname, '..');
const port = Number(process.env.PORT ?? 3001);

const app = createApp({
  dataDir: path.join(root, 'data'),
  // optional: a built frontend to serve from the same address, e.g. ../frontend/dist
  webDist: process.env.WEB_DIST && path.resolve(process.env.WEB_DIST),
  processSong,
});

app.listen(port, '0.0.0.0', () => {
  console.log(`Falling Note: http://localhost:${port}`);
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((address) => address?.family === 'IPv4' && !address.internal);
  if (lan) console.log(`On the iPad (same Wi-Fi): http://${lan.address}:${port}`);
});
