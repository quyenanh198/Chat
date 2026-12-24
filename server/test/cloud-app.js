// buildApp() on the router the Cloudflare version uses, with the same interface, so the route tests run on both.
// See vitest.cloud.config.js; the Durable Object and R2 themselves are not part of this.
import { createApp } from '../../cloud/http.js';
import { registerCore } from '../src/core.js';
import { createPush } from '../src/push.js';
import { diskStorage } from '../src/storage.js';

export function buildApp({ config, db, mediaDir }) {
  const windows = new Map();
  const countRequest = (key) => windows.set(key, (windows.get(key) ?? 0) + 1).get(key);
  const app = createApp({ config, countRequest });
  app.decorate('db', db);
  app.decorate('mediaDir', mediaDir);
  app.decorate('storage', diskStorage(mediaDir));
  app.decorate('pushToUsers', () => {});
  app.decorate('hasOpenSocket', () => false);
  app.decorate('sendPush', createPush(config, db, app.hasOpenSocket, { warn() {} }).sendPush);
  registerCore(app);
  app.close = async () => {};
  app.inject = async ({ method = 'GET', url, headers = {}, payload }) => {
    const sent = new Headers(headers);
    let body = payload;
    if (payload !== undefined && typeof payload !== 'string' && !Buffer.isBuffer(payload)) {
      body = JSON.stringify(payload);
      sent.set('content-type', 'application/json');
    }
    const res = await app.handle(new Request(new URL(url, 'http://chat.test'), { method, headers: sent, body }));
    const rawPayload = Buffer.from(await res.arrayBuffer());
    const received = Object.fromEntries(res.headers);
    if (res.headers.getSetCookie().length) received['set-cookie'] = res.headers.getSetCookie();
    return { statusCode: res.status, headers: received, rawPayload, body: rawPayload.toString(), payload: rawPayload.toString(), json: () => JSON.parse(rawPayload.toString()) };
  };
  return app;
}
