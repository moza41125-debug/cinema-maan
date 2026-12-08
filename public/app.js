// app.js — واجهة «سينما معاً»: غرف، تزامن، شات، ومكالمة WebRTC.

const $ = (id) => document.getElementById(id);

const S = {
  ws: null,
  me: { id: null, name: '' },
  code: '',
  isHost: false,
  hostId: null,
  source: null,
  playback: { playing: false, position: 0, at: 0 },
  members: [],
  messages: [],
  offset: 0, // serverNow - localNow
  joining: false,
  leaving: false,
  applying: false,
  retry: 0,
  localFile: null,
  localUrl: null,
  chatOpen: false,
  unread: 0,
  ice: [{ urls: 'stun:stun.l.google.com:19302' }],
  subs: null,
  subsOn: true,
  waitAll: true,
  waitingFor: false,
  waitTimer: null,
  buffering: [],
  lastTarget: 0,
};

const video = $('video');
const ytHost = $('yt-host');

/* ================= أدوات ================= */

function toast(text, ms = 2400) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

function fmt(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function serverNow() {
  return Date.now() + S.offset;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {}
    ta.remove();
    return ok;
  }
}

/* ================= الاتصال ================= */

function send(obj) {
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj));
}

function connect(create) {
  if (S.joining) return;
  S.joining = true;
  S.leaving = false;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  S.ws = ws;

  ws.onopen = () => {
    S.retry = 0;
    send({ t: 'join', code: S.code, name: S.me.name, create: !!create });
    // نبضة كل ٣٠ ثانية: بتخلي الاتصال عايش ورا البروكسيات
    if (S.hb) clearInterval(S.hb);
    S.hb = setInterval(() => {
      if (S.ws && S.ws.readyState === 1) send({ t: 'ping', at: Date.now() });
    }, 30000);
  };

  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    handle(msg);
  };

  ws.onclose = () => {
    S.joining = false;
    if (S.leaving) return;
    if (S.code) {
      S.retry += 1;
      const wait = Math.min(8000, 700 * S.retry);
      toast('الاتصال قطع… بحاول أرجع', 2000);
      setTimeout(() => {
        if (!S.leaving && S.code) connect(false);
      }, wait);
    }
  };

  ws.onerror = () => {};
}

function handle(msg) {
  switch (msg.t) {
    case 'hello':
      S.me.id = msg.id;
      S.offset = msg.serverNow - Date.now();
      break;
    case 'ice':
      // إعدادات المكالمة بتيجي من السيرفر بعد ما ندخل الغرفة (فيها TURN لو متظبط)
      if (Array.isArray(msg.iceServers) && msg.iceServers.length) S.ice = msg.iceServers;
      break;
    case 'state':
      onState(msg);
      break;
    case 'presence':
      S.members = msg.members || [];
      S.hostId = msg.hostId;
      S.isHost = S.hostId === S.me.id;
      renderMembers();
      renderHostUI();
      break;
    case 'source':
      S.playback = msg.playback || { playing: false, position: 0, at: Date.now() };
      applySubs(null);
      loadSource(msg.source);
      renderHostUI();
      break;
    case 'playback':
      follow(msg);
      break;
    case 'chat':
      addMessage(msg.message);
      break;
    case 'sys':
      addMessage(msg.message);
      break;
    case 'pong':
      if (typeof msg.echo === 'number') {
        const rtt = Date.now() - msg.echo;
        S.offset = msg.at + rtt / 2 - Date.now();
      }
      break;
    case 'error':
      handleError(msg);
      break;
    case 'rtc':
      onRtc(msg);
      break;
    case 'callers':
      onCallers(msg.ids || []);
      break;
    case 'subs':
      applySubs(msg.subs);
      break;
    case 'buffer':
      onBufferIds(msg.ids || []);
      break;
  }
}

function onState(msg) {
  S.me.id = msg.you.id;
  S.me.name = msg.you.name;
  S.code = msg.code;
  S.hostId = msg.hostId;
  S.isHost = msg.isHost;
  S.members = msg.members || [];
  S.messages = msg.messages || [];
  S.offset = msg.serverNow - Date.now();
  S.playback = msg.playback;

  localStorage.setItem('cinema_name', S.me.name);
  showRoom();
  renderMembers();
  renderHostUI();
  renderMessages();
  if (msg.subs) applySubs(msg.subs);
  renderWaitChip();
  if (msg.buffering) onBufferIds(msg.buffering);
  if (msg.source) loadSource(msg.source).then(() => follow({ ...msg.playback, playing: msg.playback.playing }));
  else loadSource(null);
  setTimeout(() => send({ t: 'ping', at: Date.now() }), 400);
}

function handleError(msg) {
  toast(msg.message || 'حصل خطأ', 3500);
  if (msg.code === 'no-room' || msg.code === 'bad-code') {
    S.leaving = true;
    if (S.ws) S.ws.close();
    showHome();
    $('input-code').value = S.code;
  }
}

