// Host/origin guard on /api: the same cases as backend/test/guard.test.ts, on the sheet routes.
// The contract details pinned down by these tests are listed at the top of ./helpers.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { TIMEMAP, addReadySheet, assertError, getSheet, sheetPath, useSheetServers, waitForStatus } from './helpers.ts';

const EVIL_ORIGIN = 'http://evil.example';
const LAN_HOST = 'my-mac.local:3011';

const servers = useSheetServers();

/** A node:http request, because fetch does not allow the Host and Origin headers to be set. */
function send(
  base: string,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(base + path, { method: options.method ?? 'GET', headers: options.headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/** Asserts that POST and DELETE sent with the given headers are both 403 and change nothing. */
async function assertWritesForbidden(headers: Record<string, string>): Promise<void> {
  const { url } = await servers.start(await servers.dataDir());
  const cached = servers.addSong('Cached');
  const unrequested = servers.addSong('Unrequested');
  const ready = await addReadySheet(url, cached);

  assertError(await send(url, sheetPath(unrequested), { method: 'POST', headers }), 403);
  assertError(await send(url, sheetPath(cached), { method: 'DELETE', headers }), 403);

  assert.equal((await getSheet(url, unrequested)).status, 'missing');
  assert.deepEqual(await getSheet(url, cached), ready);
}

// Host

test('/api accepts a Host that is loopback, a private IPv4 address or a .local name', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const path = sheetPath(randomUUID());
  const hosts = [
    'localhost',
    'localhost:3011',
    '127.0.0.1:3011',
    '[::1]:3011',
    '10.0.0.5:3011',
    '10.255.255.255',
    '172.16.0.1:3011',
    '172.31.255.254:3011',
    '192.168.1.20:3011',
    LAN_HOST,
    'my-mac.local',
  ];
  for (const host of hosts) {
    const res = await send(url, path, { headers: { host } });
    assert.equal(res.status, 200, host);
    assert.equal(res.body.status, 'missing');
  }
});

test('/api rejects every other Host with 403', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const path = sheetPath(randomUUID());
  const hosts = [
    'evil.example',
    'evil.example:3011',
    '172.32.0.1',
    '172.32.0.1:3011',
    '172.15.255.255:3011',
    '11.0.0.1:3011',
    '192.169.1.20:3011',
    '8.8.8.8',
    'localhost.evil.example',
    '127.0.0.1.evil.example:3011',
    '192.168.1.20.evil.example',
    'my-mac.local.evil.example',
    'evillocal:3011',
  ];
  for (const host of hosts) {
    const res = await send(url, path, { headers: { host } });
    assert.equal(res.status, 403, host);
    assertError(res, 403);
  }
});

test('/api rejects GET of a ready sheet, its timemap and its audio on a disallowed Host with 403', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  await addReadySheet(url, songId);
  const headers = { host: 'evil.example' };

  assertError(await send(url, sheetPath(songId), { headers }), 403);
  assertError(await send(url, `${sheetPath(songId)}/score`, { headers }), 403);
  assertError(await send(url, `${sheetPath(songId)}/timemap`, { headers }), 403);
  assertError(await send(url, `${sheetPath(songId)}/audio`, { headers }), 403);
});

test('/api rejects POST and DELETE on a disallowed Host with 403 and changes nothing', async () => {
  await assertWritesForbidden({ host: 'evil.example' });
});

test('/api rejects POST and DELETE on a disallowed Host even when the Origin matches it', async () => {
  await assertWritesForbidden({ host: 'evil.example', origin: EVIL_ORIGIN });
});

// Origin

test('/api rejects POST and DELETE from another origin with 403 and changes nothing', async () => {
  await assertWritesForbidden({ origin: EVIL_ORIGIN });
});

test('/api rejects POST and DELETE whose Origin has the Host hostname but a different port', async () => {
  await assertWritesForbidden({ origin: 'http://127.0.0.1:5174' });
});

test('/api rejects POST and DELETE whose Origin has the Host hostname but no port', async () => {
  await assertWritesForbidden({ origin: 'http://127.0.0.1' });
});

test('/api rejects POST and DELETE with Origin: null', async () => {
  await assertWritesForbidden({ origin: 'null' });
});

test('/api does not apply the Origin rule to GET requests', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  const ready = await addReadySheet(url, songId);

  for (const origin of [EVIL_ORIGIN, 'http://127.0.0.1:5174', 'null']) {
    const headers = { origin };
    const sheet = await send(url, sheetPath(songId), { headers });
    assert.equal(sheet.status, 200, origin);
    assert.deepEqual(sheet.body, ready);
    const timemap = await send(url, `${sheetPath(songId)}/timemap`, { headers });
    assert.equal(timemap.status, 200, origin);
    assert.deepEqual(timemap.body, TIMEMAP);
  }
});

test('/api accepts POST and DELETE whose Origin matches the Host, port included', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  const headers = { origin: url };

  assert.equal((await send(url, sheetPath(songId), { method: 'POST', headers })).status, 202);
  await waitForStatus(url, songId, 'ready');

  assert.equal((await send(url, sheetPath(songId), { method: 'DELETE', headers })).status, 204);
  assert.equal((await getSheet(url, songId)).status, 'missing');
});

test('/api accepts a non-GET request on a .local Host whose Origin is that same host and port', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const res = await send(url, sheetPath(servers.addSong()), {
    method: 'POST',
    headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
  });
  assert.equal(res.status, 202);
});

test('/api rejects a non-GET request on an allowed Host whose Origin is a different host', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();
  const res = await send(url, sheetPath(songId), {
    method: 'POST',
    headers: { host: LAN_HOST, origin: EVIL_ORIGIN },
  });
  assertError(res, 403);
  assert.equal((await getSheet(url, songId)).status, 'missing');
});

test('/api accepts POST and DELETE that carry no Origin header', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const songId = servers.addSong();

  assert.equal((await send(url, sheetPath(songId), { method: 'POST' })).status, 202);
  await waitForStatus(url, songId, 'ready');
  assert.equal((await send(url, sheetPath(songId), { method: 'DELETE' })).status, 204);
});
