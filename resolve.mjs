// resolve.mjs — يحوّل أي لينك فيلم لمصدر يقدر المتصفح يشغّله.
// ده الجزء اللي بيفك لينكات تليجرام ودرايف ويوتيوب.

import { safeFetchText, isPrivateIp, isIp } from './safefetch.mjs';

const MAX_INPUT = 2048;

const cache = new Map(); // url -> { at, value }
const CACHE_MS = 10 * 60 * 1000;

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

export function classify(input, opts = {}) {
  const raw = String(input || '').trim().slice(0, MAX_INPUT);
  if (!raw) return { kind: 'error', message: 'اكتب لينك الفيلم الأول' };
  // أي سكيم غير http/https مرفوض من الأول (file: ، javascript: ، data: …)
  const scheme = raw.match(/^([a-z][a-z0-9+.-]*):/i);
  if (scheme && !/^https?$/i.test(scheme[1])) {
    // اسم دومين مع بورت (example.com:8080/x) مش سكيم، فمش بنرفضه هنا
    const rest = raw.slice(scheme[0].length);
    const looksLikeHostPort = /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(scheme[1]) && /^\d/.test(rest);
    if (!looksLikeHostPort) {
      return { kind: 'error', code: 'bad-protocol', message: 'اللينك لازم يبدأ بـ http أو https' };
    }
  }
  const withProto = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
  let u;
  try {
    u = new URL(withProto);
  } catch {
    return { kind: 'error', message: 'اللينك مش مفهوم. اتأكد إنه كامل' };
  }
  if (!/^https?:$/.test(u.protocol)) return { kind: 'error', message: 'اللينك لازم يبدأ بـ http' };

  const host = u.hostname.replace(/^www\./, '').toLowerCase();

  // حماية: ممنوع لينكات على شبكة داخلية أو عنوان جهاز أو ميتاداتا السيرفر.
  // اللينك ده بيتحمّل في متصفح كل اللي في الغرفة، فلو سِيب مفتوح يقدر يخلي
  // متصفحهم يضرب راوتر البيت أو خدمة داخلية.
  const bareHost = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const hostIsIp = isIp(bareHost);
  const selfHost = opts.allowHosts && opts.allowHosts.has(u.host.toLowerCase());
  if (
    !selfHost &&
    (hostIsIp && isPrivateIp(bareHost) ||
    /^localhost$/i.test(host) ||
    /\.localhost$/i.test(host) ||
    /\.local$/i.test(host) ||
    /\.internal$/i.test(host) ||
      /^metadata\./i.test(host) ||
      u.username ||
      u.password)
  ) {
    return { kind: 'error', code: 'private-host', message: 'اللينك ده على شبكة داخلية أو جهاز خاص، ومش هيشتغل هنا. هات لينك عام من النت' };
  }

  // يوتيوب
  const yt = withProto.match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/
  );
  if (yt) return { kind: 'youtube', id: yt[1], url: withProto };

  // جوجل درايف
  const gd = withProto.match(/drive(?:\.usercontent)?\.google\.com\/(?:file\/d\/|open\?id=|download\?id=|uc\?[^#]*id=)([\w-]{10,})/);
  if (gd) return { kind: 'drive', id: gd[1], url: withProto };

  // تليجرام — قناة خاصة (مش هينفع)
  const tgPrivate = withProto.match(/t(?:elegram)?\.me\/c\/(\d+)\/(\d+)/);
  if (tgPrivate) return { kind: 'error', code: 'tg-private', message: 'اللينك ده من قناة تليجرام خاصة، ومش بيتفتح من برة تليجرام. لازم اللينك يكون من قناة عامة (زي t.me/اسم_القناة/رقم)' };

  // تليجرام — بوست في قناة عامة
  const tg = withProto.match(/t(?:elegram)?\.me\/(?:s\/)?([A-Za-z][\w\d_]{2,})\/(\d+)/);
  if (tg) return { kind: 'telegram', channel: tg[1], post: tg[2], url: withProto };

  // تليجرام — أي لينك تاني على t.me
  if (/(^|\.)t(?:elegram)?\.me$/.test(host)) {
    return { kind: 'error', code: 'tg-shape', message: 'اللينك ده مش لينك فيلم. افتح البوست نفسه في تليجرام وانسخ اللينك بتاعه (t.me/اسم_القناة/رقم)' };
  }

  if (/\.m3u8($|\?)/i.test(u.pathname + u.search)) return { kind: 'hls', url: withProto };

  return { kind: 'direct', url: withProto };
}

async function fetchText(url, opts = {}) {
  // جلب محدود: وجهات عامة بس (وبعد كل redirect)، حد أقصى للحجم والوقت وعدد التحويلات.
  return safeFetchText(url, { maxBytes: 512 * 1024, maxRedirects: 3, timeoutMs: 9000, dns: opts.dns });
}

function pickVideoSrc(html) {
  const m = html.match(/<video[^>]+src="([^"]+)"/i);
  if (m) return decodeEntities(m[1]);
  const m2 = html.match(/<video[^>]*>[\s\S]{0,400}?<source[^>]+src="([^"]+)"/i);
  if (m2) return decodeEntities(m2[1]);
  return '';
}