/* ================= الشاشات ================= */

function showHome() {
  $('screen-home').classList.remove('hidden');
  $('screen-room').classList.add('hidden');
  S.code = '';
}

function showRoom() {
  $('screen-home').classList.add('hidden');
  $('screen-room').classList.remove('hidden');
  $('room-code').textContent = S.code;
}

/* ================= الأعضاء ================= */

function renderMembers() {
  const box = $('members');
  box.innerHTML = '';
  for (const m of S.members) {
    const el = document.createElement('div');
    el.className = 'member' + (m.isHost ? ' host' : '');
    const initial = (m.name || '؟').trim().charAt(0);
    el.innerHTML = `<span class="avatar" style="background:${m.color}">${escapeHtml(initial)}</span>
      <span>${escapeHtml(m.name)}${m.id === S.me.id ? ' (انت)' : ''}</span>
      ${m.isHost ? '<span class="crown">مضيف</span>' : ''}`;
    box.appendChild(el);
  }
}

function renderHostUI() {
  const guest = !S.isHost;
  $('host-note').classList.toggle('hidden', !guest);
  $('btn-add-film').classList.toggle('hidden', guest || !!S.source);
  $('btn-change-film').classList.toggle('hidden', guest || !S.source);
  $('btn-play').disabled = guest;
  $('seek').disabled = guest;
  const isLocal = S.source && S.source.kind === 'local';
  $('btn-same-file').classList.toggle('hidden', !(isLocal && !S.isHost));
  $('btn-same-file').classList.toggle('hidden', !(isLocal && guest));
}

/* ================= الرسائل ================= */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function addMessage(m) {
  if (!m) return;
  S.messages.push(m);
  appendMessage(m);
  if (m.kind !== 'sys' && !S.chatOpen) {
    S.unread += 1;
    const b = $('chat-badge');
    b.textContent = String(S.unread);
    b.classList.remove('hidden');
  }
}

function appendMessage(m) {
  const list = $('chat-list');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;

  if (m.kind === 'sys') {
    const el = document.createElement('div');
    el.className = 'msg-sys';
    el.textContent = m.text;
    list.appendChild(el);
  } else {
    const el = document.createElement('div');
    const mine = m.from === S.me.id;
    el.className = 'msg' + (mine ? ' mine' : '');
    el.innerHTML = `${mine ? '' : `<span class="who" style="color:${m.color || '#98a1b2'}">${escapeHtml(m.name || '')}</span>`}
      <div class="bubble">${escapeHtml(m.text)}</div>`;
    list.appendChild(el);
  }
  if (atBottom) list.scrollTop = list.scrollHeight;
}

function renderMessages() {
  const list = $('chat-list');
  list.innerHTML = '';
  for (const m of S.messages) appendMessage(m);
  list.scrollTop = list.scrollHeight;
}

/* ================= المشغّل ================= */

const P = {
  mode: 'none',
  ready: false,
  dur: 0,
  yt: null,
  hls: null,
};

let ytApiPromise = null;
function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') prev();
      resolve(window.YT);
    };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(s);
  });
  return ytApiPromise;
}

let hlsPromise = null;
function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsPromise) return hlsPromise;
  hlsPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/hls.min.js';
    s.onload = () => (window.Hls ? resolve(window.Hls) : reject(new Error('hls')));
    s.onerror = () => {
      // لو الملف المحلي مش موجود، جرّب CDN
      const c = document.createElement('script');
      c.src = 'https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js';
      c.onload = () => resolve(window.Hls);
      c.onerror = () => reject(new Error('hls'));
      document.head.appendChild(c);
    };
    document.head.appendChild(s);
  });
  return hlsPromise;
}

function ytDestroy() {
  if (P.yt) {
    try {
      P.yt.destroy();
    } catch {}
    P.yt = null;
  }
  ytHost.innerHTML = '';
  ytHost.classList.add('hidden');
}

async function loadSource(src) {
  S.source = src || null;
  renderSourceUI();
  if (P.hls) {
    try {
      P.hls.destroy();
    } catch {}
    P.hls = null;
  }
  P.ready = false;
  $('btn-quality').classList.add('hidden');
  $('quality-menu').classList.add('hidden');
  hideTapOverlay();

  if (!src) {
    P.mode = 'none';
    ytDestroy();
    video.removeAttribute('src');
    video.load();
    video.style.display = '';
    return;
  }

  if (src.kind === 'youtube') {
    await loadYouTube(src);
    return;
  }

  if (src.kind === 'local') {
    if (S.localUrl) loadLocalIntoPlayer(S.localFile && S.localFile.name);
    else {
      P.mode = 'none';
      ytDestroy();
      video.removeAttribute('src');
      video.load();
    }
    return;
  }

  // لينك مباشر أو HLS
  ytDestroy();
  video.style.display = '';
  P.mode = 'video';
  const url = src.url;
  const isHls = src.kind === 'hls' || /\.m3u8(\?|$)/i.test(url);
  if (isHls) {
    let attached = false;
    try {
      const Hls = await loadHls();
      if (Hls && Hls.isSupported()) {
        const hls = new Hls({ maxBufferLength: 30 });
        hls.loadSource(url);
        hls.attachMedia(video);
        P.hls = hls;
        attached = true;
        hls.on(Hls.Events.MANIFEST_PARSED, () => renderQuality());
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (data && data.fatal) showPlaybackError('اللينك ده مش بيتشغّل. جرّب لينك تاني أو ملف من جهازك');
        });
      }
    } catch {}
    if (!attached) {
      video.src = url;
      video.load();
    }
  } else {
    video.src = url;
    video.load();
  }
}

