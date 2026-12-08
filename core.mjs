// core.mjs — منطق الغرف والتزامن، مستقل عن أي runtime أو transport.
// أي طبقة نقل (Node ws أو Deno WebSocket) بتبعت نص JSON هنا وخلاص.

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // بدون حروف/أرقام بتتلخبط
const COLORS = ['#f2c14e', '#7ee0c0', '#8fa6ff', '#ff9f6e', '#c79bff', '#6fd0ff', '#ffd166', '#9ee493'];

export function newCode(len = 5) {
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return out;
}

function colorFor(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 22);
  return s;
}

function cleanText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, 600);
}

// أوريجين التطبيق نفسه (بيتسجّل من الـhost header): مش وجهة داخلية، ده التطبيق
export const selfHosts = new Set();

function safeUrl(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim().slice(0, 2048);
  if (!/^https?:\/\//i.test(s)) return '';
  // ممنوع أي لينك على شبكة داخلية أو جهاز خاص: اللينك بيتحمّل في متصفح كل
  // اللي في الغرفة، فمينفعش حد يوجّه متصفحاتهم على راوتر البيت أو خدمة داخلية.
  let u;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.username || u.password) return '';
  if (selfHosts.has(u.host.toLowerCase())) return s;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.startsWith('metadata.')
  ) {
    return '';
  }
  if (isPrivateHost(host)) return '';
  return s;
}

// فحص سريع من غير DNS: بيغطي العناوين المكتوبة بالأرقام (10.x، 192.168.x، 127.x، [::1] …)
function isPrivateHost(host) {
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  const v6 = host.toLowerCase();
  if (v6 === '::1' || v6 === '::') return true;
  if (v6.startsWith('fe80') || v6.startsWith('fc') || v6.startsWith('fd')) return true;
  return false;
}

export class Hub {
  constructor(opts = {}) {
    this.now = opts.now || (() => Date.now());
    this.roomIdleMs = opts.roomIdleMs || 6 * 60 * 60 * 1000;
    this.maxMembers = opts.maxMembers || 40;
    this.maxMessages = 150;
    this.rooms = new Map();
    this.onMemberJoin = null; // hook: بيتبعت للعضو الجديد بعد ما يدخل الغرفة
    this._seq = 0;
  }

  attach(send) {
    this._seq += 1;
    return {
      id: 'u' + this._seq.toString(36) + Math.random().toString(36).slice(2, 5),
      send,
      name: 'ضيف',
      room: null,
      alive: true,
    };
  }

