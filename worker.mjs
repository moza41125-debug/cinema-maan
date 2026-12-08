// worker.mjs — نفس التطبيق بس على Cloudflare Workers + Durable Objects.
// كل غرف التطبيق عايشة في Durable Object واحد (اسمه "main")، فالذاكرة والتزامن
// زي السيرفر العادي بالظبط. الملفات الثابتة بتتقدم من Workers Assets.

import { Hub, newCode, selfHosts } from './core.mjs';
import { resolveSource } from './resolve.mjs';

const STUN_URLS = ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'];
const MAX_ROOMS = 3000;

// ---- مفاتيح كلاودفلير TURN: بتتقرأ من متغيرات البيئة على السيرفر بس ----
let cfCache = { at: 0, value: null };
const CF_TTL = 86400;
const CF_REFRESH_MS = 12 * 60 * 60 * 1000;

async function cloudflareTurn(env) {
  const keyId = env && env.CLOUDFLARE_TURN_KEY_ID;
  const token = env && env.CLOUDFLARE_TURN_API_TOKEN;
  if (!keyId || !token) return null;
  const now = Date.now();
  if (cfCache.value && now - cfCache.at < CF_REFRESH_MS) return cfCache.value;
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: CF_TTL }),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!res.ok) return cfCache.value;
    const data = await res.json();
    const raw = data && data.iceServers;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const clean = list
      .filter((x) => x && x.urls)
      .map((x) => ({ urls: x.urls, username: x.username, credential: x.credential }));
    if (!clean.length) return cfCache.value;
    cfCache = { at: now, value: clean };
    return clean;
  } catch {
    return cfCache.value;
  }
}

function jsonResponse(body, code = 200) {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// ---------------- Durable Object: الغرف + الشات + التزامن ----------------
export class HubDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.hub = new Hub();
    this.buckets = new Map();

    this.hub.onMemberJoin = (conn) => {
      const servers = [{ urls: [...STUN_URLS] }];
      const send = (cf) => {
        if (cf) servers.push(...cf);
        const turnUrl = this.env && this.env.TURN_URL;
        if (turnUrl) {
          servers.push({
            urls: turnUrl.split(',').map((x) => x.trim()).filter(Boolean),
            username: (this.env && this.env.TURN_USER) || '',
            credential: (this.env && this.env.TURN_PASS) || '',
          });
        }
        try {
          conn.send(JSON.stringify({ t: 'ice', iceServers: servers }));
        } catch {}
      };
      cloudflareTurn(this.env)
        .then((cf) => send(cf))
        .catch(() => send(null));
    };

    // تنظيف الغرف الفاضية
    try {
      setInterval(() => this.hub.tick(), 25000);
    } catch {}
  }

  overLimit(request, scope, max, windowMs = 60000) {
    const ip =
      request.headers.get('cf-connecting-ip') ||
      request.headers.get('x-forwarded-for') ||
      'unknown';
    const key = ip + '|' + scope;
    const now = Date.now();
    let b = this.buckets.get(key);
    if (!b || now > b.reset) {
      b = { count: 0, reset: now + windowMs };
      this.buckets.set(key, b);
    }
    b.count += 1;
    if (this.buckets.size > 20000) {
      for (const [k, v] of this.buckets) if (now > v.reset) this.buckets.delete(k);
    }
    return b.count > max;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;

    // أوريجين التطبيق نفسه (اللي الطلب وصل عليه) مسموح: ملفات الموقع مش شبكة داخلية
    selfHosts.add(url.host.toLowerCase());

    if (p === '/ws') return this.handleWs(request);

    if (p === '/api/health') return jsonResponse({ ok: true, ...this.hub.stats() });

    if (p === '/api/new-room') {
      if (this.overLimit(request, 'new-room', 20)) return jsonResponse({ error: 'too many requests' }, 429);
      if (this.hub.rooms.size >= MAX_ROOMS) return jsonResponse({ error: 'busy' }, 503);
      let code = newCode();
      for (let i = 0; i < 20 && this.hub.rooms.has(code); i++) code = newCode();
      return jsonResponse({ code });
    }

    if (p === '/api/room') {
      if (this.overLimit(request, 'room', 60)) return jsonResponse({ error: 'too many requests' }, 429);
      const code = String(url.searchParams.get('code') || '').toUpperCase().slice(0, 12);
      const room = this.hub.rooms.get(code);
      if (!room) return jsonResponse({ exists: false });
      return jsonResponse({
        exists: true,
        members: room.members.size,
        hasSource: !!room.source,
        title: room.source ? room.source.title : '',
      });
    }

    return jsonResponse({ error: 'not found' }, 404);
  }

  handleWs(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    const conn = this.hub.attach((data) => {
      try {
        server.send(typeof data === 'string' ? data : JSON.stringify(data));
      } catch {}
    });
    server.addEventListener('message', (e) => {
      const raw = typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data);
      this.hub.handle(conn, raw);
    });
    server.addEventListener('close', () => {
      conn.alive = false;
      this.hub.detach(conn, true);
    });
    server.addEventListener('error', () => {
      conn.alive = false;
    });

    server.send(JSON.stringify({ t: 'hello', id: conn.id, serverNow: Date.now() }));
    return new Response(null, { status: 101, webSocket: client });
  }
}