async function loadYouTube(src) {
  video.style.display = 'none';
  video.removeAttribute('src');
  video.load();
  P.mode = 'youtube';
  const YT = await loadYouTubeApi();
  const id = (src.url.match(/(?:v=|youtu\.be\/|embed\/|shorts\/|live\/)([\w-]{11})/) || [])[1];
  ytDestroy();
  ytHost.classList.remove('hidden');
  P.yt = new YT.Player('yt-host', {
    videoId: id,
    playerVars: { rel: 0, modestbranding: 1, playsinline: 1, controls: 0, disablekb: 1 },
    events: {
      onReady: () => {
        P.ready = true;
        P.dur = P.yt.getDuration() || 0;
        follow({ ...S.playback });
      },
      onStateChange: (ev) => {
        if (S.applying) return;
        const st = ev.data;
        if (st === 1) hostSend('play');
        else if (st === 2) hostSend('pause');
        else if (st === 0) hostSend('ended');
      },
    },
  });
}

function loadLocalIntoPlayer(name) {
  ytDestroy();
  video.style.display = '';
  P.mode = 'video';
  video.src = S.localUrl;
  video.load();
  if (name) toast('شغّلنا الملف اللي عندك');
}

function showPlaybackError(text) {
  const badge = $('stage-badge');
  badge.textContent = text;
  badge.classList.remove('hidden');
}

/* المشغّل: أوامر موحّدة */

function pTime() {
  if (P.mode === 'youtube' && P.yt && P.yt.getCurrentTime) return P.yt.getCurrentTime() || 0;
  return video.currentTime || 0;
}
function pDuration() {
  if (P.mode === 'youtube' && P.yt && P.yt.getDuration) return P.yt.getDuration() || 0;
  return video.duration || 0;
}
function pPlaying() {
  if (P.mode === 'youtube' && P.yt && P.yt.getPlayerState) return P.yt.getPlayerState() === 1;
  return !video.paused && !video.ended && video.readyState > 2;
}
function pPlay() {
  if (P.mode === 'youtube' && P.yt) return P.yt.playVideo();
  return video.play();
}
function pPause() {
  if (P.mode === 'youtube' && P.yt) return P.yt.pauseVideo();
  return video.pause();
}
function pSeek(t) {
  if (!Number.isFinite(t)) return;
  if (P.mode === 'youtube' && P.yt && P.yt.seekTo) return P.yt.seekTo(t, true);
  try {
    video.currentTime = t;
  } catch {}
}

let applyTok = 0;
function guard(fn) {
  const tok = ++applyTok;
  S.applying = true;
  let p;
  try {
    p = fn();
  } catch {}
  const done = () => {
    if (tok === applyTok) S.applying = false;
  };
  if (p && typeof p.then === 'function') p.then(done, done);
  else setTimeout(done, 120);
}

function showTapOverlay() {
  $('tap-overlay').classList.remove('hidden');
}
function hideTapOverlay() {
  $('tap-overlay').classList.add('hidden');
}

/* ================= الترجمة ================= */

function srtToVtt(text) {
  const clean = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/^WEBVTT/.test(clean.trim())) return clean;
  return 'WEBVTT\n\n' + clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
}

function applySubs(subs) {
  S.subs = subs || null;
  for (const t of [...video.querySelectorAll('track')]) {
    if (t.src) URL.revokeObjectURL(t.src);
    t.remove();
  }
  $('btn-cc').classList.toggle('hidden', !subs && !S.isHost);
  $('btn-cc').classList.toggle('on', !!subs && S.subsOn);
  if (!subs) return;
  const url = URL.createObjectURL(new Blob([subs.vtt], { type: 'text/vtt;charset=utf-8' }));
  const track = document.createElement('track');
  track.kind = 'subtitles';
  track.label = subs.name || 'ترجمة';
  track.srclang = 'ar';
  track.src = url;
  track.default = true;
  video.appendChild(track);
  const show = () => {
    try {
      track.track.mode = S.subsOn ? 'showing' : 'disabled';
    } catch {}
  };
  track.addEventListener('load', show);
  setTimeout(show, 300);
}

