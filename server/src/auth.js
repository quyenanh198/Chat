import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify } from 'jose';

export const SESSION_COOKIE_NAME = 'lb_session';
const JWT_ALG = 'HS256';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

// scrypt because it is built into both Node and Cloudflare Workers; the parameters are OWASP's (16 MB of memory).
const SCRYPT = { N: 2 ** 14, r: 8, p: 5 };
const scryptAsync = promisify(scrypt);

// Hashes a plaintext password for storage (users.pass_hash): `scrypt$<salt>$<key>`.
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(String(password).normalize('NFC'), salt, 32, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

// Verifies a plaintext password against a stored hash. Never throws —
// a malformed hash or wrong password both resolve to false.
export async function verifyPassword(hash, password) {
  try {
    const [scheme, salt, key] = hash.split('$');
    const expected = Buffer.from(key, 'base64');
    if (scheme !== 'scrypt' || expected.length !== 32) return false;
    const actual = await scryptAsync(String(password).normalize('NFC'), Buffer.from(salt, 'base64'), 32, SCRYPT);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Signs a stateless session JWT (sub = user id) with the app's session secret.
export function signSession(userId, sessionSecret) {
  const key = new TextEncoder().encode(sessionSecret);
  return new SignJWT({ sub: String(userId) })
    .setProtectedHeader({ alg: JWT_ALG })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(key);
}

// Verifies a session JWT and returns its payload. Throws if invalid/expired.
async function verifySession(token, sessionSecret) {
  const key = new TextEncoder().encode(sessionSecret);
  const { payload } = await jwtVerify(token, key, { algorithms: [JWT_ALG] });
  return payload;
}

export function setSessionCookie(reply, token) {
  reply.setCookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

export function clearSessionCookie(reply) {
  reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
}

// Strips internal columns (pass_hash) and normalizes is_admin to a boolean
// for anything sent back to the client.
export function serializeUser(user) {
  return {
    id: user.id,
    username: user.username,
    is_admin: !!user.is_admin,
    display_name: user.display_name || user.username,
    avatar_at: user.avatar_at || null,
    media_mode: user.media_mode,
    farm_notify: user.farm_notify == null ? true : !!user.farm_notify,
  };
}

// Fastify preHandler: reads the lb_session cookie, verifies the JWT, loads
// the user from the db, and attaches it as req.user = {id, username,
// is_admin, media_mode}. Replies 401 and short-circuits the route on any
// failure (missing cookie, bad/expired token, or deleted user).
export async function requireUser(request, reply) {
  const token = request.cookies[SESSION_COOKIE_NAME];
  if (!token) {
    return reply.code(401).send({ error: 'unauthorized' });
  }

  let payload;
  try {
    payload = await verifySession(token, request.server.config.sessionSecret);
  } catch {
    return reply.code(401).send({ error: 'unauthorized' });
  }

  const userId = Number(payload.sub);
  const user = request.server.db
    .prepare('SELECT id, username, display_name, avatar_at, is_admin, media_mode, farm_notify, password_changed_at FROM users WHERE id = ?')
    .get(userId);
  if (!user) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
  // Phiên cấp trước lần đặt lại mật khẩu gần nhất: không còn hiệu lực.
  if (user.password_changed_at && Number(payload.iat) < user.password_changed_at) {
    return reply.code(401).send({ error: 'unauthorized' });
  }

  request.user = serializeUser(user);
}
