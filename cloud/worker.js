// Lazybutts on Cloudflare: one Durable Object holds the database and the open sockets, R2 holds the uploads.
// The routes are the server's own (server/src/core.js).
import { DurableObject } from 'cloudflare:workers';
import { requireUser } from '../server/src/auth.js';
import { runCleanup } from '../server/src/cleanup.js';
import { loadConfig } from '../server/src/config.js';
import { registerCore } from '../server/src/core.js';
import { checkOrigin } from '../server/src/origin.js';
import { createPush, webpush } from '../server/src/push.js';
import { applySchema } from '../server/src/schema.js';
import schema from '../server/src/schema.sql';
import { openDb } from './db.js';
import { createApp } from './http.js';
import { bucketStorage } from './storage.js';

const CLEANUP_MS = 10 * 60_000;
// Games on the same host, which share the lb_session cookie, still run on the Mac behind the tunnel.
const ON_THE_MAC = /^\/(farm|garden|gunny|worms|serpent|mahjong|blockpuzzle)(\/|$)/;

async function sendNotification(subscription, body) {
  const { endpoint, method, headers, body: encrypted } = webpush.generateRequestDetails(subscription, body);
  const res = await fetch(endpoint, { method, headers, body: encrypted });
  await res.body?.cancel();
  if (!res.ok) throw Object.assign(new Error(`push service answered ${res.status}`), { statusCode: res.status });
  return { statusCode: res.status };
}

export class ChatServer extends DurableObject {
  constructor(state, env) {
    super(state, env);
    // The site is public and the first account becomes the administrator, so it always needs the secret invite.
    if (!env.BOOTSTRAP_INVITE) throw new Error('BOOTSTRAP_INVITE is required');
    const config = loadConfig(env);
    this.db = openDb({ sql: state.storage.sql, transactionSync: (run) => state.storage.transactionSync(run) });
    applySchema(this.db, schema);
    this.db.exec('CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, started INTEGER NOT NULL, count INTEGER NOT NULL)');
    this.requests = new Map();

    const app = createApp({ config, countRequest: (...args) => this.countRequest(...args) });
    this.app = app;
    app.decorate('db', this.db);
    app.decorate('storage', bucketStorage(env.MEDIA));
    const socketsOf = (userId) => state.getWebSockets(String(userId));
    app.decorate('hasOpenSocket', (userId) => socketsOf(userId).length > 0);
    app.decorate('pushToUsers', (userIds, event) => {
      const payload = JSON.stringify(event);
      for (const socket of [userIds].flat().flatMap(socketsOf)) {
        try {
          socket.send(payload);
        } catch {
          // Closing: its client reconnects and reloads.
        }
      }
    });
    app.decorate('sendPush', createPush(config, this.db, app.hasOpenSocket, app.log, undefined, sendNotification).sendPush);
    app.get('/ws', { preHandler: [checkOrigin, requireUser] }, async (request, reply) => {
      if (request.headers.upgrade?.toLowerCase() !== 'websocket') return reply.code(426).send({ error: 'websocket_required' });
      const { 0: client, 1: server } = new WebSocketPair();
      state.acceptWebSocket(server, [String(request.user.id)]);
      return new Response(null, { status: 101, webSocket: client });
    });
    registerCore(app);
  }

  countRequest(key, windowMs, persist) {
    const now = Date.now();
    if (persist) {
      const row = this.db.prepare('SELECT started, count FROM rate_limits WHERE key = ?').get(key);
      const live = row && now - row.started < windowMs;
      const count = live ? row.count + 1 : 1;
      this.db.prepare('INSERT OR REPLACE INTO rate_limits (key, started, count) VALUES (?, ?, ?)').run(key, live ? row.started : now, count);
      return count;
    }
    if (this.requests.size > 5000) this.requests.clear();
    let entry = this.requests.get(key);
    if (!entry || now - entry.started >= windowMs) this.requests.set(key, (entry = { started: now, count: 0 }));
    return ++entry.count;
  }

  async fetch(request) {
    const response = await this.app.handle(request);
    // Anything written may expire later; reads already leave out what has expired.
    if (request.method !== 'GET' && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + CLEANUP_MS);
    return response;
  }

  async alarm() {
    await runCleanup(this.db, this.app.storage);
    this.db.prepare('DELETE FROM rate_limits WHERE started < ?').run(Date.now() - CLEANUP_MS);
    const { waiting } = this.db
      .prepare('SELECT EXISTS (SELECT 1 FROM messages) OR EXISTS (SELECT 1 FROM stories) OR EXISTS (SELECT 1 FROM rate_limits) AS waiting')
      .get();
    if (waiting) await this.ctx.storage.setAlarm(Date.now() + CLEANUP_MS);
  }

  // Clients only listen.
  webSocketMessage() {}

  webSocketError(socket) {
    socket.close(1011);
  }
}

export default {
  async fetch(request, env) {
    if (ON_THE_MAC.test(new URL(request.url).pathname)) return fetch(request);
    return env.CHAT.get(env.CHAT.idFromName('chat')).fetch(request);
  },
};
