import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { overlayView } from './step-sync.mjs';
import { applyInteraction } from './interaction.mjs';

const html = readFileSync(new URL('./mobile.html', import.meta.url));
const script = readFileSync(new URL('./mobile.js', import.meta.url));
const headers = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
};

export function makeMobileServer(store, { token, publicOrigin, onError = () => {} }) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('Missing dedicated mobile token');
  const origin = new URL(publicOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== publicOrigin || !origin.hostname.endsWith('.ts.net'))
    throw new Error('Invalid tailnet HTTPS origin');
  const secret = Buffer.from(token);
  const matched = header => typeof header === 'string' && Buffer.byteLength(header) === secret.length &&
    timingSafeEqual(Buffer.from(header), secret);
  const respond = (res, status, data, type = 'application/json; charset=utf-8') => {
    res.writeHead(status, { ...headers, 'Content-Type': type });
    res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
  };
  const listeners = new Set();
  const notify = () => { for (const wake of [...listeners]) wake(); };
  store.on('commit', notify);
  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      if (host !== origin.host && !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host))
        return respond(res, 403, { error: 'invalid_host' });
      if (req.headers.origin && req.headers.origin !== origin.origin)
        return respond(res, 403, { error: 'invalid_origin' });
      const url = new URL(req.url, 'http://127.0.0.1');
      // 2026-11-20: the phone shows the same page as the desktop overlay (FocusFlow /record/ on :9443).
      if (req.method === 'GET' && url.pathname === '/' && host === origin.host) {
        res.writeHead(302, { ...headers, Location: `https://${origin.hostname}:9443/record/` });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/') return respond(res, 200, html, 'text/html; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/mobile.js') return respond(res, 200, script, 'text/javascript; charset=utf-8');
      if (!matched(req.headers['x-sg-mobile-token'])) return respond(res, 401, { error: 'mobile_pairing_required' });
      if (req.method === 'GET' && url.pathname === '/view') {
        const since = url.searchParams.get('since');
        if (since !== null && !/^\d{1,16}$/.test(since)) return respond(res, 400, { error: 'invalid_cursor' });
        const seq = store.now().seq;
        function sendView() {
          const { sessions: _, ...view } = overlayView(store, { omitSessions: true });
          respond(res, 200, view);
        }
        if (since === null || +since !== seq) return sendView();
        if (listeners.size >= 16) return respond(res, 429, { error: 'too_many_requests' });
        const clear = () => { listeners.delete(wake); clearTimeout(timer); };
        const wake = () => {
          clear();
          if (res.destroyed) return;
          try { sendView(); } catch (error) { onError(error); respond(res, 500, { error: 'service_error' }); }
        };
        // A connected phone waits for a change or a 25s heartbeat; idle requests do no projection work.
        const timer = setTimeout(() => { clear(); res.writeHead(204, headers); res.end(); }, 25_000);
        timer.unref();
        listeners.add(wake);
        res.once('close', clear);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/command') {
        if (!req.headers['content-type']?.startsWith('application/json')) return respond(res, 415, { error: 'expected_json' });
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size <= 8192) chunks.push(chunk);
        }
        if (size > 8192) return respond(res, 413, { error: 'too_large' });
        let input;
        try { input = JSON.parse(Buffer.concat(chunks)); } catch { return respond(res, 400, { error: 'invalid_json' }); }
        const { id, action, conversationId, messageId, completedAt, text } = input ?? {};
        if (!/^[a-z0-9-]{16,80}$/i.test(id ?? '')) return respond(res, 400, { error: 'invalid_id' });
        if (action === 'ack') {
          const source = typeof conversationId === 'string' && store.row('sessions', conversationId)?.data;
          if (source?.source !== 'web' || typeof messageId !== 'string' || !Number.isFinite(completedAt))
            return respond(res, 422, { error: 'invalid_web_reply' });
          return respond(res, 200, applyInteraction(store, { id: `phone:${id}`, type: 'SG_ACK_REPLY',
            payload: { conversationId, messageId, completedAt } }));
        }
        if (action === 'capture' && typeof text === 'string' && text.trim() && text.length <= 2000)
          return respond(res, 200, applyInteraction(store, { id: `phone:${id}`, type: 'SG_ADD_INBOX',
            payload: { id: `phone:${id}`, text: text.trim(), source: 'phone' } }));
        return respond(res, 422, { error: 'unsupported_command' });
      }
      return respond(res, 404, { error: 'not_found' });
    } catch (error) {
      if (!error.status) onError(error);
      if (!res.headersSent) respond(res, error.status || 500, { error: error.status ? error.message : 'service_error' });
      else res.end();
    }
  });
  server.once('close', () => store.off('commit', notify));
  return server;
}
