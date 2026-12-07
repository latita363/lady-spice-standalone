// Lady Spice — standalone server (Node.js, zero dependencies)
// Serves index.html + a small JSON API with Server-Sent-Events-style polling.
// Run:  node server.js        (PORT env, default 3000)
// Data persists to data.json in this folder; uploads go to uploads/.
// This is a first, honest version: in-memory + JSON-file state, no accounts,
// no email/SMS, no phone number needed. Wi-Fi / any internet is enough.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA_FILE = path.join(ROOT, 'data.json');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB limit for photos, videos and songs

function uid(p = '') { return p + crypto.randomBytes(8).toString('hex'); }
function genCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return 'LS-' + s;
}
function ageOf(dob) {
  const d = new Date(dob), now = new Date();
  if (isNaN(d)) return -1;
  let a = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) a--;
  return a;
}

let db = {
  owner: null,            // {sessionId, name, createdAt}
  inviteCode: null,
  sessions: [],           // {id, name, dob, age, isOwner, status: pending|approved|declined, createdAt, lastSeen, online}
  chats: [{ id: 'main', name: 'Main Chat', createdAt: Date.now() }],
  messages: [],           // {id, chatId, sender, senderId, kind: text|image|video, text, mediaUrl, mediaName, createdAt}
  playlist: [],           // {id, title, url, addedBy, createdAt}
  dj: { currentSongId: null, playing: false, startedAt: null },
  inbox: [],              // {id, sender, chatId, chatName, kind, mediaUrl, mediaName, createdAt} — owner only
  signals: [],            // {id, to, from, type, data, createdAt} — WebRTC signalling
  calls: [],              // {id, chatId, kind: call|battle, by, status, createdAt}
  reactions: [],          // {id, emoji, by, createdAt} — owner-sent floating reactions (applause, hearts, smiles)
  battleInvites: [],      // {id, from, fromName, to, toName, status: pending|accepted|declined, createdAt, updatedAt}
  battle: null,           // {id, participants: [{id, name, isOwner}], createdAt} — the one live video battle (max 4)
  dailyPhrase: { text: '', updatedAt: 0 }, // the owner's phrase of the day
};
function load() {
  try { if (fs.existsSync(DATA_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch (e) { console.error('load data.json failed', e.message); }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); } catch (e) { console.error('save failed', e.message); } }, 200);
}
load();

