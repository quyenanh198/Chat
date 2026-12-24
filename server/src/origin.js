// True when `origin` (an Origin request header value, e.g.
// "https://evil.example") names a different host than `hostHeader` (the
// Host header of the same request, e.g. "chat.example:8082"). Same-origin
// WS upgrades from a browser always carry a matching Origin; a cross-site
// page trying to ride the victim's session cookie into our /ws endpoint
// sends its own (different) Origin. Non-browser clients (curl, the ws
// library used in our own tests, mobile apps) typically send no Origin at
// all, which this deliberately does NOT reject — there is no cookie-riding
// risk for a client that isn't a browser honoring the Origin header in the
// first place, and rejecting absent-Origin would break every non-browser
// client for no security benefit.
function isCrossOrigin(origin, hostHeader) {
  if (!origin) return false;
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    // Unparseable Origin header — fail closed rather than let a malformed
    // value slip through as "same-origin".
    return true;
  }
  return originHost !== hostHeader;
}

// Fastify preHandler: rejects (403) an upgrade whose Origin header names a
// different host than the request's own Host header. Runs before
// `requireUser` so a cross-site page can't even get as far as the cookie
// check. See isCrossOrigin's comment for why an absent Origin is allowed
// through.
export async function checkOrigin(request, reply) {
  if (isCrossOrigin(request.headers.origin, request.headers.host)) {
    return reply.code(403).send({ error: 'origin_not_allowed' });
  }
}
