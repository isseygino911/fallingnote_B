// Host/origin guard on /api, one guard for every route (docs/plans/merge.md, decision 5).
// Details pinned here where the contract leaves them open:
// - ALLOWED_ORIGIN reaches the app as the `allowedOrigin` test option (the app's `allowedOrigins` array), a
//   comma-separated list without spaces (`http://one.example,https://two.example:8443`); an origin is allowed
//   only when it equals a list entry exactly.
// - A preflight from a listed origin is answered 2xx with Access-Control-Allow-Origin (that origin), Vary: Origin,
//   and Allow-Methods / Allow-Headers that cover POST, PATCH, DELETE and content-type.
// - A preflight from an unlisted origin is 403 with no CORS headers, like any other non-GET request from it.
// - A listed origin's GET gets the CORS headers; an unlisted origin's GET still passes (the Origin rule is for
//   writes) but gets none. Without ALLOWED_ORIGIN no response carries CORS headers.
// - A listed Origin lifts the Host rule too (lead's ruling): with the frontend on another host the API is reached
//   by a public Host name, so keeping the Host rule would make ALLOWED_ORIGIN do nothing. A browser page cannot
//   forge Origin. An unlisted Origin, or none, with a foreign Host is still 403.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { YOUTUBE_URL, addReadySong, assertError, getSheet, request, sheetPath, until, useTestServers } from './helpers.ts';

const EVIL_ORIGIN = 'http://evil.example';
const LAN_HOST = 'my-mac.local:3001';
const FRONTEND = 'http://one.example';
const OTHER_FRONTEND = 'https://two.example:8443';
const ALLOWED = `${FRONTEND},${OTHER_FRONTEND}`;

const servers = useTestServers();

interface Reply {
  status: number;
  body: any;
  headers: Record<string, string | string[] | undefined>;
}

/** A node:http request, because fetch does not allow the Host and Origin headers to be set. */
function send(
  base: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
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
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** The comma-separated values of a header, lower-cased, so `Vary: Accept, Origin` can be searched. */
function tokens(reply: Reply, name: string): string[] {
  return String(reply.headers[name] ?? '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

/** Asserts that POST, PATCH and DELETE sent with the given headers are all 403 and leave the song as it was. */
async function assertWritesForbidden(headers: Record<string, string>, allowedOrigin?: string): Promise<void> {
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin });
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

test('/api rejects GET of a sheet, its timemap and its score on a disallowed Host with 403', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const songId = await servers.addSong(dataDir);
  const headers = { host: 'evil.example' };

  assertError(await send(url, sheetPath(songId), { headers }), 403);
  assertError(await send(url, `${sheetPath(songId)}/score`, { headers }), 403);
  assertError(await send(url, `${sheetPath(songId)}/timemap`, { headers }), 403);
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

// One guard for every route

test('the guard also covers the sheet routes: a score is not requested or deleted from another origin', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir);
  const cached = await servers.addSong(dataDir, 'Cached');
  const unrequested = await servers.addSong(dataDir, 'Unrequested');
  assert.equal((await send(url, sheetPath(cached), { method: 'POST' })).status, 202);
  await until(async () => (await getSheet(url, cached)).status === 'ready', 'the score to be ready');
  const ready = await getSheet(url, cached);
  const headers = { origin: EVIL_ORIGIN };

  assertError(await send(url, sheetPath(unrequested), { method: 'POST', headers }), 403);
  assertError(await send(url, sheetPath(cached), { method: 'DELETE', headers }), 403);

  assert.equal((await getSheet(url, unrequested)).status, 'missing');
  assert.deepEqual(await getSheet(url, cached), ready);
});

// ALLOWED_ORIGIN

test('a write from a listed origin passes the guard and carries the CORS headers', async () => {
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });

  for (const origin of [FRONTEND, OTHER_FRONTEND]) {
    const headers = { origin };
    const created = await send(url, '/api/songs', { method: 'POST', headers, body: { url: YOUTUBE_URL } });
    assert.equal(created.status, 201, origin);
    assert.equal(created.headers['access-control-allow-origin'], origin);
    assert.ok(tokens(created, 'vary').includes('origin'), `Vary: ${created.headers.vary}`);

    const path = `/api/songs/${created.body.id}`;
    const renamed = await send(url, path, { method: 'PATCH', headers, body: { title: 'Renamed' } });
    assert.equal(renamed.status, 200, origin);
    assert.equal(renamed.headers['access-control-allow-origin'], origin);

    const deleted = await send(url, path, { method: 'DELETE', headers });
    assert.equal(deleted.status, 204, origin);
    assert.equal(deleted.headers['access-control-allow-origin'], origin);
  }
});

test('a write from a listed origin passes on the sheet routes too', async () => {
  const dataDir = await servers.dataDir();
  const { url } = await servers.start(dataDir, undefined, { allowedOrigin: ALLOWED });
  const songId = await servers.addSong(dataDir);

  const requested = await send(url, sheetPath(songId), { method: 'POST', headers: { origin: FRONTEND } });

  assert.equal(requested.status, 202);
  assert.equal(requested.headers['access-control-allow-origin'], FRONTEND);
});

