// safefetch.mjs — جلب آمن من السيرفر: وجهات عامة بس، حدود على الحجم والوقت وعدد الـredirects.
// بيشتغل على Node وعلى Cloudflare Workers (من غير أي اعتماد على node:*).

const BLOCK_HOSTS = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^metadata$/i,
  /^metadata\./i,
  /\.onion$/i,
];

function isIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) if (Number(m[i]) > 255) return false;
  return true;
}

function isIPv6(s) {
  if (!s.includes(':')) return false;
  return /^[0-9a-f:.]+$/i.test(s) && s.split(':').length >= 3;
}

export function isIp(s) {
  return isIPv4(s) || isIPv6(s);
}

export function isPrivateIp(ip) {
  if (isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true; // link-local + ميتاداتا السيرفر
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
    if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] >= 224) return true; // multicast + محجوز
    return false;
  }
  if (isIPv6(ip)) {
    const v = ip.toLowerCase().replace(/^\[|\]$/g, '');
    if (v === '::1' || v === '::') return true;
    if (v.startsWith('fe80') || v.startsWith('fc') || v.startsWith('fd')) return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  return true;
}

let dnsLookup;
let dnsLoaded = false;

async function getDnsLookup() {
  if (dnsLoaded) return dnsLookup;
  dnsLoaded = true;
  try {
    const mod = await import('node:dns/promises');
    dnsLookup = (mod.default && mod.default.lookup) || mod.lookup;
  } catch {
    dnsLookup = null;
  }
  return dnsLookup;
}

// بيرمي error لو العنوان مش مسموح.
// opts.dns = false معناها إن البيئة (زي Cloudflare Workers) مابتدعمش استعلام DNS
// وبنعتمد على إن المنصة نفسها بتمنع الاتصال بالشبكات الداخلية.
export async function assertPublicUrl(raw, opts = {}) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('bad-url');
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('bad-protocol');
  if (u.username || u.password) throw new Error('bad-url');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('bad-host');
  if (BLOCK_HOSTS.some((re) => re.test(host))) throw new Error('blocked-host');
  if (isIp(host)) {
    if (isPrivateIp(host)) throw new Error('blocked-ip');
    return u;
  }
  if (opts.dns === false) return u;
  const lookup = await getDnsLookup();
  if (!lookup) return u;
  let addrs = [];
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    throw new Error('dns-fail');
  }
  if (!addrs || !addrs.length) throw new Error('dns-fail');
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error('blocked-ip');
  }
  return u;
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

export async function safeFetchText(raw, opts = {}) {
  const maxBytes = opts.maxBytes || 512 * 1024;
  const maxRedirects = opts.maxRedirects == null ? 3 : opts.maxRedirects;
  const timeoutMs = opts.timeoutMs || 9000;
  const deadline = Date.now() + timeoutMs;
  let current = String(raw);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const u = await assertPublicUrl(current, opts);
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('timeout');
    const res = await fetch(u, {
      headers: { 'user-agent': UA, 'accept-language': 'en,ar;q=0.8', accept: 'text/html,*/*' },
      redirect: 'manual',
      signal: AbortSignal.timeout(left),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('bad-redirect');
      current = new URL(loc, u).toString();
      continue;
    }
    if (!res.ok || !res.body) return { status: res.status, text: '', url: u.toString() };

    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        truncated = true;
        try {
          await reader.cancel();
        } catch {}
        break;
      }
      chunks.push(value);
    }
    const size = chunks.reduce((n, c) => n + c.length, 0);
    const buf = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) {
      buf.set(c, off);
      off += c.length;
    }
    return { status: res.status, text: new TextDecoder().decode(buf), url: u.toString(), truncated };
  }
  throw new Error('too-many-redirects');
}
