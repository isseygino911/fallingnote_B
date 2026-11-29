import type express from 'express';

const PRIVATE_IPV4 = /^(?:127\.0\.0\.1|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)$/;
/** What a page on an allowed origin may send. */
const CORS_METHODS = 'GET, POST, PATCH, DELETE';
const CORS_HEADERS = 'Content-Type, Range';

/** This machine or the home network: localhost, loopback, a private IPv4 address or an mDNS name. */
function isLocalHost(host: URL): boolean {
  const { hostname } = host;
  return hostname === 'localhost' || hostname === '[::1]' || hostname.endsWith('.local') || PRIVATE_IPV4.test(hostname);
}

/**
 * Blocks DNS rebinding (a foreign name resolving here) and cross-site writes from a page on another origin.
 * A page on one of `allowedOrigins` is let through with CORS headers, wherever this server is reached.
 */
export function createGuard(allowedOrigins: string[]): express.RequestHandler {
  return (req, res, next) => {
    const { host, origin } = req.headers;
    // the answer depends on the Origin, so a cache must not hand one origin's copy to another
    if (allowedOrigins.length) res.vary('Origin');
    // a listed origin lifts the Host rule too: a server on a public name could not serve its frontend otherwise,
    // and a page cannot forge its Origin, so rebinding stays closed
    if (origin !== undefined && allowedOrigins.includes(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      if (req.method === 'OPTIONS') {
        res.set({ 'Access-Control-Allow-Methods': CORS_METHODS, 'Access-Control-Allow-Headers': CORS_HEADERS });
        res.status(204).end();
        return;
      }
      next();
      return;
    }
    const hostUrl = host && URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined;
    // host and port must both match; parsing the Host under the Origin's scheme drops that scheme's default port
    const sameOrigin = (value: string) =>
      URL.canParse(value) && URL.canParse(`${new URL(value).protocol}//${host}`) &&
      new URL(value).host === new URL(`${new URL(value).protocol}//${host}`).host;
    const crossOrigin = req.method !== 'GET' && origin !== undefined && !sameOrigin(origin);
    if (!hostUrl || !isLocalHost(hostUrl) || crossOrigin) {
      res.status(403).json({ error: 'forbidden host or origin' });
      return;
    }
    next();
  };
}