function toggleCC() {
  if (!S.subs) {
    if (S.isHost) return $('input-subs').click();
    return toast('المضيف لسه محطش ترجمة', 2000);
  }
  S.subsOn = !S.subsOn;
  const t = video.textTracks && video.textTracks[0];
  if (t) t.mode = S.subsOn ? 'showing' : 'disabled';
  $('btn-cc').classList.toggle('on', S.subsOn);
  if (P.mode === 'youtube') toast('الترجمة بتشتغل على الفيديو المباشر مش على يوتيوب', 2600);
}

$('btn-cc').addEventListener('click', toggleCC);

$('input-subs').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const vtt = srtToVtt(text);
    if (!/^WEBVTT/.test(vtt.trim())) return toast('الملف ده مش ترجمة مفهومة', 2600);
    send({ t: 'subs', vtt, name: file.name.replace(/\.(srt|vtt)$/i, '') });
    toast('الترجمة وصلت للغرفة', 2000);
    closeSheet();
  } catch {
    toast('مقدرتش أقرأ الملف', 2200);
  }
  e.target.value = '';
});

/* ================= استنى الكل ================= */

let bufferSent = null;
function sendBuffer(on) {
  if (S.isHost) return;
  if (bufferSent === on) return;
  bufferSent = on;
  send({ t: 'buffer', on });
}

video.addEventListener('waiting', () => sendBuffer(true));
video.addEventListener('playing', () => sendBuffer(false));
video.addEventListener('canplay', () => sendBuffer(false));

function onBufferIds(ids) {
  const others = ids.filter((id) => id !== S.me.id);
  S.buffering = others;
  if (!S.isHost) return;
  const names = others.map((id) => (S.members.find((m) => m.id === id) || {}).name || 'حد').join('، ');
  if (S.waitAll && others.length) {
    if (!S.waitingFor) {
      S.waitingFor = true;
      if (pPlaying()) pPause();
      const b = $('stage-badge');
      b.textContent = `بنستنى ${names}`;
      b.classList.remove('hidden');
    }
    clearTimeout(S.waitTimer);
    S.waitTimer = setTimeout(resumeFromWait, 20000);
  } else if (S.waitingFor && !others.length) {
    resumeFromWait();
  }
}

function resumeFromWait() {
  clearTimeout(S.waitTimer);
  if (!S.waitingFor) return;
  S.waitingFor = false;
  $('stage-badge').classList.add('hidden');
  if (S.playback.playing === false && S.source) {
    const r = pPlay();
    if (r && typeof r.catch === 'function') r.catch(() => showTapOverlay());
  }
}

function renderWaitChip() {
  const b = $('btn-wait');
  b.classList.toggle('hidden', !S.isHost);
  b.classList.toggle('on', S.waitAll);
  b.textContent = S.waitAll ? 'بيستنى الكل' : 'مش بيستنى';
}

$('btn-wait').addEventListener('click', () => {
  S.waitAll = !S.waitAll;
  renderWaitChip();
  if (!S.waitAll) resumeFromWait();
  toast(S.waitAll ? 'الفيلم هيستنى أي حد النت عنده ضعيف' : 'الفيلم مش هيستنى حد', 2200);
});

/* ================= الجودة (HLS) ================= */

function renderQuality() {
  const btn = $('btn-quality');
  const menu = $('quality-menu');
  const hls = P.hls;
  if (!hls || !hls.levels || hls.levels.length < 2) {
    btn.classList.add('hidden');
    menu.classList.add('hidden');
    return;
  }
  btn.classList.remove('hidden');
  menu.innerHTML = '';
  const add = (label, val) => {
    const b = document.createElement('button');
    b.textContent = label;
    const selected = val === -1 ? hls.autoLevelEnabled : !hls.autoLevelEnabled && hls.currentLevel === val;
    if (selected) b.classList.add('sel');
    b.addEventListener('click', () => {
      hls.currentLevel = val;
      menu.classList.add('hidden');
      toast('الجودة: ' + label, 1800);
      setTimeout(renderQuality, 200);
    });
    menu.appendChild(b);
  };
  add('تلقائي', -1);
  hls.levels.forEach((l, i) => {
    const label = l.height ? l.height + 'p' : Math.round((l.bitrate || 0) / 1000) + 'k';
    add(label, i);
  });
}

$('btn-quality').addEventListener('click', (e) => {
  e.stopPropagation();
  $('quality-menu').classList.toggle('hidden');
});

/* ================= التزامن ================= */

function hostSend(action) {
  if (!S.isHost || !S.source) return;
  send({ t: 'playback', action, playing: pPlaying(), position: pTime() });
}

function targetTime() {
  const now = serverNow();
  const elapsed = Math.max(0, (now - S.playback.at) / 1000);
  return S.playback.position + (S.playback.playing ? elapsed : 0);
}

