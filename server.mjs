import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Hub, newCode, selfHosts } from './core.mjs';
import { resolveSource } from './resolve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.vtt': 'text/vtt; charset=utf-8',
};

const hub = new Hub();

// ---- حدود الاستخدام: مفيش endpoint بياخد لينكات أو يعمل غرف من غير سقف ----
const buckets = new Map(); // "ip|scope" -> { count, reset }

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf) return xf.split(',')[0].trim().slice(0, 60);
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function overLimit(req, scope, max, windowMs = 60000) {
  const key = clientIp(req) + '|' + scope;
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.reset) {
    b = { count: 0, reset: now + windowMs };
    buckets.set(key, b);
  }
  b.count += 1;
  if (buckets.size > 20000) {
    for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
  }
  return b.count > max;
}

const MAX_ROOMS = 3000;

// أوريجين التطبيق نفسه بس هو المسموح إنه يكون عنوان محلي (ملفات الموقع).
// مش بناخد الـhost header من الطلب: أي حد يقدر يزوّره ويعدّي الحماية بيه.
for (const h of ['localhost', '127.0.0.1', '[::1]']) selfHosts.add(`${h}:${PORT}`);
for (const env of ['PUBLIC_HOST', 'RENDER_EXTERNAL_HOSTNAME']) {
  const v = process.env[env];
  if (v) selfHosts.add(String(v).trim().toLowerCase());
}

// Cloudflare Realtime TURN: بنولّد credentials قصيرة الأجل من مفتاح السيرفر.
let cfCache = { at: 0, value: null };
const CF_TTL = 86400;
const CF_REFRESH_MS = 12 * 60 * 60 * 1000;

async function cloudflareTurn() {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID;
  const token = process.env.CLOUDFLARE_TURN_API_TOKEN;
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
    if (!res.ok) {
      console.warn('cloudflare turn: http ' + res.status);
      return cfCache.value;
    }
    const data = await res.json();
    const raw = data && data.iceServers;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const clean = list
      .filter((x) => x && x.urls)
      .map((x) => ({ urls: x.urls, username: x.username, credential: x.credential }));
    if (!clean.length) return cfCache.value;
    cfCache = { at: now, value: clean };
    return clean;
  } catch (err) {
    console.warn('cloudflare turn: ' + err.message);
    return cfCache.value;
  }
}

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