// ملفات الموقع (الفيديو التجريبي وHLS): Workers Assets مابتدعمش Range في التطوير
// المحلي، والفيديو محتاج 206 عشان التقديم والتأخير. فبنقطّعها هنا بنفسنا.
async function serveMedia(request, env) {
  const asset = await env.ASSETS.fetch(new Request(request.url, { method: 'GET' }));
  if (!asset.ok) return asset;
  const buf = await asset.arrayBuffer();
  const size = buf.byteLength;
  const type = asset.headers.get('content-type') || 'application/octet-stream';
  const base = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=300',
  };
  const range = request.headers.get('range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m) {
      let start = m[1] === '' ? NaN : parseInt(m[1], 10);
      let end = m[2] === '' ? NaN : parseInt(m[2], 10);
      if (Number.isNaN(start) && Number.isNaN(end)) {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      }
      if (Number.isNaN(start)) {
        start = Math.max(0, size - end);
        end = size - 1;
      } else if (Number.isNaN(end) || end >= size) {
        end = size - 1;
      }
      if (start > end || start >= size) {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      }
      return new Response(buf.slice(start, end + 1), {
        status: 206,
        headers: {
          ...base,
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${size}`,
        },
      });
    }
  }
  return new Response(buf, { status: 200, headers: { ...base, 'content-length': String(size) } });
}

// ---------------- الـWorker: التوجيه ----------------
const resolveBuckets = new Map();

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
}

function overLimit(request, scope, max, windowMs = 60000) {
  const key = clientIp(request) + '|' + scope;
  const now = Date.now();
  let b = resolveBuckets.get(key);
  if (!b || now > b.reset) {
    b = { count: 0, reset: now + windowMs };
    resolveBuckets.set(key, b);
  }
  b.count += 1;
  if (resolveBuckets.size > 20000) {
    for (const [k, v] of resolveBuckets) if (now > v.reset) resolveBuckets.delete(k);
  }
  return b.count > max;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    // فك اللينكات: مش محتاج حالة غرف، فبيتنفذ في الـWorker على طول
    if (p === '/api/resolve') {
      if (overLimit(request, 'resolve', 30)) {
        return jsonResponse({ kind: 'error', message: 'جرّب بعد شوية، في محاولات كتير في وقت قصير' }, 429);
      }
      const target = String(url.searchParams.get('url') || '').slice(0, 2048);
      if (!target) return jsonResponse({ kind: 'error', message: 'مفيش لينك' }, 400);
      try {
        // dns:false — Workers مابتدعمش استعلام DNS، وكلاودفلير بتمنع الاتصال بالشبكات
        // الداخلية على مستوى المنصة. فحص العناوين المكتوبة بالأرقام شغال زي ما هو.
        // allowHosts: أوريجين التطبيق نفسه مسموح (ملفات الموقع التجريبية)، مش شبكة داخلية
        const out = await resolveSource(target, { dns: false, allowHosts: new Set([url.host.toLowerCase()]) });
        return jsonResponse(out);
      } catch {
        return jsonResponse({ kind: 'error', message: 'مقدرتش أجيب اللينك ده، جرّب تاني أو استخدم لينك مباشر' });
      }
    }

    // STUN بس: TURN بيتبعت للعضو على الـWebSocket بعد ما يدخل الغرفة
    if (p === '/api/ice') {
      return jsonResponse({ iceServers: [{ urls: [...STUN_URLS] }], turn: 'none' });
    }

    if (p.startsWith('/media/')) return serveMedia(request, env);

    if (p === '/ws' || p === '/api/health' || p === '/api/new-room' || p === '/api/room') {
      const stub = env.HUB.get(env.HUB.idFromName('main'));
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