function follow(pb) {
  if (!pb || !P.ready) {
    if (pb) S.playback = { playing: !!pb.playing, position: pb.position || 0, at: pb.at || serverNow() };
    return;
  }
  S.playback = { playing: !!pb.playing, position: pb.position || 0, at: pb.at || serverNow() };
  if (S.isHost) return; // المضيف هو المصدر

  const target = targetTime();
  const drift = Math.abs(pTime() - target);

  if (drift > 0.6) {
    guard(() => pSeek(target));
  }
  if (pb.playing && !pPlaying()) {
    guard(() => {
      const r = pPlay();
      if (r && typeof r.catch === 'function') {
        r.catch(() => showTapOverlay());
      }
    });
    hideTapOverlay();
  }
  if (!pb.playing && pPlaying()) {
    guard(() => pPause());
  }
}

/* أزرار التحكم */
function togglePlay() {
  if (!S.isHost || !P.ready) return;
  if (pPlaying()) {
    pPause();
    hostSend('pause');
  } else {
    const r = pPlay();
    if (r && typeof r.catch === 'function') r.catch(() => showTapOverlay());
    hostSend('play');
  }
  updatePlayIcon();
}

$('btn-play').addEventListener('click', togglePlay);
$('tap-overlay').addEventListener('click', () => {
  hideTapOverlay();
  const r = pPlay();
  if (r && typeof r.catch === 'function') r.catch(() => showTapOverlay());
  if (S.isHost) hostSend('play');
});

video.addEventListener('play', () => {
  if (!S.applying && P.mode === 'video') hostSend('play');
  updatePlayIcon();
});
video.addEventListener('pause', () => {
  if (!S.applying && P.mode === 'video') hostSend('pause');
  updatePlayIcon();
});
video.addEventListener('loadedmetadata', () => {
  P.ready = true;
  P.dur = video.duration || 0;
  if (!S.isHost) follow(S.playback);
});
video.addEventListener('error', () => {
  if (!S.source) return;
  showPlaybackError('اللينك ده مش بيتشغّل. جرّب لينك تاني أو ملف من جهازك');
});
video.addEventListener('waiting', () => {
  const b = $('stage-badge');
  b.textContent = 'بحمّل…';
  b.classList.remove('hidden');
});
video.addEventListener('playing', () => $('stage-badge').classList.add('hidden'));

$('seek').addEventListener('input', (e) => {
  const dur = pDuration() || 0;
  const t = (Number(e.target.value) / 1000) * dur;
  $('time-now').textContent = fmt(t);
  e.target.style.setProperty('--p', (Number(e.target.value) / 10) + '%');
});
$('seek').addEventListener('change', (e) => {
  if (!S.isHost) return;
  const dur = pDuration() || 0;
  const t = (Number(e.target.value) / 1000) * dur;
  pSeek(t);
  hostSend('seek');
});

$('btn-mute').addEventListener('click', () => {
  video.muted = !video.muted;
  $('btn-mute').style.opacity = video.muted ? 0.45 : 1;
  toast(video.muted ? 'صوت الفيلم اتقفل' : 'صوت الفيلم رجع', 1400);
});

$('btn-full').addEventListener('click', async () => {
  const wrap = $('player-wrap');
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await wrap.requestFullscreen();
    if (screen.orientation && screen.orientation.lock) {
      screen.orientation.lock('landscape').catch(() => {});
    }
  } catch {
    toast('ملء الشاشة مش مدعوم على المتصفح ده', 2000);
  }
});

function updatePlayIcon() {
  const playing = pPlaying();
  $('icon-play').classList.toggle('hidden', playing);
  $('icon-pause').classList.toggle('hidden', !playing);
}

/* حلقة الواجهة */
setInterval(() => {
  if (!S.source) return;
  const dur = pDuration();
  const t = pTime();
  if (dur && Number.isFinite(dur)) {
    const pct = Math.min(100, (t / dur) * 100);
    if (document.activeElement !== $('seek')) {
      $('seek').value = String(Math.round(pct * 10));
      $('seek').style.setProperty('--p', pct + '%');
    }
    $('time-total').textContent = fmt(dur);
  }
  if (document.activeElement !== $('seek')) $('time-now').textContent = fmt(t);
  updatePlayIcon();

  // تصحيح الانحراف للمتابعين
  if (!S.isHost && S.playback.playing && P.ready) {
    const target = targetTime();
    if (Math.abs(t - target) > 0.9) guard(() => pSeek(target));
  }
}, 500);

// المضيف بيبعت نبضة تزامن كل 4 ثواني
setInterval(() => {
  if (S.isHost && P.ready && pPlaying()) hostSend('sync');
}, 4000);

/* ================= واجهة المصدر ================= */