function pickPoster(html) {
  const bg = html.match(/background-image:\s*url\('([^']+)'\)/i);
  if (bg) return decodeEntities(bg[1]);
  const og = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
  if (og) return decodeEntities(og[1]);
  return '';
}

function pickTitle(html) {
  const og = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i);
  if (og) return decodeEntities(og[1]).slice(0, 120);
  return '';
}

async function resolveTelegram(url, channel, post, opts = {}) {
  const tries = [
    `https://t.me/${channel}/${post}?embed=1&mode=tme`,
    `https://t.me/${channel}/${post}?embed=1`,
    `https://t.me/${channel}/${post}`,
  ];
  let lastHtml = '';
  for (const t of tries) {
    let html = '';
    try {
      const r = await fetchText(t, opts);
      html = r.text || '';
    } catch {
      continue;
    }
    lastHtml = html || lastHtml;
    const src = pickVideoSrc(html);
    if (src) {
      return {
        kind: 'direct',
        url: src,
        poster: pickPoster(html),
        title: pickTitle(html) || 'فيلم من تليجرام',
        note: 'اتجاب من تليجرام',
      };
    }
  }
  // مفيش فيديو مباشر: البوست ممكن يكون ملف (مش فيديو) أو قناة مقفولة
  const isDocument = /tgme_widget_message_document|tgme_widget_message_document_title/.test(lastHtml);
  return {
    kind: 'error',
    code: 'tg-no-video',
    message: isDocument
      ? 'البوست ده ملف مرفوع مش فيديو متظبط، وتليجرام مش بيدّي لينك مباشر للملفات دي. لو الملف mp4 ارفعه على درايف وشغّله من هنا'
      : 'مقدرتش أطلع الفيديو من البوست ده. اتأكد إن القناة عامة والبوست فيه فيديو',
    embedUrl: `https://t.me/${channel}/${post}?embed=1`,
  };
}

function driveDirect(id) {
  return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`;
}

export async function resolveSource(input, opts = {}) {
  const c = classify(input, opts);
  if (c.kind === 'error') return c;

  if (c.kind === 'drive') {
    return {
      kind: 'direct',
      url: driveDirect(c.id),
      title: 'ملف من جوجل درايف',
      note: 'لازم الملف يكون مشارك للكل (Anyone with the link)',
    };
  }

  if (c.kind === 'youtube') {
    return { kind: 'youtube', url: c.url, title: 'فيديو يوتيوب', note: '' };
  }

  if (c.kind === 'telegram') {
    const key = 'tg:' + c.channel + '/' + c.post;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await resolveTelegram(c.url, c.channel, c.post, opts);
    if (cache.size >= 500) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
    cache.set(key, { at: Date.now(), value });
    return value;
  }

  return { kind: c.kind === 'hls' ? 'hls' : 'direct', url: c.url, title: '', note: '' };
}

export function _cacheSize() {
  return cache.size;
}
