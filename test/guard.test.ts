import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { YOUTUBE_URL, addReadySong, assertError, request, useTestServers } from './helpers.ts';

const EVIL_ORIGIN = 'http://evil.example';
const LAN_HOST = 'my-mac.local:3001';

const servers = useTestServers();

/** A node:http request, because fetch does not allow the Host and Origin headers to be set. */
function send(
  base: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const contentType = payload === undefined ? {} : { 'content-type': 'application/json' };
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      base + path,
      { method: options.method ?? 'GET', headers: { ...contentType, ...options.headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** Asserts that POST, PATCH and DELETE sent with the given headers are all 403 and leave the song as it was. */
async function assertWritesForbidden(headers: Record<string, string>): Promise<void> {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  const path = `/api/songs/${song.id}`;

  assertError(await send(url, '/api/songs', { method: 'POST', headers, body: { url: YOUTUBE_URL } }), 403);
  assertError(await send(url, path, { method: 'PATCH', headers, body: { title: 'Hijacked' } }), 403);
  assertError(await send(url, path, { method: 'DELETE', headers }), 403);

  assert.deepEqual((await request(url, '/api/songs')).body, [song]);
}

// Host

test('/api accepts a Host that is loopback, a private IPv4 address or a .local name', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const hosts = [
    'localhost',
    'localhost:3001',
    '127.0.0.1:3001',
    '[::1]:3001',
    '10.0.0.5:3001',
    '10.255.255.255',
    '172.16.0.1:3001',
    '172.31.255.254:3001',
    '192.168.1.20:3001',
    LAN_HOST,
    'my-mac.local',
  ];
  for (const host of hosts) {
    const res = await send(url, '/api/songs', { headers: { host } });
    assert.equal(res.status, 200, host);
    assert.deepEqual(res.body, []);
  }
});

test('/api rejects every other Host with 403', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const hosts = [
    'evil.example',
    'evil.example:3001',
    '172.32.0.1',
    '172.32.0.1:3001',
    '172.15.255.255:3001',
    '11.0.0.1:3001',
    '192.169.1.20:3001',
    '8.8.8.8',
    'localhost.evil.example',
    '127.0.0.1.evil.example:3001',
    '192.168.1.20.evil.example',
    'my-mac.local.evil.example',
    'evillocal:3001',
  ];
  for (const host of hosts) {
    const res = await send(url, '/api/songs', { headers: { host } });
    assert.equal(res.status, 403, host);
    assertError(res, 403);
  }
});

test('/api rejects GET on a disallowed Host with 403', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);
  assertError(await send(url, `/api/songs/${song.id}`, { headers: { host: 'evil.example' } }), 403);
});

test('/api rejects POST, PATCH and DELETE on a disallowed Host with 403 and changes nothing', async () => {
  await assertWritesForbidden({ host: 'evil.example' });
});

test('/api rejects POST, PATCH and DELETE on a disallowed Host even when the Origin matches it', async () => {
  await assertWritesForbidden({ host: 'evil.example', origin: EVIL_ORIGIN });
});

// Origin

test('/api rejects POST, PATCH and DELETE from another origin with 403 and changes nothing', async () => {
  await assertWritesForbidden({ origin: EVIL_ORIGIN });
});

test('/api rejects POST, PATCH and DELETE whose Origin has the Host hostname but a different port', async () => {
  await assertWritesForbidden({ origin: 'http://127.0.0.1:5173' });
});

test('/api rejects POST, PATCH and DELETE whose Origin has the Host hostname but no port', async () => {
  await assertWritesForbidden({ origin: 'http://127.0.0.1' });
});

test('/api rejects POST, PATCH and DELETE with Origin: null', async () => {
  await assertWritesForbidden({ origin: 'null' });
});

test('/api does not apply the Origin rule to GET requests', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const song = await addReadySong(url);

  for (const origin of [EVIL_ORIGIN, 'http://127.0.0.1:5173', 'null']) {
    const headers = { origin };
    const list = await send(url, '/api/songs', { headers });
    assert.equal(list.status, 200, origin);
    assert.deepEqual(list.body, [song]);
    const one = await send(url, `/api/songs/${song.id}`, { headers });
    assert.equal(one.status, 200, origin);
    assert.deepEqual(one.body, song);
    assert.equal((await send(url, `/api/songs/${song.id}/notes`, { headers })).status, 200, origin);
  }
});

test('/api accepts POST, PATCH and DELETE whose Origin matches the Host, port included', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const headers = { origin: url };

  const created = await send(url, '/api/songs', { method: 'POST', headers, body: { url: YOUTUBE_URL } });
  assert.equal(created.status, 201);
  const path = `/api/songs/${created.body.id}`;

  const renamed = await send(url, path, { method: 'PATCH', headers, body: { title: 'Renamed' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.title, 'Renamed');

  assert.equal((await send(url, path, { method: 'DELETE', headers })).status, 204);
  assert.deepEqual((await request(url, '/api/songs')).body, []);
});

test('/api accepts a non-GET request on a .local Host whose Origin is that same host and port', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const res = await send(url, '/api/songs', {
    method: 'POST',
    headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
    body: { url: YOUTUBE_URL },
  });
  assert.equal(res.status, 201);
});

test('/api rejects a non-GET request on an allowed Host whose Origin is a different host', async () => {
  const { url } = await servers.start(await servers.dataDir());
  const res = await send(url, '/api/songs', {
    method: 'POST',
    headers: { host: LAN_HOST, origin: EVIL_ORIGIN },
    body: { url: YOUTUBE_URL },
  });
  assertError(res, 403);
  assert.deepEqual((await request(url, '/api/songs')).body, []);
});

test('/api accepts POST, PATCH and DELETE that carry no Origin header', async () => {
  const { url } = await servers.start(await servers.dataDir());

  const created = await send(url, '/api/songs', { method: 'POST', body: { url: YOUTUBE_URL } });
  assert.equal(created.status, 201);
  const path = `/api/songs/${created.body.id}`;

  assert.equal((await send(url, path, { method: 'PATCH', body: { title: 'Renamed' } })).status, 200);
  assert.equal((await send(url, path, { method: 'DELETE' })).status, 204);
});
