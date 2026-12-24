// The part of Fastify that server/src/core.js uses, on top of Request and Response. Fastify itself compiles code at
// run time, which Workers do not allow.
import { Buffer } from 'node:buffer';

const JSON_LIMIT = 1024 * 1024;
const STALL_MS = 30_000;
const MINUTE = 60_000;

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

class Reply {
  statusCode = 200;
  headers = new Headers();
  body = undefined;
  sent = false;

  code(status) {
    this.statusCode = status;
    return this;
  }
  header(name, value) {
    this.headers.set(name, value);
    return this;
  }
  type(value) {
    return this.header('content-type', value);
  }
  setCookie(name, value, { maxAge, path, httpOnly, secure, sameSite, expires } = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`];
    if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
    if (path) parts.push(`Path=${path}`);
    if (expires) parts.push(`Expires=${expires.toUTCString()}`);
    if (httpOnly) parts.push('HttpOnly');
    if (secure) parts.push('Secure');
    if (sameSite) parts.push(`SameSite=${sameSite[0].toUpperCase()}${sameSite.slice(1)}`);
    this.headers.append('set-cookie', parts.join('; '));
    return this;
  }
  clearCookie(name, options) {
    return this.setCookie(name, '', { ...options, expires: new Date(0) });
  }
  send(body) {
    this.sent = true;
    const isRaw = body === undefined || body === null || typeof body === 'string' || body instanceof Uint8Array || body instanceof ReadableStream;
    if (!isRaw && !this.headers.has('content-type')) this.type('application/json; charset=utf-8');
    this.body = isRaw ? body : JSON.stringify(body);
    return this;
  }
}

function parseCookies(header) {
  const cookies = {};
  for (const pair of (header ?? '').split(';')) {
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq).trim();
    if (eq < 1 || name in cookies) continue;
    const value = pair.slice(eq + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

// The whole body in one buffer sized from Content-Length, so a large upload is not held twice. A body over the limit
// is read to its end but not kept: answering before that would reach the browser as a broken connection.
async function readBody(request, limit) {
  const declared = Number(request.headers.get('content-length'));
  if (!request.body) return Buffer.alloc(0);
  let tooLarge = declared > limit;
  let bytes = Buffer.alloc(tooLarge ? 0 : declared || 64 * 1024);
  let length = 0;
  const reader = request.body.getReader();
  for (;;) {
    let timer;
    const stalled = new Promise((_, reject) => {
      timer = setTimeout(() => reject(httpError(408, 'upload_stalled')), STALL_MS);
    });
    const { done, value } = await Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
    if (done) break;
    tooLarge ||= length + value.length > limit;
    if (tooLarge) continue;
    if (length + value.length > bytes.length) {
      const larger = Buffer.alloc(Math.min(limit, Math.max(bytes.length * 2, length + value.length)));
      bytes.copy(larger, 0, 0, length);
      bytes = larger;
    }
    bytes.set(value, length);
    length += value.length;
  }
  if (tooLarge) throw httpError(413, 'body_too_large');
  return bytes.subarray(0, length);
}

// The first file in a multipart body, as a view into it.
export function parseFile(body, contentType) {
  const [, quoted, plain] = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType) ?? [];
  if (!quoted && !plain) throw httpError(400, 'invalid_multipart');
  const boundary = Buffer.from(`--${quoted ?? plain}`);
  const next = Buffer.concat([Buffer.from('\r\n'), boundary]);
  let at = body.indexOf(boundary);
  while (at !== -1) {
    const start = at + boundary.length + 2;
    const headEnd = body.indexOf('\r\n\r\n', start);
    if (headEnd === -1) return null;
    const end = body.indexOf(next, headEnd + 2);
    if (end === -1) throw httpError(400, 'invalid_multipart');
    const head = body.subarray(start, headEnd).toString();
    if (/^content-disposition:.*;\s*filename\*?=/im.test(head)) {
      const mimetype = /^content-type:\s*([^;\s]+)/im.exec(head)?.[1].toLowerCase() ?? 'application/octet-stream';
      return { mimetype, bytes: body.subarray(Math.min(headEnd + 4, end), end) };
    }
    at = end + 2;
  }
  return null;
}

function compile(path) {
  const names = [];
  const source = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:(\w+)/g, (_, name) => {
    names.push(name);
    return '([^/]+)';
  });
  return { names, pattern: new RegExp(`^${source}$`) };
}

/**
 * `countRequest(key, windowMs, persist)` returns how many requests `key` has made in the current window.
 * `persist` is set for routes with a limit of their own (signing in), whose count must survive a restart.
 */
export function createApp({ config, countRequest, rateLimit = 300 }) {
  const routes = [];
  const hooks = [];
  const pending = [];
  let lastUpload = Promise.resolve();

  const log = { error: (...args) => console.error(...args), warn: (...args) => console.warn(...args) };
  const app = {
    config,
    log,
    decorate(name, value) {
      app[name] = value;
    },
    addHook(name, hook) {
      if (name !== 'onSend') throw new Error(`Unsupported hook: ${name}`);
      hooks.push(hook);
    },
    register(plugin, { prefix = '' } = {}) {
      const scope = Object.create(app);
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        scope[method] = (path, ...rest) => app[method](prefix + path, ...rest);
      }
      pending.push(plugin(scope));
    },
    handle,
  };
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    app[method] = (path, ...rest) => {
      const handler = rest.pop();
      const [options = {}] = rest;
      const max = options.config?.rateLimit?.max;
      routes.push({ method: method.toUpperCase(), path, ...compile(path), handler, preHandlers: [options.preHandler ?? []].flat(), max });
    };
  }

  // Uploads are taken one at a time: each is held in memory, of which there is 128 MB.
  async function readUpload(request, release) {
    const before = lastUpload;
    lastUpload = new Promise((resolve) => release.push(resolve));
    await before;
    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().startsWith('multipart/form-data')) throw httpError(406, 'multipart_required');
    const part = parseFile(await readBody(request, config.maxUploadBytes + 64 * 1024), contentType);
    if (!part) return undefined;
    return {
      mimetype: part.mimetype,
      async toBuffer() {
        if (part.bytes.length > config.maxUploadBytes) throw httpError(413, 'file_too_large');
        return part.bytes;
      },
    };
  }

  async function run(request, url, reply, release) {
    let route;
    let match;
    for (const candidate of routes) {
      if (candidate.method !== request.method) continue;
      match = candidate.pattern.exec(url.pathname);
      if (match) {
        route = candidate;
        break;
      }
    }
    if (!route) return reply.code(404).send({ error: 'not_found' });

    const client = request.headers.get('cf-connecting-ip') ?? 'local';
    const key = route.max ? `${route.path} ${client}` : client;
    if (countRequest(key, MINUTE, Boolean(route.max)) > (route.max ?? rateLimit)) {
      return reply.code(429).header('retry-after', '60').send({ error: 'too_many_requests' });
    }

    const params = {};
    route.names.forEach((name, i) => {
      try {
        params[name] = decodeURIComponent(match[i + 1]);
      } catch {
        throw httpError(400, 'invalid_url');
      }
    });
    const input = {
      method: request.method,
      url: url.pathname + url.search,
      params,
      query: Object.fromEntries(url.searchParams),
      headers: { host: url.host, ...Object.fromEntries(request.headers) },
      cookies: parseCookies(request.headers.get('cookie')),
      server: app,
      log,
      user: null,
      body: undefined,
      file: () => readUpload(request, release),
    };
    const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';
    if (request.method !== 'GET' && !contentType.startsWith('multipart/')) {
      const text = (await readBody(request, JSON_LIMIT)).toString();
      if (contentType.startsWith('application/json')) {
        try {
          input.body = JSON.parse(text);
        } catch {
          throw httpError(400, 'invalid_json');
        }
      } else if (text) {
        throw httpError(415, 'unsupported_media_type');
      }
    }
    for (const preHandler of route.preHandlers) {
      await preHandler(input, reply);
      if (reply.sent) return reply;
    }
    return route.handler(input, reply);
  }

  async function handle(request) {
    await Promise.all(pending);
    const reply = new Reply();
    const release = [];
    let result;
    try {
      result = await run(request, new URL(request.url), reply, release);
    } catch (err) {
      if (!err.statusCode) console.error(err);
      reply.headers = new Headers();
      reply.code(err.statusCode ?? 500).send({ error: err.statusCode ? err.message : 'server_error' });
    } finally {
      release.forEach((done) => done());
    }
    // A WebSocket upgrade is a finished Response.
    if (result instanceof Response) return result;
    if (!reply.sent) reply.send(result);
    for (const hook of hooks) await hook(null, reply, reply.body);
    return new Response(reply.body, { status: reply.statusCode, headers: reply.headers });
  }

  return app;
}