async function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return json(res, 400, { error: 'bad path' });
  }
  if (rel.includes('\0')) return json(res, 400, { error: 'bad path' });
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) return json(res, 403, { error: 'forbidden' });

  let info = null;
  try {
    info = await stat(file);
  } catch {}

  if (!info || !info.isFile()) {
    // أي مسار مش ملف → صفحة التطبيق (عشان لينكات الدعوة)
    if (!path.extname(rel)) {
      try {
        const buf = await readFile(path.join(PUBLIC, 'index.html'));
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache', 'content-length': buf.length });
        return res.end(buf);
      } catch {}
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('مش موجود');
  }

  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const isHtml = ext === '.html';
  const cache = isHtml ? 'no-cache' : 'public, max-age=300';
  const size = info.size;

  // Range — ضروري عشان تقديم وتأخير الفيديو
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m) {
      let start = m[1] === '' ? NaN : parseInt(m[1], 10);
      let end = m[2] === '' ? NaN : parseInt(m[2], 10);
      if (Number.isNaN(start) && Number.isNaN(end)) {
        res.writeHead(416, { 'content-range': `bytes */${size}` });
        return res.end();
      }
      if (Number.isNaN(start)) {
        start = Math.max(0, size - end);
        end = size - 1;
      } else if (Number.isNaN(end) || end >= size) {
        end = size - 1;
      }
      if (start > end || start >= size) {
        res.writeHead(416, { 'content-range': `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, {
        'content-type': type,
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${size}`,
        'accept-ranges': 'bytes',
        'cache-control': cache,
      });
      if (req.method === 'HEAD') return res.end();
      return createReadStream(file, { start, end }).pipe(res);
    }
  }

  res.writeHead(200, {
    'content-type': type,
    'content-length': size,
    'accept-ranges': 'bytes',
    'cache-control': cache,
  });
  if (req.method === 'HEAD') return res.end();
  return createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return json(res, 400, { error: 'bad url' });
  }
  const p = url.pathname;

  if (p === '/api/health') return json(res, 200, { ok: true, ...hub.stats() });

  if (p === '/api/new-room') {
    if (overLimit(req, 'new-room', 20)) return json(res, 429, { error: 'too many requests' });
    if (hub.rooms.size >= MAX_ROOMS) return json(res, 503, { error: 'busy' });
    let code = newCode();
    for (let i = 0; i < 20 && hub.rooms.has(code); i++) code = newCode();
    return json(res, 200, { code });
  }

  if (p === '/api/ice') {
    // من غير أي credentials: اللي في الغرفة بس هو اللي بياخد TURN، وده بيتبعتله
    // على الـwebsocket بعد ما يدخل. الـendpoint ده فاضل للـSTUN بس.
    return json(res, 200, {
      iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
      turn: 'none',
    });
  }

  if (p === '/api/resolve') {
    if (overLimit(req, 'resolve', 30)) {
      return json(res, 429, { kind: 'error', message: 'جرّب بعد شوية، في محاولات كتير في وقت قصير' });
    }
    const target = String(url.searchParams.get('url') || '').slice(0, 2048);
    if (!target) return json(res, 400, { kind: 'error', message: 'مفيش لينك' });
    try {
      const out = await resolveSource(target, { allowHosts: selfHosts });
      return json(res, 200, out);
    } catch (err) {
      return json(res, 200, { kind: 'error', message: 'مقدرتش أجيب اللينك ده، جرّب تاني أو استخدم لينك مباشر' });
    }
  }

  if (p === '/api/room') {
    if (overLimit(req, 'room', 60)) return json(res, 429, { error: 'too many requests' });
    const code = String(url.searchParams.get('code') || '').toUpperCase().slice(0, 12);
    const room = hub.rooms.get(code);
    if (!room) return json(res, 200, { exists: false });
    return json(res, 200, {
      exists: true,
      members: room.members.size,
      hasSource: !!room.source,
      title: room.source ? room.source.title : '',
    });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('method not allowed');
  }

  return serveStatic(req, res, p);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 600 * 1024 });

// إعدادات المكالمة بتتبعت للعضو بعد ما يدخل غرفة موجودة، مش لأي حد يطلب.
hub.onMemberJoin = (conn) => {
  const servers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const send = (extra) => {
    if (extra) servers.push(...extra);
    const turnUrl = process.env.TURN_URL;
    if (turnUrl) {
      servers.push({
        urls: turnUrl.split(',').map((x) => x.trim()).filter(Boolean),
        username: process.env.TURN_USER || '',
        credential: process.env.TURN_PASS || '',
      });
    }
    try {
      conn.send(JSON.stringify({ t: 'ice', iceServers: servers }));
    } catch {}
  };
  cloudflareTurn()
    .then((cf) => send(cf))
    .catch(() => send(null));
};

wss.on('connection', (ws) => {
  const conn = hub.attach((data) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(typeof data === 'string' ? data : JSON.stringify(data));
  });
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  ws.on('message', (data) => hub.handle(conn, data.toString()));
  ws.on('close', () => {
    conn.alive = false;
    hub.detach(conn, true);
  });
  ws.on('error', () => {
    conn.alive = false;
  });
  ws.send(JSON.stringify({ t: 'hello', id: conn.id, serverNow: Date.now() }));
});

// بنطفي الاتصالات اللي ماتت
const keepAlive = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {}
  }
  hub.tick();
}, 25000);

server.on('close', () => clearInterval(keepAlive));

server.listen(PORT, () => {
  console.log(`سينما معاً شغالة على http://localhost:${PORT}`);
});