function renderSourceUI() {
  const has = !!S.source;
  $('stage-empty').classList.toggle('hidden', has && !(S.source.kind === 'local' && !S.localUrl && !S.isHost));
  $('film-title').textContent = has ? S.source.title || (S.source.kind === 'local' ? 'ملف من الجهاز' : 'فيلم') : '';
  $('stage-badge').classList.add('hidden');
  if (!has) {
    $('stage-empty-text').textContent = S.isHost ? 'لسه مفيش فيلم في الغرفة' : 'استنى المضيف يحط الفيلم';
  }
  renderHostUI();
}

/* ================= الشيت ================= */

function openSheet() {
  if (!S.isHost) return toast('المضيف بس هو اللي بيحط الفيلم', 2200);
  $('sheet-source').classList.remove('hidden');
  $('sheet-msg').classList.add('hidden');
  setTimeout(() => $('input-url').focus(), 120);
}
function closeSheet() {
  $('sheet-source').classList.add('hidden');
}

$('btn-add-film').addEventListener('click', openSheet);
$('btn-change-film').addEventListener('click', openSheet);
$('sheet-source').addEventListener('click', (e) => {
  if (e.target.dataset.close) closeSheet();
});

$('btn-paste').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) $('input-url').value = text.trim();
    else toast('الحافظة فاضية', 1600);
  } catch {
    toast('مقدرتش أقرأ الحافظة، الصق بإيدك', 2200);
  }
});

$('btn-load').addEventListener('click', async () => {
  const raw = $('input-url').value.trim();
  if (!raw) return toast('حط لينك الأول', 1800);
  const msg = $('sheet-msg');
  msg.classList.remove('hidden', 'ok');
  msg.textContent = 'بجيب الفيلم…';
  $('loader').classList.remove('hidden');
  try {
    const res = await fetch('/api/resolve?url=' + encodeURIComponent(raw));
    const data = await res.json();
    if (data.kind === 'error') {
      msg.textContent = data.message || 'مقدرتش أشغّل اللينك ده';
      $('loader').classList.add('hidden');
      return;
    }
    send({ t: 'source', source: data });
    closeSheet();
    toast('الفيلم وصل للغرفة', 2000);
  } catch {
    msg.textContent = 'الشبكة مش راضية تجيب اللينك. جرّب تاني';
  } finally {
    $('loader').classList.add('hidden');
    $('input-url').value = '';
  }
});

$('input-file').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  if (S.localUrl) URL.revokeObjectURL(S.localUrl);
  S.localFile = file;
  S.localUrl = URL.createObjectURL(file);
  if (S.isHost) {
    send({ t: 'source', source: { kind: 'local', url: 'local', title: file.name } });
    toast('بقى الملف عندك في المشغّل', 2000);
  } else {
    loadLocalIntoPlayer(file.name);
    follow(S.playback);
  }
  closeSheet();
});

$('btn-same-file').addEventListener('click', () => $('input-file').click());

/* ================= الشات ================= */

function openChat() {
  S.chatOpen = true;
  S.unread = 0;
  $('chat-badge').classList.add('hidden');
  $('chat').classList.add('open');
  $('chat-scrim').classList.remove('hidden');
  $('screen-room').classList.add('chat-open');
  const list = $('chat-list');
  list.scrollTop = list.scrollHeight;
}

function closeChat() {
  S.chatOpen = false;
  $('chat').classList.remove('open');
  $('chat-scrim').classList.add('hidden');
  $('screen-room').classList.remove('chat-open');
}

$('btn-chat-fab').addEventListener('click', openChat);
$('btn-chat-close').addEventListener('click', closeChat);
$('chat-scrim').addEventListener('click', closeChat);

$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  send({ t: 'chat', text });
  input.value = '';
});

// الكيبورد مبيغطيش مربع الكتابة
if (window.visualViewport) {
  const vv = window.visualViewport;
  const sync = () => {
    document.documentElement.style.setProperty('--app-h', vv.height + 'px');
    if (S.chatOpen) {
      const list = $('chat-list');
      list.scrollTop = list.scrollHeight;
    }
  };
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  sync();
}

/* ================= الدعوة ================= */

function inviteLink() {
  return `${location.origin}/?r=${S.code}`;
}

async function share() {
  const url = inviteLink();
  const data = { title: 'سينما معاً', text: 'اتفرج معايا على فيلم في نفس اللحظة 🎬', url };
  if (navigator.share) {
    try {
      await navigator.share(data);
      return;
    } catch {}
  }
  const ok = await copyText(url);
  toast(ok ? 'لينك الدعوة اتنسخ، ابعته لأصحابك' : url, ok ? 2600 : 5000);
}

$('btn-share').addEventListener('click', share);
$('room-code').addEventListener('click', async () => {
  const ok = await copyText(S.code);
  toast(ok ? 'كود الغرفة اتنسخ: ' + S.code : 'كود الغرفة: ' + S.code, 2200);
});

/* ================= الخروج ================= */

