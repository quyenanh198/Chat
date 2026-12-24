import { registerAuthRoutes } from './routes/auth.js';
import { registerMeRoutes } from './routes/me.js';
import { registerUsersRoutes } from './routes/users.js';
import { registerInviteRoutes } from './routes/invites.js';
import { registerPasswordResetRoutes } from './routes/password-resets.js';
import { registerGifRoutes } from './routes/gif.js';
import { registerStickerRoutes } from './routes/stickers.js';
import { registerEmbedRoutes } from './routes/embed.js';
import { registerConversationRoutes } from './routes/conversations.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerStoryRoutes } from './routes/stories.js';
import { registerPushRoutes } from './routes/push.js';

// Truncates a text message body to a short push-notification excerpt.
function excerptBody(body, maxLen = 80) {
  const trimmed = (body ?? '').trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

// The push-notification body line for a message: an excerpt for text,
// a fixed emoji label for media (never leaks a caption-less media body).
function pushBodyFor(message) {
  if (message.kind === 'image') return '📷 Photo';
  if (message.kind === 'video') return '🎥 Video';
  return excerptBody(message.body);
}

// The app itself, without the machinery around it: `app` is Fastify on the Mac (app.js) and the small
// router in cloud/http.js on Cloudflare. It must already carry config, db, storage, pushToUsers and
// sendPush, and parse cookies, JSON and multipart bodies.
export function registerCore(app) {
  const { config, db } = app;

  // Called after a text or media message is inserted (both routes/
  // conversations.js and routes/media.js call this the same way). Notifies
  // every OTHER participant over WS immediately, then web-pushes anyone
  // among them without an open socket (sendPush itself skips anyone with
  // one, and is a safe no-op when VAPID isn't configured).
  //
  // `mentionIds` (participants @-tagged in the body) and `replyAuthorId`
  // (author of the message being replied to) get their own push title so a
  // phone shows "X nhắc đến bạn" / "X trả lời bạn" instead of a plain new-
  // message line; everyone else gets the generic one.
  app.decorate('notifyNewMessage', async (conversationId, message, { mentionIds = [], replyAuthorId = null } = {}) => {
    const recipientIds = db
      .prepare('SELECT user_id FROM participants WHERE conversation_id = ? AND user_id != ?')
      .all(conversationId, message.sender_id)
      .map((row) => row.user_id);
    if (recipientIds.length === 0) return;

    app.pushToUsers(recipientIds, { type: 'message:new', conversation_id: conversationId, message });

    const sender = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(message.sender_id);
    const senderName = sender?.display_name || sender?.username || 'Lazybutts';
    const body = pushBodyFor(message);
    const url = `/chat/${conversationId}`;
    const mentioned = new Set(mentionIds.filter((id) => recipientIds.includes(id)));
    const replied = replyAuthorId !== null && recipientIds.includes(replyAuthorId) && !mentioned.has(replyAuthorId)
      ? replyAuthorId
      : null;
    const others = recipientIds.filter((id) => !mentioned.has(id) && id !== replied);
    await Promise.all([
      mentioned.size > 0 && app.sendPush([...mentioned], { title: `📣 ${senderName} nhắc đến bạn`, body, url }),
      replied !== null && app.sendPush([replied], { title: `↩️ ${senderName} trả lời bạn`, body, url }),
      others.length > 0 && app.sendPush(others, { title: senderName, body, url }),
    ]);
  });

  // Called after a story is inserted. Broadcast-only over WS to every OTHER
  // user in the app (stories aren't scoped to a conversation) — no push,
  // per spec ("đỡ ồn" — keep it quiet).
  app.decorate('notifyNewStory', (posterId, storyId) => {
    const otherUserIds = db.prepare('SELECT id FROM users WHERE id != ?').all(posterId).map((row) => row.id);
    app.pushToUsers(otherUserIds, { type: 'story:new', user_id: posterId, story_id: storyId });
  });

  // Called after a brand-new conversation is created (not the dedupe path
  // that returns an existing 1-1 conversation). WS-only, to every
  // participant except the one who created it.
  app.decorate('notifyNewConversation', (conversation, creatorId) => {
    const otherIds = conversation.participants.filter((p) => p.id !== creatorId).map((p) => p.id);
    app.pushToUsers(otherIds, { type: 'conversation:new', conversation });
  });

  // Service-to-service endpoint for the farm game (Nông trại vui vẻ), which
  // lives behind the same public host (path /farm/*) but in its own
  // container: it authenticates its players by forwarding their lb_session
  // cookie to /api/me, and calls this route to web-push a player (e.g. "your
  // crops got stolen"). Guarded by a shared secret — the route only exists
  // when FARM_INTERNAL_SECRET is configured, and the caller must present the
  // same value.
  if (config.farmInternalSecret) {
    app.post('/internal/farm/notify', async (request, reply) => {
      if (request.headers['x-farm-secret'] !== config.farmInternalSecret) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      const { userIds, title, body, url } = request.body ?? {};
      if (!Array.isArray(userIds) || userIds.length === 0 || !title) {
        return reply.code(400).send({ error: 'bad_request' });
      }
      // Chỉ gửi cho người còn bật "Thông báo game" trong Cài đặt.
      const ids = userIds.map(Number).filter((n) => Number.isInteger(n));
      const allowed = ids.length
        ? app.db.prepare(`SELECT id FROM users WHERE farm_notify = 1 AND id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => r.id)
        : [];
      if (allowed.length) {
        await app.sendPush(allowed, {
          title: String(title),
          body: String(body ?? ''),
          url: typeof url === 'string' && url.startsWith('/') ? url : '/farm/',
        });
      }
      return reply.send({ ok: true, sent: allowed.length, muted: ids.length - allowed.length });
    });
  }

  // Security headers on every response (API, WS upgrade errors, and the
  // static SPA alike) — onSend runs for every reply regardless of which
  // handler/plugin produced it, including Fastify's own error/404 replies.
  // nosniff blocks a browser from MIME-sniffing an uploaded media file (see
  // media.js/routes/media.js) into something it treats as executable
  // (HTML/JS); no-referrer keeps chat URLs (which embed conversation/message
  // ids) out of any Referer header sent to a third party; frame-ancestors
  // 'none' stops this app from being framed by another site (clickjacking).
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "frame-ancestors 'none'");
    return payload;
  });

  app.register(
    async (api) => {
      await registerAuthRoutes(api);
      await registerMeRoutes(api);
      await registerUsersRoutes(api);
      await registerInviteRoutes(api);
      await registerPasswordResetRoutes(api);
      await registerGifRoutes(api);
      await registerStickerRoutes(api);
      await registerEmbedRoutes(api);
      await registerConversationRoutes(api);
      await registerMediaRoutes(api);
      await registerStoryRoutes(api);
      await registerPushRoutes(api);
    },
    { prefix: '/api' },
  );

}