test('a GET from a listed origin carries the CORS headers', async () => {
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });

  const res = await send(url, '/api/songs', { headers: { origin: OTHER_FRONTEND } });

  assert.equal(res.status, 200);
  assert.equal(res.headers['access-control-allow-origin'], OTHER_FRONTEND);
  assert.ok(tokens(res, 'vary').includes('origin'), `Vary: ${res.headers.vary}`);
});

test('a preflight from a listed origin is answered with the methods and headers the app uses', async () => {
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });

  for (const origin of [FRONTEND, OTHER_FRONTEND]) {
    const res = await send(url, '/api/songs', {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'PATCH',
        'access-control-request-headers': 'content-type',
      },
    });

    assert.ok(res.status >= 200 && res.status < 300, `status ${res.status} for ${origin}`);
    assert.equal(res.headers['access-control-allow-origin'], origin);
    assert.ok(tokens(res, 'vary').includes('origin'), `Vary: ${res.headers.vary}`);
    const methods = tokens(res, 'access-control-allow-methods');
    for (const method of ['post', 'patch', 'delete']) assert.ok(methods.includes(method), `${method} in ${methods}`);
    assert.ok(tokens(res, 'access-control-allow-headers').includes('content-type'));
  }
});

test('a preflight from an unlisted origin is refused with 403 and no CORS headers', async () => {
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });

  const res = await send(url, '/api/songs', {
    method: 'OPTIONS',
    headers: { origin: EVIL_ORIGIN, 'access-control-request-method': 'POST' },
  });

  assertError(res, 403);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('a write from an unlisted origin is still 403 when others are listed, and gets no CORS headers', async () => {
  await assertWritesForbidden({ origin: EVIL_ORIGIN }, ALLOWED);
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });
  const res = await send(url, '/api/songs', { method: 'POST', headers: { origin: EVIL_ORIGIN }, body: { url: YOUTUBE_URL } });
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('a GET from an unlisted origin still passes but gets no CORS headers', async () => {
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });

  const res = await send(url, '/api/songs', { headers: { origin: EVIL_ORIGIN } });

  assert.equal(res.status, 200);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('an origin is listed only when it equals an entry exactly', async () => {
  for (const origin of [
    'http://one.example:81',
    'https://one.example',
    'http://one.example.evil.example',
    'http://sub.one.example',
    'http://two.example:8443',
    'null',
  ]) {
    await assertWritesForbidden({ origin }, ALLOWED);
  }
});

test('a listed origin lifts the Host rule: it passes on a public Host name and carries the CORS headers', async () => {
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });
  const headers = { host: 'api.public.example', origin: FRONTEND };

  const read = await send(url, '/api/songs', { headers });
  assert.equal(read.status, 200);
  assert.equal(read.headers['access-control-allow-origin'], FRONTEND);

  const written = await send(url, '/api/songs', { method: 'POST', headers, body: { url: YOUTUBE_URL } });
  assert.equal(written.status, 201);
  assert.equal(written.headers['access-control-allow-origin'], FRONTEND);
});

test('an unlisted origin, or none, on a foreign Host is still 403 when origins are listed', async () => {
  await assertWritesForbidden({ host: 'evil.example', origin: EVIL_ORIGIN }, ALLOWED);
  await assertWritesForbidden({ host: 'evil.example' }, ALLOWED);
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });
  assertError(await send(url, '/api/songs', { headers: { host: 'evil.example', origin: EVIL_ORIGIN } }), 403);
  assertError(await send(url, '/api/songs', { headers: { host: 'evil.example' } }), 403);
});

test('an app without ALLOWED_ORIGIN sends no CORS headers and refuses a cross-origin write', async () => {
  const { url } = await servers.start(await servers.dataDir());

  const same = await send(url, '/api/songs', { method: 'POST', headers: { origin: url }, body: { url: YOUTUBE_URL } });
  assert.equal(same.status, 201);
  assert.equal(same.headers['access-control-allow-origin'], undefined);

  const refused = await send(url, '/api/songs', { method: 'POST', headers: { origin: FRONTEND }, body: { url: YOUTUBE_URL } });
  assertError(refused, 403);
  assert.equal(refused.headers['access-control-allow-origin'], undefined);
});

test('with ALLOWED_ORIGIN set, same-origin and private-network requests behave as before', async () => {
  const { url } = await servers.start(await servers.dataDir(), undefined, { allowedOrigin: ALLOWED });

  const same = await send(url, '/api/songs', { method: 'POST', headers: { origin: url }, body: { url: YOUTUBE_URL } });
  assert.equal(same.status, 201);

  const lan = await send(url, '/api/songs', {
    method: 'POST',
    headers: { host: LAN_HOST, origin: `http://${LAN_HOST}` },
    body: { url: YOUTUBE_URL },
  });
  assert.equal(lan.status, 201);
});