function leave() {
  S.leaving = true;
  send({ t: 'leave' });
  endCall(true);
  if (S.ws) S.ws.close();
  S.code = '';
  showHome();
  closeChat();
  history.replaceState(null, '', location.pathname);
}

$('btn-back').addEventListener('click', leave);

/* ================= المكالمة (WebRTC mesh) ================= */

const Call = {
  active: false,
  video: false,
  stream: null,
  peers: new Map(), // peerId -> { pc, stream, name }
  current: null,
};

const callRemote = $('call-remote');
const callLocal = $('call-local');

function newPc(peerId, name) {
  const pc = new RTCPeerConnection({ iceServers: S.ice });
  const rec = { pc, stream: new MediaStream(), name };
  Call.peers.set(peerId, rec);
  for (const track of Call.stream.getTracks()) pc.addTrack(track, Call.stream);
  pc.onicecandidate = (e) => {
    if (e.candidate) send({ t: 'rtc', to: peerId, kind: 'ice', payload: e.candidate });
  };
  pc.ontrack = (e) => {
    rec.stream.addTrack(e.track);
    attachRemote(peerId);
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) dropPeer(peerId);
  };
  return rec;
}

function attachRemote(peerId) {
  const rec = Call.peers.get(peerId);
  if (!rec) return;
  Call.current = peerId;
  callRemote.srcObject = rec.stream;
  $('callwin-name').textContent = rec.name || 'صاحبك';
  callRemote.play().catch(() => {});
}

function dropPeer(peerId) {
  const rec = Call.peers.get(peerId);
  if (!rec) return;
  try {
    rec.pc.close();
  } catch {}
  Call.peers.delete(peerId);
  if (Call.current === peerId) {
    const next = [...Call.peers.keys()][0];
    if (next) attachRemote(next);
    else {
      Call.current = null;
      callRemote.srcObject = null;
      $('callwin-name').textContent = 'مستني حد…';
    }
  }
}

async function startCall(withVideo) {
  if (Call.active) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return toast('المتصفح ده مش بيدعم المكالمات', 2600);
  }
  try {
    Call.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: withVideo ? { facingMode: 'user', width: { ideal: 640 } } : false,
    });
  } catch {
    return toast('محتاجين إذن المايك' + (withVideo ? ' والكاميرا' : ''), 3000);
  }
  Call.active = true;
  Call.video = !!withVideo;
  callLocal.srcObject = Call.stream;
  callLocal.play().catch(() => {});
  $('callwin').classList.remove('hidden');
  send({ t: 'call', on: true });
  updateCallUI();
  toast(withVideo ? 'المكالمة بدأت بالكاميرا' : 'المكالمة الصوتية بدأت', 2000);
}

async function endCall(silent) {
  if (!Call.active) {
    if (others.length) toast(`${names} في مكالمة — دوس على أيقونة المكالمة عشان تدخل`, 3000);
    return;
  }
  Call.active = false;
  if (Call.stream) for (const t of Call.stream.getTracks()) t.stop();
  Call.stream = null;
  for (const id of [...Call.peers.keys()]) dropPeer(id);
  callLocal.srcObject = null;
  callRemote.srcObject = null;
  $('callwin').classList.add('hidden');
  if (!silent) send({ t: 'call', on: false });
  updateCallUI();
}

async function makeOffer(peerId, name) {
  const rec = newPc(peerId, name);
  const offer = await rec.pc.createOffer();
  await rec.pc.setLocalDescription(offer);
  send({ t: 'rtc', to: peerId, kind: 'offer', payload: offer });
}

async function onRtc(msg) {
  if (!Call.active) {
    if (others.length) toast(`${names} في مكالمة — دوس على أيقونة المكالمة عشان تدخل`, 3000);
    return;
  }
  const peerId = msg.from;
  const name = msg.fromName || 'صاحبك';
  try {
    if (msg.kind === 'offer') {
      const rec = Call.peers.get(peerId) || newPc(peerId, name);
      await rec.pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
      const answer = await rec.pc.createAnswer();
      await rec.pc.setLocalDescription(answer);
      send({ t: 'rtc', to: peerId, kind: 'answer', payload: answer });
    } else if (msg.kind === 'answer') {
      const rec = Call.peers.get(peerId);
      if (rec) await rec.pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
    } else if (msg.kind === 'ice') {
      const rec = Call.peers.get(peerId);
      if (rec) {
        try {
          await rec.pc.addIceCandidate(msg.payload);
        } catch {}
      }
    }
  } catch (err) {
    /* تجاهل */
  }
}