  handle(conn, raw) {
    if (typeof raw !== 'string') return;
    const limit = raw.length > 2000 && raw.startsWith('{"t":"subs"') ? 500000 : 8000;
    if (raw.length > limit) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.t !== 'string') return;
    try {
      switch (msg.t) {
        case 'join':
          return this.onJoin(conn, msg);
        case 'source':
          return this.onSource(conn, msg);
        case 'playback':
          return this.onPlayback(conn, msg);
        case 'chat':
          return this.onChat(conn, msg);
        case 'name':
          return this.onName(conn, msg);
        case 'leave':
          return this.detach(conn, true);
        case 'rtc':
          return this.onRtc(conn, msg);
        case 'call':
          return this.onCall(conn, msg);
        case 'subs':
          return this.onSubs(conn, msg);
        case 'buffer':
          return this.onBuffer(conn, msg);
        case 'ping':
          return conn.send({ t: 'pong', at: this.now(), echo: msg.at });
        default:
          return;
      }
    } catch (err) {
      try {
        conn.send({ t: 'error', code: 'server', message: 'حصل خطأ عندنا، جرّب تاني' });
      } catch {}
    }
  }

  // ---------- helpers ----------

  pos(room) {
    const p = room.playback;
    if (!p.playing) return p.position;
    return p.position + (this.now() - p.at) / 1000;
  }

  broadcast(room, payload, exceptId) {
    const data = JSON.stringify(payload);
    for (const id of room.members.keys()) {
      const c = room.members.get(id);
      if (exceptId && id === exceptId) continue;
      const conn = c && c.conn;
      if (conn && conn.alive) {
        try {
          conn.send(data);
        } catch {}
      }
    }
  }

  sys(room, text) {
    const m = { id: 's' + this.now().toString(36) + Math.random().toString(36).slice(2, 5), kind: 'sys', text: String(text).slice(0, 200), at: this.now() };
    room.messages.push(m);
    if (room.messages.length > this.maxMessages) room.messages.splice(0, room.messages.length - this.maxMessages);
    this.broadcast(room, { t: 'sys', message: m });
  }

  presence(room) {
    this.broadcast(room, {
      t: 'presence',
      members: [...room.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color, isHost: m.id === room.hostId })),
      hostId: room.hostId,
    });
  }

  snapshot(room, conn) {
    return {
      t: 'state',
      serverNow: this.now(),
      you: { id: conn.id, name: conn.name },
      code: room.code,
      hostId: room.hostId,
      isHost: room.hostId === conn.id,
      source: room.source,
      playback: { playing: room.playback.playing, position: this.pos(room), at: this.now() },
      members: [...room.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color, isHost: m.id === room.hostId })),
      messages: room.messages.slice(-80),
      callers: [...(room.callers || [])],
      buffering: [...(room.buffering || [])],
      subs: room.subs || null,
    };
  }

  // ---------- handlers ----------

  onJoin(conn, msg) {
    const code = String(msg.code || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 8);
    if (code.length < 4) {
      return conn.send({ t: 'error', code: 'bad-code', message: 'كود الغرفة مش مظبوط' });
    }
    let room = this.rooms.get(code);
    if (!room) {
      if (!msg.create) {
        return conn.send({ t: 'error', code: 'no-room', message: 'الغرفة دي مش موجودة. اتأكد من اللينك أو اعمل غرفة جديدة' });
      }
      room = {
        code,
        createdAt: this.now(),
        lastActive: this.now(),
        hostId: null,
        members: new Map(),
        messages: [],
        source: null,
        callers: new Set(),
        buffering: new Set(),
        subs: null,
        playback: { playing: false, position: 0, at: this.now() },
      };
      this.rooms.set(code, room);
    }
    if (room.members.size >= this.maxMembers && !room.members.has(conn.id)) {
      return conn.send({ t: 'error', code: 'full', message: 'الغرفة فيها ناس كتير، جرّب بعد شوية' });
    }
    if (conn.room && conn.room !== room) this.detach(conn, false);

    const wanted = cleanName(msg.name);
    if (wanted) conn.name = wanted;

    conn.room = room;
    room.members.set(conn.id, { id: conn.id, name: conn.name, color: colorFor(conn.id), joinedAt: this.now(), conn });
    if (!room.hostId || !room.members.has(room.hostId)) room.hostId = conn.id;
    room.lastActive = this.now();

    conn.send(JSON.stringify(this.snapshot(room, conn)));
    if (typeof this.onMemberJoin === 'function') {
      try {
        this.onMemberJoin(conn, room);
      } catch {}
    }
    this.sys(room, `${conn.name} دخل الغرفة`);
    this.presence(room);
  }

  onSource(conn, msg) {
    const room = conn.room;
    if (!room || room.hostId !== conn.id) return;
    const s = msg.source;
    if (!s || typeof s !== 'object') return;
    const kind = ['direct', 'hls', 'youtube', 'embed', 'local'].includes(s.kind) ? s.kind : 'direct';
    const url = kind === 'local' ? 'local' : safeUrl(s.url);
    if (!url) return;
    room.source = {
      kind,
      url,
      title: typeof s.title === 'string' ? s.title.slice(0, 140) : '',
      poster: safeUrl(s.poster),
      note: typeof s.note === 'string' ? s.note.slice(0, 200) : '',
    };
    room.playback = { playing: false, position: 0, at: this.now() };
    room.subs = null;
    room.buffering.clear();
    room.lastActive = this.now();
    this.broadcast(room, { t: 'source', source: room.source, by: conn.name, playback: { playing: false, position: 0, at: this.now() } });
  }

  onPlayback(conn, msg) {
    const room = conn.room;
    if (!room || room.hostId !== conn.id) return;
    let position = Number(msg.position);
    if (!Number.isFinite(position) || position < 0) position = 0;
    if (position > 24 * 3600) position = 0;
    const playing = !!msg.playing;
    room.playback = { playing, position, at: this.now() };
    room.lastActive = this.now();
    this.broadcast(room, {
      t: 'playback',
      action: typeof msg.action === 'string' ? msg.action.slice(0, 12) : 'sync',
      playing,
      position,
      at: room.playback.at,
      by: conn.name,
    });
  }

  onChat(conn, msg) {
    const room = conn.room;
    if (!room) return;
    const text = cleanText(msg.text);
    if (!text) return;
    const m = {
      id: 'm' + this.now().toString(36) + Math.random().toString(36).slice(2, 6),
      kind: 'chat',
      from: conn.id,
      name: conn.name,
      color: colorFor(conn.id),
      text,
      at: this.now(),
    };
    room.messages.push(m);
    if (room.messages.length > this.maxMessages) room.messages.splice(0, room.messages.length - this.maxMessages);
    room.lastActive = this.now();
    this.broadcast(room, { t: 'chat', message: m });
  }

  onName(conn, msg) {
    const name = cleanName(msg.name);
    if (!name) return;
    conn.name = name;
    const room = conn.room;
    if (!room) return;
    const m = room.members.get(conn.id);
    if (m) m.name = name;
    this.presence(room);
  }

  onRtc(conn, msg) {
    const room = conn.room;
    if (!room) return;
    const target = room.members.get(String(msg.to || ''));
    if (!target || !target.conn || !target.conn.alive) return;
    if (!['offer', 'answer', 'ice'].includes(msg.kind)) return;
    try {
      target.conn.send(
        JSON.stringify({ t: 'rtc', from: conn.id, fromName: conn.name, kind: msg.kind, payload: msg.payload })
      );
    } catch {}
  }

  onSubs(conn, msg) {
    const room = conn.room;
    if (!room || room.hostId !== conn.id) return;
    if (msg.clear) {
      room.subs = null;
      return this.broadcast(room, { t: 'subs', subs: null });
    }
    let vtt = typeof msg.vtt === 'string' ? msg.vtt : '';
    if (!vtt || vtt.length > 400000) return;
    if (!/^WEBVTT/.test(vtt.trim())) return;
    room.subs = { vtt, name: String(msg.name || 'ترجمة').slice(0, 60), at: this.now() };
    room.lastActive = this.now();
    this.broadcast(room, { t: 'subs', subs: room.subs });
  }

  onBuffer(conn, msg) {
    const room = conn.room;
    if (!room) return;
    if (!room.buffering) room.buffering = new Set();
    if (msg.on) room.buffering.add(conn.id);
    else room.buffering.delete(conn.id);
    this.broadcast(room, { t: 'buffer', ids: [...room.buffering] });
  }

  onCall(conn, msg) {
    const room = conn.room;
    if (!room) return;
    if (!room.callers) room.callers = new Set();
    if (msg.on) room.callers.add(conn.id);
    else room.callers.delete(conn.id);
    room.lastActive = this.now();
    this.broadcast(room, { t: 'callers', ids: [...room.callers] });
  }

  detach(conn, announce) {
    const room = conn.room;
    conn.room = null;
    if (!room) return;
    if (!room.members.has(conn.id)) return;
    room.members.delete(conn.id);
    if (room.callers) room.callers.delete(conn.id);
    if (room.buffering) {
      room.buffering.delete(conn.id);
      this.broadcast(room, { t: 'buffer', ids: [...room.buffering] });
    }
    room.lastActive = this.now();
    if (room.members.size === 0) {
      // نسيب الغرفة شوية في الذاكرة لحد ما حد يرجع
      return;
    }
    if (room.hostId === conn.id) {
      const next = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
      room.hostId = next.id;
      this.sys(room, `${next.name} بقى هو اللي بيتحكم في الفيلم`);
    }
    if (announce) this.sys(room, `${conn.name} خرج من الغرفة`);
    this.presence(room);
  }

  // تنظيف الغرف القديمة
  tick() {
    const cutoff = this.now() - this.roomIdleMs;
    for (const [code, room] of this.rooms) {
      const empty = room.members.size === 0;
      if (room.lastActive < cutoff && empty) this.rooms.delete(code);
      else if (room.lastActive < cutoff && !empty) room.lastActive = this.now();
    }
  }

  stats() {
    return { rooms: this.rooms.size, members: [...this.rooms.values()].reduce((n, r) => n + r.members.size, 0) };
  }
}
