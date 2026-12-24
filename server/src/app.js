import { createReadStream, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import staticPlugin from '@fastify/static';
import { registerCore } from './core.js';
import { diskStorage } from './storage.js';
import { createWs } from './ws.js';
import { createPush } from './push.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Default location of the built web app relative to this file
// (server/src/app.js -> ../../web/dist), used whenever buildApp() isn't
// given an explicit webDistDir. Overridable mainly for tests.
const DEFAULT_WEB_DIST_DIR = resolve(__dirname, '../../web/dist');

// Global default: generous enough that no legitimate user of this small
// self-hosted app ever notices it, but it caps how much CPU/IO an anonymous
// client can make any single route do per minute. Auth routes get their own
// much stricter per-route override (see routes/auth.js) since login/register
// are the routes worth brute-forcing.
const DEFAULT_RATE_LIMIT_MAX = 300;
const DEFAULT_RATE_LIMIT_WINDOW = '1 minute';

// Rate-limit key: prefer Cloudflare's CF-Connecting-IP (set by the edge this
// app is deployed behind per the README's hub-integration section — the
// *actual* client IP, since everything else arrives from Cloudflare's own
// proxy IP) and fall back to Fastify's own request.ip (accurate for a direct
// connection, and — with trustProxy enabled below — for any other
// X-Forwarded-For-style proxy in front of it too).
function rateLimitKey(request) {
  return request.headers['cf-connecting-ip'] || request.ip;
}

// Builds a fully configured Fastify instance. Does NOT call listen() — the
// caller (server entrypoint or a test's app.inject()) owns that.
//
// `logger` defaults to true (Fastify's own request/response/error logging)
// for the real server; tests pass `logger: false` to keep test output
// clean. `trustProxy: true` makes Fastify honor X-Forwarded-For (and
// populate request.ip from it) since this app is always meant to run behind
// a reverse proxy/edge (see README) — required for both the rate limiter's
// and any future IP-based logic's request.ip to reflect the real client
// rather than the proxy's own address.
export function buildApp({
  config,
  db,
  mediaDir,
  webDistDir = DEFAULT_WEB_DIST_DIR,
  logger = true,
  wsHeartbeatIntervalMs,
  wsMaxMissedPongs,
}) {
  const app = Fastify({ logger, trustProxy: true });

  app.decorate('config', config);
  app.decorate('db', db);
  app.decorate('storage', diskStorage(mediaDir));
  app.decorateRequest('user', null);

  // ws.js/push.js are factories (not module-level singletons) so every
  // buildApp() call — including each test's own app — gets its own
  // connection registry instead of sharing process-wide state.
  const ws = createWs({ heartbeatIntervalMs: wsHeartbeatIntervalMs, maxMissedPongs: wsMaxMissedPongs });
  app.decorate('pushToUsers', ws.pushToUsers);
  app.decorate('hasOpenSocket', ws.hasOpenSocket);

  const push = createPush(config, db, ws.hasOpenSocket, app.log);
  app.decorate('sendPush', push.sendPush);

  // Global default (see DEFAULT_RATE_LIMIT_MAX's comment); /auth/login and
  // /auth/register override this with a much stricter limit (routes/auth.js).
  app.register(rateLimit, {
    max: DEFAULT_RATE_LIMIT_MAX,
    timeWindow: DEFAULT_RATE_LIMIT_WINDOW,
    keyGenerator: rateLimitKey,
  });

  app.register(cookie);
  // fileSize caps a single upload part at config.maxUploadBytes; exceeding it
  // makes @fastify/multipart throw a RequestFileTooLargeError (statusCode
  // 413 already attached), which routes leave uncaught so Fastify's default
  // error handler turns it straight into a 413 response.
  app.register(multipart, { limits: { fileSize: config.maxUploadBytes } });

  // Must be registered before any other route (see ws.js's comment) and
  // after @fastify/cookie (the /ws route's auth reads request.cookies).
  // Registered at root, not under /api — matches how the spec's own bullet
  // list writes it plainly as "GET /ws", unlike every other route in that
  // list which the codebase places under /api.
  ws.registerWsRoute(app);

  registerCore(app);

  // Serves the built web app (web/dist) at "/" and falls back to
  // index.html for any other unmatched GET (client-side router paths like
  // /chat/3 or /settings) so a hard refresh/deep link works. Only wired up
  // when the dist dir actually exists — e.g. it's absent in most test runs,
  // and this keeps that a silent no-op rather than a startup failure.
  const indexHtmlPath = join(webDistDir, 'index.html');
  if (existsSync(indexHtmlPath)) {
    app.register(staticPlugin, { root: webDistDir });

    app.setNotFoundHandler((request, reply) => {
      // API and WS 404s must stay JSON — only fall back to the SPA shell for
      // plain-browser GET navigation. Fastify's default 404 handler (JSON,
      // matching statusCode/error/message) covers everything else: wrong
      // method on a real route, unknown /api/* route, etc.
      const isSpaNavigation =
        request.raw.method === 'GET' && !request.url.startsWith('/api') && request.url !== '/ws';
      if (isSpaNavigation) {
        return reply.type('text/html').send(createReadStream(indexHtmlPath));
      }
      reply.code(404).send({ error: 'not_found' });
    });
  }

  return app;
}