function onCallers(ids) {
  const others = ids.filter((id) => id !== S.me.id);
  const names = others.map((id) => (S.members.find((m) => m.id === id) || {}).name || 'حد').join('، ');
  $('call-state').textContent = others.length ? `في مكالمة: ${names}` : '';
  if (!Call.active) {
    if (others.length) toast(`${names} في مكالمة — دوس على أيقونة المكالمة عشان تدخل`, 3000);
    return;
  }
  // اللي معاه أصغر id هو اللي بيبدأ العرض (منع التصادم)
  for (const id of others) {
    if (S.me.id < id && !Call.peers.has(id)) {
      const name = (S.members.find((m) => m.id === id) || {}).name;
      makeOffer(id, name);
    }
  }
}

function updateCallUI() {
  $('btn-call-audio').classList.toggle('on', Call.active && !Call.video);
  $('btn-call-video').classList.toggle('on', Call.active && Call.video);
  $('btn-call-end').classList.toggle('hidden', !Call.active);
}

$('btn-call-audio').addEventListener('click', () => (Call.active ? toggleMic() : startCall(false)));
$('btn-call-video').addEventListener('click', () => (Call.active ? toggleCam() : startCall(true)));
$('btn-call-end').addEventListener('click', () => endCall(false));

function toggleMic() {
  if (!Call.stream) return;
  const track = Call.stream.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $('btn-mic').classList.toggle('off', !track.enabled);
  toast(track.enabled ? 'المايك فتح' : 'المايك اتقفل', 1400);
}

function toggleCam() {
  if (!Call.stream) return;
  const track = Call.stream.getVideoTracks()[0];
  if (!track) return toast('مفيش كاميرا في المكالمة دي', 1800);
  track.enabled = !track.enabled;
  $('btn-cam').classList.toggle('off', !track.enabled);
}

$('btn-mic').addEventListener('click', toggleMic);
$('btn-cam').addEventListener('click', toggleCam);

$('vol-call').addEventListener('input', (e) => {
  callRemote.volume = Number(e.target.value) / 100;
});

/* نافذة المكالمة: سحب حر */
(function makeDraggable() {
  const win = $('callwin');
  const handle = $('callwin-drag');
  let startX = 0,
    startY = 0,
    baseX = 0,
    baseY = 0,
    dragging = false;

  handle.addEventListener('pointerdown', (e) => {
    dragging = true;
    handle.setPointerCapture(e.pointerId);
    const rect = win.getBoundingClientRect();
    baseX = rect.left;
    baseY = rect.top;
    startX = e.clientX;
    startY = e.clientY;
    win.style.insetInlineStart = 'auto';
    win.style.transform = 'none';
    win.style.left = rect.left + 'px';
    win.style.top = rect.top + 'px';
  });

  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const w = win.offsetWidth;
    const h = win.offsetHeight;
    let x = baseX + (e.clientX - startX);
    let y = baseY + (e.clientY - startY);
    x = Math.max(6, Math.min(window.innerWidth - w - 6, x));
    y = Math.max(6, Math.min(window.innerHeight - h - 6, y));
    win.style.left = x + 'px';
    win.style.top = y + 'px';
  });

  const stop = () => {
    dragging = false;
  };
  handle.addEventListener('pointerup', stop);
  handle.addEventListener('pointercancel', stop);
})();

/* ================= الإقلاع ================= */

async function boot() {
  const saved = localStorage.getItem('cinema_name') || '';
  $('input-name').value = saved;

  try {
    const r = await fetch('/api/ice');
    const data = await r.json();
    if (data && Array.isArray(data.iceServers) && data.iceServers.length) S.ice = data.iceServers;
  } catch {}

  const params = new URLSearchParams(location.search);
  const roomParam = (params.get('r') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (roomParam) {
    $('input-code').value = roomParam;
    if (saved) {
      S.me.name = saved;
      S.code = roomParam;
      connect(false);
      return;
    }
  }
}

$('btn-create').addEventListener('click', async () => {
  const name = $('input-name').value.trim() || 'ضيف';
  S.me.name = name;
  localStorage.setItem('cinema_name', name);
  try {
    const r = await fetch('/api/new-room');
    const data = await r.json();
    S.code = data.code;
    connect(true);
  } catch {
    toast('مقدرتش أعمل غرفة، اتأكد من النت', 3000);
  }
});

$('btn-join').addEventListener('click', () => {
  const name = $('input-name').value.trim() || 'ضيف';
  const code = $('input-code').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length < 4) return toast('اكتب كود الغرفة صح', 2000);
  S.me.name = name;
  localStorage.setItem('cinema_name', name);
  S.code = code;
  connect(false);
});

$('input-code').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('btn-join').click();
});

// مفاتيح سريعة للمضيف
window.addEventListener('keydown', (e) => {
  if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  if (!S.isHost) return;
  if (e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  } else if (e.code === 'ArrowRight') {
    pSeek(pTime() + 10);
    hostSend('seek');
  } else if (e.code === 'ArrowLeft') {
    pSeek(Math.max(0, pTime() - 10));
    hostSend('seek');
  }
});

window.__dbg = { S, Call, P, targetTime, send };
document.body.dataset.appReady = '1';
boot();