// Battle invites expire after 90 seconds without an answer; a battle left
// with only its inviter and no live invite is gone, so the next invite
// starts fresh. Declined/accepted invites linger 15s so the inviter sees it.
function pruneBattles() {
  const now = Date.now();
  let changed = false;
  const before = db.battleInvites.length;
  db.battleInvites = db.battleInvites.filter(x => x.status === 'pending' ? (now - x.createdAt < 90000) : (now - (x.updatedAt || x.createdAt) < 15000));
  if (db.battleInvites.length !== before) changed = true;
  if (db.battle && db.battle.participants.length <= 1) {
    const hasLiveInvite = db.battleInvites.some(x => x.status === 'pending' && db.battle.participants.some(p => p.id === x.from));
    if (!hasLiveInvite) { db.battle = null; changed = true; }
  }
  if (changed) save();
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 40 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); } });
    req.on('error', reject);
  });
}
function sessionOf(token) { return db.sessions.find(s => s.id === token) || null; }
function isOwner(token) { const s = sessionOf(token); return !!(s && s.isOwner && s.status === 'approved'); }
function publicSession(s) { return { id: s.id, name: s.name, age: s.age, lang: s.lang || 'es', isOwner: s.isOwner, status: s.status, online: Date.now() - s.lastSeen < 45000, lastSeen: s.lastSeen, createdAt: s.createdAt }; }
function pickLang(b) { return (b && b.lang === 'en') ? 'en' : 'es'; }
function saveMedia(dataUrl, prefix) {
  // dataUrl like data:image/jpeg;base64,....  -> file in uploads/
  const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl || '');
  if (!m) return null;
  const mime = m[1];
  if (!mime.startsWith('image/') && !mime.startsWith('video/') && !mime.startsWith('audio/')) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_MEDIA_BYTES) return { error: 'File too large — please choose one under 15 MB.' };
  const ext = mime.split('/')[1].split(';')[0].replace(/[^a-z0-9]/g, '') || 'bin';
  const name = prefix + '-' + uid() + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return { url: '/uploads/' + name, mime, bytes: buf.length };
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm' };

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); return res.end(); }
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  // ---- API ----
  if (p === '/api/health') return send(res, 200, { ok: true, mode: 'server', hasOwner: !!db.owner, inviteCodeSet: !!db.inviteCode, chats: db.chats.length, messages: db.messages.length, sessions: db.sessions.length });

  if (p === '/api/setup-owner' && req.method === 'POST') {
    const b = await readBody(req);
    if (db.owner) {
      // Owner already exists: let the same owner back in with the same name + date of birth.
      const os = db.sessions.find(x => x.id === db.owner.sessionId);
      if (os && String(b.name || '').trim().toLowerCase() === String(os.name || '').trim().toLowerCase() && String(b.dob || '') === String(os.dob || '')) {
        if (b.lang) os.lang = pickLang(b);
        os.lastSeen = Date.now(); save();
        return send(res, 200, { ok: true, session: publicSession(os), token: os.id, inviteCode: db.inviteCode });
      }
      return send(res, 403, { ok: false, error: 'An owner already exists. Please enter with the invite code, or enter as owner with the same name and date of birth you used the first time.' });
    }
    if (!b.name || !b.dob || ageOf(b.dob) < 18) return send(res, 400, { ok: false, error: 'Owner must be 18 or older. Please enter your name and date of birth.' });
    const s = { id: uid('s_'), name: String(b.name).slice(0, 60), dob: b.dob, age: ageOf(b.dob), lang: pickLang(b), isOwner: true, status: 'approved', createdAt: Date.now(), lastSeen: Date.now() };
    db.owner = { sessionId: s.id, name: s.name, createdAt: s.createdAt };
    db.inviteCode = genCode();
    db.sessions.push(s); save();
    return send(res, 200, { ok: true, session: publicSession(s), token: s.id, inviteCode: db.inviteCode });
  }

  if (p === '/api/knock' && req.method === 'POST') {
    const b = await readBody(req);
    if (!db.owner) return send(res, 400, { ok: false, error: 'No owner yet. The owner must enter first (with no code) to set up Lady Spice.' });
    if (!b.name || !b.dob) return send(res, 400, { ok: false, error: 'Please enter your name and date of birth.' });
    if (ageOf(b.dob) < 18) return send(res, 403, { ok: false, error: 'Lady Spice is 18+ only. You must be 18 or older to join.' });
    if (String(b.code || '').trim().toUpperCase() !== db.inviteCode) return send(res, 403, { ok: false, error: 'That invite code does not match. Please check the code or scan the QR again.' });
    const s = { id: uid('s_'), name: String(b.name).slice(0, 60), dob: b.dob, age: ageOf(b.dob), lang: pickLang(b), isOwner: false, status: 'pending', createdAt: Date.now(), lastSeen: Date.now() };
    db.sessions.push(s); save();
    return send(res, 200, { ok: true, session: publicSession(s), token: s.id, status: 'pending' });
  }

  if (p === '/api/session' && req.method === 'GET') {
    const s = sessionOf(url.searchParams.get('token') || '');
    if (!s) return send(res, 404, { ok: false, error: 'Session not found. Please knock again.' });
    return send(res, 200, { ok: true, session: publicSession(s), inviteCode: s.isOwner ? db.inviteCode : undefined });
  }

  if (p === '/api/approve' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can approve entries.' });
    const s = sessionOf(b.sessionId);
    if (!s) return send(res, 404, { ok: false, error: 'That person is not knocking anymore.' });
    s.status = b.approve ? 'approved' : 'declined'; s.lastSeen = Date.now(); save();
    return send(res, 200, { ok: true, session: publicSession(s) });
  }

  if (p === '/api/heartbeat' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (s && s.status === 'approved') { s.lastSeen = Date.now(); save(); }
    return send(res, 200, { ok: true });
  }

  if (p === '/api/state' && req.method === 'GET') {
    const s = sessionOf(url.searchParams.get('token') || '');
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved yet. Please wait for the owner.' });
    s.lastSeen = Date.now();
    const ownerView = s.isOwner;
    pruneBattles();
    return send(res, 200, {
      ok: true, me: publicSession(s), inviteCode: ownerView ? db.inviteCode : undefined,
      chats: db.chats, messages: db.messages.slice(-300),
      people: db.sessions.filter(x => x.status === 'approved').map(publicSession),
      knocking: ownerView ? db.sessions.filter(x => x.status === 'pending').map(publicSession) : [],
      declined: ownerView ? db.sessions.filter(x => x.status === 'declined').map(publicSession) : [],
      playlist: db.playlist, dj: db.dj,
      inbox: ownerView ? db.inbox.slice(-200).reverse() : [],
      calls: db.calls.slice(-10),
      reactions: db.reactions.filter(x => x.createdAt > Date.now() - 10000),
      battle: db.battle,
      battleInvites: db.battleInvites.filter(x => (x.to === s.id || x.from === s.id)),
      dailyPhrase: db.dailyPhrase,
    });
  }

  if (p === '/api/chat' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (!b.name) return send(res, 400, { ok: false, error: 'Please type a name for the chat.' });
    const c = { id: uid('c_'), name: String(b.name).slice(0, 60), createdAt: Date.now() };
    db.chats.push(c); save();
    return send(res, 200, { ok: true, chat: c });
  }

  if (p === '/api/message' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const chat = db.chats.find(c => c.id === b.chatId) || db.chats[0];
    let mediaUrl = null, mediaName = null, kind = 'text';
    if (b.mediaData) {
      const saved = saveMedia(b.mediaData, 'media');
      if (!saved) return send(res, 400, { ok: false, error: 'That file is not a photo or video. Please choose a photo or video file.' });
      if (saved.error) return send(res, 400, { ok: false, error: saved.error });
      mediaUrl = saved.url; mediaName = b.mediaName || 'file';
      kind = saved.mime.startsWith('video/') ? 'video' : 'image';
    }
    if (!b.text && !mediaUrl) return send(res, 400, { ok: false, error: 'Please type a message or attach a photo/video.' });
    const msg = { id: uid('m_'), chatId: chat.id, sender: s.name, senderId: s.id, kind, text: String(b.text || '').slice(0, 2000), mediaUrl, mediaName, createdAt: Date.now() };
    db.messages.push(msg);
    if (mediaUrl) db.inbox.push({ id: uid('i_'), sender: s.name, chatId: chat.id, chatName: chat.name, kind, mediaUrl, mediaName, createdAt: msg.createdAt });
    save();
    return send(res, 200, { ok: true, message: msg });
  }

  if (p === '/api/playlist/add' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can add songs.' });
    if (!b.audioData) return send(res, 400, { ok: false, error: 'Please choose an audio file.' });
    const saved = saveMedia(b.audioData, 'song');
    if (!saved || saved.error) return send(res, 400, { ok: false, error: (saved && saved.error) || 'That file is not a song. Please choose an audio file.' });
    if (!saved.mime.startsWith('audio/')) return send(res, 400, { ok: false, error: 'That file is not a song. Please choose an audio file.' });
    const song = { id: uid('song_'), title: String(b.title || 'Song').slice(0, 80), url: saved.url, addedBy: sessionOf(b.token).name, createdAt: Date.now() };
    db.playlist.push(song); save();
    return send(res, 200, { ok: true, song });
  }
  if (p === '/api/playlist/add-youtube' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can add songs.' });
    const id = String(b.youtubeId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return send(res, 400, { ok: false, error: 'That YouTube link does not look right. Please paste a full YouTube link.' });
    const song = { id: uid('song_'), title: String(b.title || 'YouTube song').slice(0, 80), url: 'https://www.youtube.com/watch?v=' + id, youtubeId: id, kind: 'youtube', addedBy: sessionOf(b.token).name, createdAt: Date.now() };
    db.playlist.push(song); save();
    return send(res, 200, { ok: true, song });
  }
  if (p === '/api/playlist/remove' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can remove songs.' });
    db.playlist = db.playlist.filter(x => x.id !== b.songId);
    if (db.dj.currentSongId === b.songId) db.dj = { currentSongId: null, playing: false, startedAt: null };
    save(); return send(res, 200, { ok: true });
  }
  if (p === '/api/playlist/play' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can control the music.' });
    db.dj = { currentSongId: b.songId || null, playing: !!b.playing, startedAt: b.playing ? Date.now() : null };
    save(); return send(res, 200, { ok: true, dj: db.dj });
  }
  if (p === '/api/playlist/advance' && req.method === 'POST') {
    // Called when a song ends on any phone: move to the next song, and at
    // the end of the list start again from the top, so the whole list
    // repeats. Any approved guest may call it, so the music keeps flowing
    // even when the owner steps away — but it only advances when the song
    // that just ended is still the current one, so several phones noticing
    // the end at once still move the list a single step.
    const b = await readBody(req);
    const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Please enter Lady Spice first.' });
    if (!db.playlist.length || !db.dj.playing || db.dj.currentSongId !== b.fromSongId) return send(res, 200, { ok: true, dj: db.dj, advanced: false });
    const i = db.playlist.findIndex(x => x.id === db.dj.currentSongId);
    const next = db.playlist[(i + 1) % db.playlist.length];
    db.dj = { currentSongId: next.id, playing: true, startedAt: Date.now() };
    save(); return send(res, 200, { ok: true, dj: db.dj, advanced: true });
  }

  if (p === '/api/react' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can send reactions.' });
    const emoji = String(b.emoji || '');
    if (!['👏', '❤️', '😊', '🔥', '💋', '😈', '🤡', '🎈', '🎂', '👎', '😴', '🙌', '🏆', '💔', '🫰'].includes(emoji)) return send(res, 400, { ok: false, error: 'Unknown reaction.' });
    const lang = (b.lang === 'es' || b.lang === 'en') ? b.lang : null;
    // target: the session id of the battler the owner tapped — null means the whole chat
    const target = (typeof b.target === 'string' && db.sessions.some(x => x.id === b.target && x.status === 'approved')) ? b.target : null;
    const r = { id: uid('r_'), emoji, lang, target, by: sessionOf(b.token).name, createdAt: Date.now() };
    db.reactions.push(r);
    if (db.reactions.length > 50) db.reactions = db.reactions.slice(-50);
    save();
    return send(res, 200, { ok: true, reaction: r });
  }

  // ----- Video battles: invite from the chat, up to 4 people -----
  if (p === '/api/battle/invite' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const to = db.sessions.find(x => x.id === b.to && x.status === 'approved');
    if (!to || to.id === s.id) return send(res, 400, { ok: false, error: 'That person is not inside right now.' });
    pruneBattles();
    const inBattle = db.battle && db.battle.participants.some(x => x.id === s.id);
    const n = db.battle ? db.battle.participants.length : 0;
    if (inBattle && n >= 4) return send(res, 400, { ok: false, error: 'The battle is full (4 people max).' });
    if (!inBattle && n >= 3) return send(res, 400, { ok: false, error: 'The battle is full (4 people max).' });
    if (!db.battle) db.battle = { id: uid('battle_'), participants: [{ id: s.id, name: s.name, isOwner: s.isOwner }], createdAt: Date.now() };
    else if (!inBattle) db.battle.participants.push({ id: s.id, name: s.name, isOwner: s.isOwner });
    const inv = { id: uid('binv_'), from: s.id, fromName: s.name, to: to.id, toName: to.name, status: 'pending', createdAt: Date.now(), updatedAt: Date.now() };
    db.battleInvites.push(inv); save();
    return send(res, 200, { ok: true, invite: inv, battle: db.battle });
  }
  if (p === '/api/battle/respond' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    pruneBattles();
    const inv = db.battleInvites.find(x => x.id === b.inviteId && x.to === s.id && x.status === 'pending');
    if (!inv) return send(res, 404, { ok: false, error: 'That invite is gone.' });
    inv.status = b.accept ? 'accepted' : 'declined'; inv.updatedAt = Date.now();
    if (b.accept && db.battle) {
      if (db.battle.participants.length >= 4) { inv.status = 'declined'; save(); return send(res, 400, { ok: false, error: 'The battle is full (4 people max).' }); }
      if (!db.battle.participants.some(x => x.id === s.id)) db.battle.participants.push({ id: s.id, name: s.name, isOwner: s.isOwner });
    }
    save(); return send(res, 200, { ok: true, invite: inv, battle: db.battle });
  }
  if (p === '/api/battle/join' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (!db.battle) return send(res, 400, { ok: false, error: 'No battle live right now.' });
    if (db.battle.participants.length >= 4) return send(res, 400, { ok: false, error: 'The battle is full (4 people max).' });
    if (!db.battle.participants.some(x => x.id === s.id)) db.battle.participants.push({ id: s.id, name: s.name, isOwner: s.isOwner });
    save(); return send(res, 200, { ok: true, battle: db.battle });
  }
  if (p === '/api/battle/leave' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (db.battle) { db.battle.participants = db.battle.participants.filter(x => x.id !== s.id); if (!db.battle.participants.length) db.battle = null; }
    db.battleInvites.forEach(x => { if (x.from === s.id && x.status === 'pending') { x.status = 'declined'; x.updatedAt = Date.now(); } });
    save(); return send(res, 200, { ok: true });
  }

  // ----- Daily phrase (owner picks it, everyone sees it) -----
  if (p === '/api/phrase' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can set the phrase.' });
    db.dailyPhrase = { text: String(b.text || '').slice(0, 140), updatedAt: Date.now() };
    save(); return send(res, 200, { ok: true, dailyPhrase: db.dailyPhrase });
  }

  if (p === '/api/call' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const call = { id: uid('call_'), chatId: b.chatId || 'main', kind: b.kind === 'battle' ? 'battle' : 'call', by: s.name, status: 'live', createdAt: Date.now() };
    db.calls.push(call); save();
    return send(res, 200, { ok: true, call });
  }
  if (p === '/api/signal' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    db.signals.push({ id: uid('sig_'), to: b.to || 'all', from: s.id, fromName: s.name, type: b.type, data: b.data || {}, createdAt: Date.now() });
    save(); return send(res, 200, { ok: true });
  }
  if (p === '/api/signal' && req.method === 'GET') {
    const s = sessionOf(url.searchParams.get('token') || '');
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const since = Number(url.searchParams.get('since') || 0);
    const out = db.signals.filter(x => x.createdAt > since && (x.to === 'all' || x.to === s.id) && x.from !== s.id);
    return send(res, 200, { ok: true, signals: out, now: Date.now() });
  }

  // ---- Static files ----
  let file = p === '/' ? '/index.html' : p;
  file = path.normalize(path.join(ROOT, decodeURIComponent(file)));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, () => console.log(`Lady Spice standalone running at http://localhost:${PORT}  (set PORT to change it)`));
