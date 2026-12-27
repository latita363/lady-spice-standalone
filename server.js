// Lady Spice — standalone server (Node.js, one dependency: web-push, for the
// owner's knock alerts; see the Web Push block below)
// Serves index.html + a small JSON API with Server-Sent-Events-style polling.
// Run:  node server.js        (PORT env, default 3000)
// Data persists to data.json in this folder; uploads go to uploads/.
// This is a first, honest version: in-memory + JSON-file state, no accounts,
// no email/SMS, no phone number needed. Wi-Fi / any internet is enough.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');

// ----- Web Push — owner-only knock alerts -----
// When someone knocks, the server sends a web push to the owner's phone, so
// she gets a notification even with the app closed. The PUBLIC key is safe
// to ship in this code — the browser needs it to subscribe. The PRIVATE key
// must NEVER be in this repo: set it in Render as the VAPID_PRIVATE_KEY
// environment variable (see HOSTING.md). Without it, push is simply off and
// the app works exactly as before — knocking still shows in the app.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BFMCaHkYpPed7oVBX7hbXPoFsWtfvouuFa_pSNBhVzhBRs_is0t0gH3h0ZZptLCgUULnSXL-Ab0SnJJhgkAkjRQ';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:ladyspic33@gmail.com';
let PUSH_ENABLED = false;
if (VAPID_PRIVATE_KEY) {
  try { webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY); PUSH_ENABLED = true; }
  catch (e) { console.error('VAPID setup failed — push notifications off:', e.message); }
} else {
  console.log('VAPID_PRIVATE_KEY not set — push notifications off (knocking still shows in-app).');
}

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

// Pre-created DJ folders (Tita named them). 'general' is the default folder
// every existing song lands in, and where a deleted folder's songs go back to.
const DEFAULT_FOLDERS = [
  { id: 'general', name: 'General', builtin: true, createdAt: 0 },
  { id: 'bachata', name: 'Bachata', builtin: true, createdAt: 0 },
  { id: 'hiphop', name: 'Hip Hop', builtin: true, createdAt: 0 },
  { id: 'rnb', name: 'R&B', builtin: true, createdAt: 0 },
  { id: 'salsa', name: 'Salsa', builtin: true, createdAt: 0 },
];

let db = {
  owner: null,            // {sessionId, name, createdAt}
  inviteCode: null,
  sessions: [],           // {id, name, dob, age, isOwner, status: pending|approved|declined, createdAt, lastSeen, online}
  chats: [{ id: 'main', name: 'Main Chat', createdAt: Date.now() }],
  messages: [],           // {id, chatId, sender, senderId, kind: text|image|video, text, mediaUrl, mediaName, createdAt}
  playlist: [],           // {id, title, url, addedBy, createdAt, folderId} — folderId 'general' if none
  // DJ folders — ONLY for finding songs fast. Playback is unchanged: it
  // always runs through the WHOLE list and repeats from the top, never stops.
  folders: JSON.parse(JSON.stringify(DEFAULT_FOLDERS)),
  dj: { currentSongId: null, playing: false, startedAt: null },
  inbox: [],              // {id, sender, senderId, chatId, chatName, kind, mediaUrl, mediaName, createdAt, folderId} — owner only
  // Guardados folders: one automatic folder per sender (named after the
  // person as shown in chat; the owner's is "Lady Spice"), plus custom
  // folders the owner creates. {id, name, kind: sender|custom}
  inboxFolders: [],
  // Game rules acceptances — PRIVATE, owner only (like the safety inbox, but
  // its own gallery just for the game): {id, sessionId, name, text, createdAt}.
  // A guest's acceptance is NEVER posted in the public chat — only Tita sees
  // this list, in Ajustes under "Información privada".
  rulesAcceptances: [],
  privates: [],           // {id, sender, senderId, text, mediaUrl, mediaName, kind, createdAt} — guest → owner ONLY, never in the public chat, never sent to any guest
  signals: [],            // {id, to, from, type, data, createdAt} — WebRTC signalling
  calls: [],              // {id, chatId, kind: call|battle, by, status, createdAt}
  reactions: [],          // {id, emoji, by, createdAt} — floating reactions (anyone in the chat can send; in a live battle only the owner)
  battleInvites: [],      // {id, from, fromName, to, toName, status: pending|accepted|declined, createdAt, updatedAt}
  battle: null,           // {id, participants: [{id, name, isOwner}], createdAt} — the one live video battle (max 8)
  // Juegos: two free games (misiones + memoria), solo or versus a companion.
  // Invites reuse the battle-invite pattern; the game state lives here so
  // both phones see the live score through the 3s state poll.
  // gameInvites: {id, game: misiones|memoria, from, fromName, to, toName, status: pending|accepted|declined, createdAt, updatedAt}
  gameInvites: [],
  // games: {id, game, players: [{id, name}], status: playing|finished,
  //   misiones: startedAt, duration (45s), scores: {playerId: n};
  //   memoria: board: [16 emojis], matched: {index: playerId}, flipped: [i1, i2],
  //   flipAt, flipBackAt, turn: playerId, pairs: {playerId: n};
  //   winnerId, loserId, draw, finishedAt, createdAt, updatedAt}
  // The loser of a finished versus game gets the torta (cake splat) on her
  // screen — versus only, never in solo (see the client cake layer).
  games: [],
  // En vivo: the owner broadcasts herself (video + voice) to every guest
  // inside. Guests only watch — they never publish.
  // {id, ownerId, startedAt} — one live at a time
  live: null,
  // Karaoke: one guest sings at a time, everyone inside hears her live
  // (audio only). A guest requests the mic, the owner approves (like a
  // battle invite), and the song comes from DJ Music — a YouTube karaoke
  // video with the lyrics on screen. {id, singerId, singerName, startedAt}
  karaoke: null,
  // karaokeInvites: {id, from, fromName, to (owner), status: pending|accepted|declined, createdAt, updatedAt}
  karaokeInvites: [],
  // Private 1:1 call (guest → owner only, NOT a battle): one at a time.
  // {id, guestId, guestName, ownerId, withCamera, status: ringing|active, createdAt}
  privateCall: null,
  chatBg: { url: null, updatedAt: 0 }, // owner-set chat background photo (null = default Lady Spice photo)
  dailyPhrase: { text: '', updatedAt: 0 }, // the owner's phrase of the day
  effect: 'chili', // seasonal chat effect everyone sees: chili|primavera|verano|otono|invierno|halloween|thanksgiving|navidad|julio|anonuevo|none (owner picks, default chili)
  tabOrder: null, // owner-set tab order from Ajustes (null = Chat, Call/Battle, People, Juegos, DJ Music, Invite, Privados, Guardados, Temporada, Limpiar chat)
  guestSeePeople: true, // guests see the People tab (owner picks in Ajustes)
  guestSeeNowPlaying: true, // guests see the Now playing bar with the song name, read-only (owner picks in Ajustes)
  lights: { on: true, color: 'multi', speed: 'medio' }, // disco lights: on/off, one color or all colors, blink speed — owner picks in Ajustes, everyone sees
  pushSubscriptions: [], // owner's Web Push subscriptions (endpoint + keys) — owner only, one per phone/browser; the service worker shows the knock alert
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
// Game rules acceptances migration: old data.json files have none.
(function migrateRulesAcceptances() {
  if (!Array.isArray(db.rulesAcceptances)) { db.rulesAcceptances = []; save(); }
})();
// Seasonal effect names: the first version used leaves/snow/fireworks —
// those map to the season names now (otono/invierno/julio).
const EFFECT_ALIASES = { leaves: 'otono', snow: 'invierno', fireworks: 'julio' };
function normalizeEffect(e) { if (!e) return 'chili'; if (EFFECT_ALIASES[e]) return EFFECT_ALIASES[e]; return e; }
db.effect = normalizeEffect(db.effect);
// DJ folders migration: folders added later — old data.json files have none,
// and old songs have no folderId. Existing songs are never lost: they move
// into "General" automatically.
(function migrateFolders() {
  let changed = false;
  if (!Array.isArray(db.folders) || !db.folders.length) { db.folders = JSON.parse(JSON.stringify(DEFAULT_FOLDERS)); changed = true; }
  if (!db.folders.find(f => f.id === 'general')) { db.folders.unshift({ id: 'general', name: 'General', builtin: true, createdAt: 0 }); changed = true; }
  db.playlist.forEach(s => { if (!s.folderId || !db.folders.find(f => f.id === s.folderId)) { s.folderId = 'general'; changed = true; } });
  if (changed) save();
})();
// Guardados migration: old inbox items have no folderId — put each in its
// sender's folder (created automatically), nothing is lost.
(function migrateInboxFolders() {
  let changed = false;
  if (!Array.isArray(db.inboxFolders)) { db.inboxFolders = []; changed = true; }
  db.inbox.forEach(item => {
    if (!item.folderId || !db.inboxFolders.find(f => f.id === item.folderId)) { item.folderId = senderFolderOfItem(item).id; changed = true; }
  });
  if (changed) save();
})();
function validFolderId(id) { return (db.folders.find(f => f.id === id) || {}).id || 'general'; }
// ----- Guardados folders: one automatic folder per sender (named after the
// person as shown in chat; the owner's is "Lady Spice"), plus custom folders
// the owner creates. Deleting a custom folder sends its items back to their
// sender folder — media is never deleted.
function senderFolderIdFor(senderId, senderName, isOwner) {
  if (isOwner) return 'sender_owner';
  if (senderId) return 'sender_' + senderId;
  return 'sender_name_' + String(senderName || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
}
function ensureInboxFolder(id, name, kind) {
  let f = db.inboxFolders.find(x => x.id === id);
  if (!f) { f = { id, name, kind, createdAt: Date.now() }; db.inboxFolders.push(f); }
  else if (kind === 'sender' && f.name !== name) { f.name = name; }
  return f;
}
function senderFolderOfItem(item) {
  const isOwner = !!(db.owner && item.senderId && item.senderId === db.owner.sessionId);
  const id = senderFolderIdFor(item.senderId, item.sender, isOwner);
  return ensureInboxFolder(id, isOwner ? 'Lady Spice' : item.sender, 'sender');
}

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

// A live ends by itself if the owner's phone goes quiet: her state poll
// (every 3s) and heartbeat (every 15s) keep lastSeen fresh, so 45s of
// silence means she left — the tile must not stay stuck for the guests.
function pruneLive() {
  if (!db.live) return;
  const os = db.owner ? db.sessions.find(x => x.id === db.owner.sessionId) : null;
  if (!os || Date.now() - os.lastSeen > 45000) { db.live = null; save(); }
}

// Karaoke shares the air with En vivo, battles, private calls and the host
// mic: only one of them talks at a time. The host mic lives only on the
// owner's phone (no server state), so that half is checked client-side.
function karaokeBlockedReason() {
  if (db.live) return 'Lady Spice está en vivo — espera a que termine.';
  if (db.battle && db.battle.participants && db.battle.participants.length >= 2) return 'Hay una batalla en vivo — termínala primero.';
  if (db.privateCall && (db.privateCall.status === 'ringing' || db.privateCall.status === 'active')) return 'Hay una llamada privada — cuelga primero.';
  if (db.karaoke) return 'Ya hay karaoke en vivo — espera a que termine.';
  return null;
}

// Karaoke requests expire after 90 seconds without an answer (like battle
// invites); accepted/declined linger 15s so the requester sees it. A
// karaoke ends by itself if the singer or the owner goes quiet — the
// singer's mic would otherwise stay stuck for the listeners.
function pruneKaraoke() {
  const now = Date.now();
  let changed = false;
  const before = (db.karaokeInvites || []).length;
  db.karaokeInvites = (db.karaokeInvites || []).filter(x => x.status === 'pending' ? (now - x.createdAt < 90000) : (now - (x.updatedAt || x.createdAt) < 15000));
  if (db.karaokeInvites.length !== before) changed = true;
  if (db.karaoke) {
    const singer = db.sessions.find(x => x.id === db.karaoke.singerId);
    const os = db.owner ? db.sessions.find(x => x.id === db.owner.sessionId) : null;
    if (!singer || now - singer.lastSeen > 120000 || !os || now - os.lastSeen > 45000) { db.karaoke = null; changed = true; }
  }
  if (changed) save();
}

// ----- Juegos: finish a versus game and prune old game state -----
const MEMO_EMOJIS = ['🌶️', '🎶', '🎤', '👑', '💃', '🎉', '🍒', '⭐'];
const MISSIONS_DURATION = 45000; // 45 seconds of collecting chilis
function gameScoreOf(g, pid) {
  if (g.game === 'misiones') return (g.scores && g.scores[pid]) || 0;
  return (g.pairs && g.pairs[pid]) || 0;
}
function finishGame(g) {
  if (!g || g.status === 'finished') return g;
  const a = g.players[0], b = g.players[1];
  if (!a || !b) { g.status = 'finished'; g.draw = true; g.winnerId = null; g.loserId = null; }
  else {
    const sa = gameScoreOf(g, a.id), sb = gameScoreOf(g, b.id);
    if (sa === sb) { g.draw = true; g.winnerId = null; g.loserId = null; }
    else { g.draw = false; g.winnerId = sa > sb ? a.id : b.id; g.loserId = sa > sb ? b.id : a.id; }
  }
  g.status = 'finished'; g.finishedAt = Date.now(); g.updatedAt = Date.now();
  return g;
}
function pruneGames() {
  const now = Date.now();
  let changed = false;
  const beforeInv = db.gameInvites.length;
  db.gameInvites = db.gameInvites.filter(x => x.status === 'pending' ? (now - x.createdAt < 90000) : (now - (x.updatedAt || x.createdAt) < 15000));
  if (db.gameInvites.length !== beforeInv) changed = true;
  for (const g of db.games) {
    if (g.status !== 'playing') continue;
    if (g.game === 'misiones' && now > g.startedAt + (g.duration || MISSIONS_DURATION)) { finishGame(g); changed = true; continue; }
    if (g.game === 'memoria' && g.flipped && g.flipped.length === 2 && g.flipBackAt && now > g.flipBackAt) {
      // the two unmatched cards flip back and the turn passes to the other player
      g.flipped = []; g.flipAt = 0; g.flipBackAt = 0;
      const other = g.players.find(p => p.id !== g.turn);
      if (other) g.turn = other.id;
      g.updatedAt = now; changed = true; continue;
    }
    // a player whose phone went quiet for 2 minutes is gone — the other one wins
    const gone = g.players.find(p => { const s = db.sessions.find(x => x.id === p.id); return s && (now - s.lastSeen > 120000); });
    if (gone) {
      const other = g.players.find(p => p.id !== gone.id);
      g.status = 'finished'; g.draw = false; g.winnerId = other ? other.id : null; g.loserId = gone.id; g.finishedAt = now; g.updatedAt = now; changed = true;
    }
  }
  const beforeGames = db.games.length;
  db.games = db.games.filter(g => g.status !== 'finished' || (now - (g.finishedAt || g.updatedAt || 0) < 60000));
  if (db.games.length !== beforeGames) changed = true;
  if (changed) save();
}

// Ephemeral chat — THE RULE: only the most recent 25 messages per chat stay
// visible. Anything older is deleted for good (text is kept nowhere — no
// hidden archive). Photos/videos are the exception: their copy in the
// owner-only inbox (db.inbox) stays, and private messages (db.privates)
// are a separate store and are never pruned here.
const MAX_CHAT_MESSAGES = 25;
function pruneMessages() {
  const byChat = {};
  db.messages.forEach(m => { (byChat[m.chatId] = byChat[m.chatId] || []).push(m); });
  const kept = [];
  for (const list of Object.values(byChat)) kept.push(...list.slice(-MAX_CHAT_MESSAGES));
  kept.sort((a, b) => a.createdAt - b.createdAt);
  if (kept.length !== db.messages.length) { db.messages = kept; save(); }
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

// ----- Owner knock alert (Web Push) -----
// Fire-and-forget: the caller never awaits this before answering the knock,
// so a slow or failing push service can never delay or break entry. A
// subscription that the push service says is gone (410/404) is removed
// quietly; any other failure is only logged.
async function notifyOwnerKnock(name) {
  if (!PUSH_ENABLED || !Array.isArray(db.pushSubscriptions) || !db.pushSubscriptions.length) return;
  const payload = JSON.stringify({ title: 'Lady Spice 🌶️', body: 'Alguien está tocando: ' + name + ' — abre Lady Spice para aprobar.', url: '/' });
  const dead = [];
  await Promise.all(db.pushSubscriptions.map(async (sub) => {
    try { await webpush.sendNotification(sub, payload); }
    catch (e) {
      if (e && (e.statusCode === 410 || e.statusCode === 404)) dead.push(sub.endpoint);
      else console.error('push send failed:', e && e.message ? e.message : e);
    }
  }));
  if (dead.length) { db.pushSubscriptions = db.pushSubscriptions.filter(s => !dead.includes(s.endpoint)); save(); }
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm' };

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); return res.end(); }
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  // ---- API ----
  if (p === '/api/health') return send(res, 200, { ok: true, mode: 'server', hasOwner: !!db.owner, inviteCodeSet: !!db.inviteCode, chats: db.chats.length, messages: db.messages.length, sessions: db.sessions.length, pushEnabled: PUSH_ENABLED });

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
    notifyOwnerKnock(s.name).catch(() => {}); // never blocks or breaks the knock — the alert is a bonus, the in-app list is the truth
    return send(res, 200, { ok: true, session: publicSession(s), token: s.id, status: 'pending' });
  }

  // ----- Web Push (owner only) -----
  // GET /api/push/vapid-public-key — the public key is public by design; the
  // browser needs it to subscribe. No auth needed. `enabled` is false until
  // VAPID_PRIVATE_KEY is set in Render (see HOSTING.md).
  if (p === '/api/push/vapid-public-key' && req.method === 'GET') {
    return send(res, 200, { ok: true, publicKey: VAPID_PUBLIC_KEY, enabled: PUSH_ENABLED });
  }
  // POST /api/push/subscribe — the owner saves her phone/browser subscription
  // (from the Ajustes toggle). One entry per endpoint; re-subscribing the
  // same phone just refreshes it, never duplicates it.
  if (p === '/api/push/subscribe' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can turn on knock alerts.' });
    const sub = b.subscription || {};
    if (!sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return send(res, 400, { ok: false, error: 'That subscription does not look right.' });
    if (!Array.isArray(db.pushSubscriptions)) db.pushSubscriptions = [];
    const i = db.pushSubscriptions.findIndex(x => x.endpoint === sub.endpoint);
    const clean = { endpoint: String(sub.endpoint).slice(0, 500), keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } };
    if (i >= 0) db.pushSubscriptions[i] = clean; else db.pushSubscriptions.push(clean);
    save();
    return send(res, 200, { ok: true });
  }
  // POST /api/push/unsubscribe — the owner turns alerts off: remove her
  // phone/browser subscription so the server stops sending to it.
  if (p === '/api/push/unsubscribe' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can turn off knock alerts.' });
    if (Array.isArray(db.pushSubscriptions)) db.pushSubscriptions = db.pushSubscriptions.filter(x => x.endpoint !== b.endpoint);
    save();
    return send(res, 200, { ok: true });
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

  // POST /api/session/remove — the owner removes a guest completely: their
  // session is deleted, so they lose access at once (their next poll gets
  // 403 and their phone drops back to the gate) and their name leaves the
  // People list for good. They can only come back by knocking again, and
  // the owner can decline that knock. The owner can never remove herself.
  if (p === '/api/session/remove' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can remove people.' });
    const t = sessionOf(b.sessionId);
    if (!t) return send(res, 404, { ok: false, error: 'That person is not in the chat anymore.' });
    if (t.isOwner) return send(res, 400, { ok: false, error: 'You cannot remove yourself.' });
    db.sessions = db.sessions.filter(x => x.id !== t.id);
    // clean up anything the removed guest was part of, so nothing keeps a ghost
    if (db.battle) {
      db.battle.participants = db.battle.participants.filter(x => x.id !== t.id);
      const hasLiveInvite = db.battleInvites.some(x => x.status === 'pending' && db.battle.participants.some(p => p.id === x.from));
      if (db.battle.participants.length <= 1 && !hasLiveInvite) db.battle = null;
    }
    db.battleInvites = db.battleInvites.filter(x => x.to !== t.id && x.from !== t.id);
    if (db.privateCall && db.privateCall.guestId === t.id) db.privateCall = null;
    if (db.karaoke && db.karaoke.singerId === t.id) db.karaoke = null; // she was singing — the karaoke ends with her
    db.karaokeInvites = (db.karaokeInvites || []).filter(x => x.to !== t.id && x.from !== t.id);
    db.gameInvites = db.gameInvites.filter(x => x.to !== t.id && x.from !== t.id);
    db.rulesAcceptances = (db.rulesAcceptances || []).filter(x => x.sessionId !== t.id); // their private game-rules acceptance record goes too
    for (const g of db.games) {
      if (g.status === 'playing' && g.players.some(x => x.id === t.id)) {
        const other = g.players.find(x => x.id !== t.id);
        g.status = 'finished'; g.draw = false; g.winnerId = other ? other.id : null; g.loserId = t.id; g.finishedAt = Date.now(); g.updatedAt = Date.now();
      }
    }
    save();
    return send(res, 200, { ok: true });
  }

  if (p === '/api/heartbeat' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (s && s.status === 'approved') { s.lastSeen = Date.now(); save(); }
    return send(res, 200, { ok: true });
  }

  // ----- Game rules acceptance: PRIVATE, owner only. A guest taps
  // "✅ Acepto las reglas" in the rules modal and her acceptance is saved
  // automatically to a private gallery only the owner sees (Ajustes →
  // "Información privada"). It is NEVER posted in the public chat, and no
  // guest ever sees another guest's acceptance. One acceptance per guest —
  // tapping again returns the same record, never a duplicate. The owner
  // never accepts her own rules.
  const RULES_ACCEPT_TEXT = 'Acepto las reglas. Mi mensaje es legal, no tiene racismo, discriminación ni amenazas, y le pido a Lady Spice que lo mande por mí.';
  if (p === '/api/rules/accept' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (s.isOwner) return send(res, 400, { ok: false, error: 'The owner does not accept her own rules.' });
    if (!Array.isArray(db.rulesAcceptances)) db.rulesAcceptances = [];
    const existing = db.rulesAcceptances.find(x => x.sessionId === s.id);
    if (existing) return send(res, 200, { ok: true, already: true, acceptance: existing });
    const acceptance = { id: uid('ra_'), sessionId: s.id, name: s.name, text: RULES_ACCEPT_TEXT, createdAt: Date.now() };
    db.rulesAcceptances.push(acceptance); save();
    return send(res, 200, { ok: true, already: false, acceptance });
  }

  if (p === '/api/state' && req.method === 'GET') {
    const s = sessionOf(url.searchParams.get('token') || '');
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved yet. Please wait for the owner.' });
    s.lastSeen = Date.now();
    const ownerView = s.isOwner;
    pruneBattles();
    pruneLive();
    pruneKaraoke(); // karaoke requests expire; a karaoke ends if the singer or the owner goes quiet
    pruneGames(); // game invites expire, versus games finish on their own timer
    pruneMessages(); // old messages vanish on their own — only the last 25 per chat stay
    return send(res, 200, {
      ok: true, me: publicSession(s), inviteCode: ownerView ? db.inviteCode : undefined,
      chats: db.chats, messages: db.messages.slice(-300),
      people: db.sessions.filter(x => x.status === 'approved').map(publicSession),
      knocking: ownerView ? db.sessions.filter(x => x.status === 'pending').map(publicSession) : [],
      declined: ownerView ? db.sessions.filter(x => x.status === 'declined').map(publicSession) : [],
      playlist: db.playlist, dj: db.dj,
      folders: ownerView ? db.folders : [], // DJ folders are owner-only (guests only hear the music)
      inbox: ownerView ? db.inbox.slice(-200).reverse() : [],
      inboxFolders: ownerView ? db.inboxFolders : [], // Guardados folders are owner-only
      privates: ownerView ? db.privates.slice(-200).reverse() : [], // guest → owner only; guests always get an empty list
      rulesAccepted: !!(Array.isArray(db.rulesAcceptances) && db.rulesAcceptances.some(x => x.sessionId === s.id)), // I already accepted the game rules (my own phone only)
      rulesAcceptances: ownerView ? (db.rulesAcceptances || []).slice(-200).reverse() : [], // PRIVATE gallery — owner only; guests always get an empty list
      calls: db.calls.slice(-10),
      reactions: db.reactions.filter(x => x.createdAt > Date.now() - 10000),
      battle: db.battle,
      live: db.live, // owner broadcast — everyone sees it, only the owner publishes
      karaoke: db.karaoke, // one guest singing live — everyone hears her; only she publishes
      karaokeInvites: (db.karaokeInvites || []).filter(x => (x.to === s.id || x.from === s.id)),
      battleInvites: db.battleInvites.filter(x => (x.to === s.id || x.from === s.id)),
      // Juegos: only my own invites, and only the versus games I play in
      gameInvites: db.gameInvites.filter(x => (x.to === s.id || x.from === s.id)),
      games: db.games.filter(g => g.players.some(p => p.id === s.id)),
      // private call: only the owner and the guest in the call see it — other
      // guests neither see nor hear it, and the main chat is not interrupted
      privateCall: (ownerView || (db.privateCall && db.privateCall.guestId === s.id)) ? db.privateCall : null,
      chatBg: (db.chatBg && db.chatBg.url) || null, // the background everyone sees (owner-set, or the default photo)
      dailyPhrase: db.dailyPhrase,
      effect: normalizeEffect(db.effect), // seasonal chat effect — everyone sees it, only the owner can change it
      tabOrder: db.tabOrder || null, // owner-set tab order from Ajustes
      guestSeePeople: db.guestSeePeople !== false, // guests see the People tab (owner picks in Ajustes)
      guestSeeNowPlaying: db.guestSeeNowPlaying !== false, // guests see the Now playing bar, read-only (owner picks in Ajustes)
      lights: db.lights || { on: true, color: 'multi', speed: 'medio' }, // disco lights settings — everyone sees the result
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
    if (mediaUrl) {
      const fid = senderFolderIdFor(s.id, s.name, s.isOwner);
      ensureInboxFolder(fid, s.isOwner ? 'Lady Spice' : s.name, 'sender');
      db.inbox.push({ id: uid('i_'), sender: s.name, senderId: s.id, chatId: chat.id, chatName: chat.name, kind, mediaUrl, mediaName, createdAt: msg.createdAt, folderId: fid });
    }
    pruneMessages(); // the chat only keeps the most recent 25 messages — the inbox copy stays
    save();
    return send(res, 200, { ok: true, message: msg });
  }

  // ----- Clear chat: wipes all visible messages in one chat, for everyone,
  // immediately, no name prompt and no extra steps. Media already saved in
  // the owner-only inbox (and private messages) is NOT deleted.
  if (p === '/api/chat/clear' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can clear the chat.' });
    const chat = db.chats.find(c => c.id === b.chatId) || db.chats[0];
    db.messages = db.messages.filter(m => m.chatId !== chat.id);
    save();
    return send(res, 200, { ok: true });
  }

  // ----- Edit / delete a message: anyone can edit/delete ONLY their own;
  // the owner can also delete ANY message. Edited messages show "editado".
  // Deleting the chat copy does NOT delete the inbox copy of a photo/video.
  if (p === '/api/message/edit' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const m = db.messages.find(x => x.id === b.id);
    if (!m) return send(res, 404, { ok: false, error: 'That message is gone.' });
    if (m.senderId !== s.id) return send(res, 403, { ok: false, error: 'You can only edit your own messages.' });
    const text = String(b.text || '').slice(0, 2000);
    if (!text) return send(res, 400, { ok: false, error: 'Please write something.' });
    m.text = text; m.edited = true; m.editedAt = Date.now(); save();
    return send(res, 200, { ok: true, message: m });
  }
  if (p === '/api/message/delete' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const m = db.messages.find(x => x.id === b.id);
    if (!m) return send(res, 404, { ok: false, error: 'That message is gone.' });
    if (m.senderId !== s.id && !s.isOwner) return send(res, 403, { ok: false, error: 'You can only delete your own messages.' });
    db.messages = db.messages.filter(x => x.id !== b.id);
    save();
    return send(res, 200, { ok: true });
  }

  // ----- Chat background: only the owner can change it (photo, 15 MB cap,
  // same upload handling). Everyone sees the new background; until she
  // changes it, the default Lady Spice photo stays.
  if (p === '/api/background' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can change the background.' });
    if (!b.imageData || !String(b.imageData).startsWith('data:image/')) return send(res, 400, { ok: false, error: 'Please choose a photo.' });
    const saved = saveMedia(b.imageData, 'bg');
    if (!saved) return send(res, 400, { ok: false, error: 'That file is not a photo.' });
    if (saved.error) return send(res, 400, { ok: false, error: saved.error });
    db.chatBg = { url: saved.url, updatedAt: Date.now() };
    save();
    return send(res, 200, { ok: true, chatBg: db.chatBg.url });
  }

  // ----- Private messages: guest → owner only. Never in the public chat,
  // never sent to any guest. The owner reads them in the 💌 Privados tab.
  // Video attachments reuse the same upload handling (15 MB cap).
  if (p === '/api/private' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    let mediaUrl = null, mediaName = null;
    if (b.mediaData) {
      if (!String(b.mediaData).startsWith('data:video/')) return send(res, 400, { ok: false, error: 'Only a video can be attached to a private message.' });
      const saved = saveMedia(b.mediaData, 'priv');
      if (!saved) return send(res, 400, { ok: false, error: 'That file is not a video. Please choose a video file.' });
      if (saved.error) return send(res, 400, { ok: false, error: saved.error });
      mediaUrl = saved.url; mediaName = b.mediaName || 'video';
    }
    const text = String(b.text || '').slice(0, 2000);
    if (!text && !mediaUrl) return send(res, 400, { ok: false, error: 'Please write a message or attach a video.' });
    const pm = { id: uid('pv_'), sender: s.name, senderId: s.id, text, mediaUrl, mediaName, kind: mediaUrl ? 'video' : 'text', createdAt: Date.now() };
    db.privates.push(pm); save();
    return send(res, 200, { ok: true });
  }

  if (p === '/api/playlist/add' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can add songs.' });
    if (!b.audioData) return send(res, 400, { ok: false, error: 'Please choose an audio file.' });
    const saved = saveMedia(b.audioData, 'song');
    if (!saved || saved.error) return send(res, 400, { ok: false, error: (saved && saved.error) || 'That file is not a song. Please choose an audio file.' });
    if (!saved.mime.startsWith('audio/')) return send(res, 400, { ok: false, error: 'That file is not a song. Please choose an audio file.' });
    const song = { id: uid('song_'), title: String(b.title || 'Song').slice(0, 80), url: saved.url, addedBy: sessionOf(b.token).name, createdAt: Date.now(), folderId: validFolderId(b.folderId) };
    db.playlist.push(song); save();
    return send(res, 200, { ok: true, song });
  }
  if (p === '/api/playlist/add-youtube' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can add songs.' });
    const id = String(b.youtubeId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return send(res, 400, { ok: false, error: 'That YouTube link does not look right. Please paste a full YouTube link.' });
    const song = { id: uid('song_'), title: String(b.title || 'YouTube song').slice(0, 80), url: 'https://www.youtube.com/watch?v=' + id, youtubeId: id, kind: 'youtube', addedBy: sessionOf(b.token).name, createdAt: Date.now(), folderId: validFolderId(b.folderId) };
    db.playlist.push(song); save();
    return send(res, 200, { ok: true, song });
  }
  // ----- DJ folders: organize only — playback is untouched (whole list, repeats).
  if (p === '/api/folder/create' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can create folders.' });
    const name = String(b.name || '').trim().slice(0, 30);
    if (!name) return send(res, 400, { ok: false, error: 'Please write a name for the folder.' });
    const folder = { id: uid('folder_'), name, builtin: false, createdAt: Date.now() };
    db.folders.push(folder); save();
    return send(res, 200, { ok: true, folder });
  }
  if (p === '/api/folder/rename' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can rename folders.' });
    const f = db.folders.find(x => x.id === b.folderId);
    if (!f) return send(res, 404, { ok: false, error: 'That folder does not exist.' });
    if (f.builtin) return send(res, 400, { ok: false, error: 'The ready-made folders cannot be renamed — create your own folder to name it.' });
    const name = String(b.name || '').trim().slice(0, 30);
    if (!name) return send(res, 400, { ok: false, error: 'Please write a name for the folder.' });
    f.name = name; save();
    return send(res, 200, { ok: true, folder: f });
  }
  if (p === '/api/folder/delete' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can delete folders.' });
    const f = db.folders.find(x => x.id === b.folderId);
    if (!f) return send(res, 404, { ok: false, error: 'That folder does not exist.' });
    if (f.builtin) return send(res, 400, { ok: false, error: 'The ready-made folders cannot be deleted.' });
    db.playlist.forEach(s => { if (s.folderId === f.id) s.folderId = 'general'; }); // songs are never lost — back to General
    db.folders = db.folders.filter(x => x.id !== f.id);
    save();
    return send(res, 200, { ok: true });
  }
  // ----- DJ folder reorder: owner moves a folder one step up or down. The
  // array order IS the display order (folder list + "Folder for new songs"
  // picker). Playback is untouched — folders only organize.
  if (p === '/api/folder/reorder' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can move folders.' });
    const i = db.folders.findIndex(x => x.id === b.folderId);
    if (i < 0) return send(res, 404, { ok: false, error: 'That folder does not exist.' });
    const j = b.direction === 'up' ? i - 1 : b.direction === 'down' ? i + 1 : -1;
    if (j < 0 || j >= db.folders.length) return send(res, 400, { ok: false, error: 'That folder is already at the end.' });
    const tmp = db.folders[i]; db.folders[i] = db.folders[j]; db.folders[j] = tmp;
    save();
    return send(res, 200, { ok: true, folders: db.folders });
  }
  if (p === '/api/song/move' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner (DJ) can move songs.' });
    const s = db.playlist.find(x => x.id === b.songId);
    if (!s) return send(res, 404, { ok: false, error: 'That song does not exist.' });
    s.folderId = validFolderId(b.folderId);
    save();
    return send(res, 200, { ok: true, song: s });
  }
  // ----- Guardados folders: custom folders + moving saved media between them.
  if (p === '/api/inbox/folder/create' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can create folders.' });
    const name = String(b.name || '').trim().slice(0, 30);
    if (!name) return send(res, 400, { ok: false, error: 'Please write a name for the folder.' });
    const folder = { id: uid('gfolder_'), name, kind: 'custom', createdAt: Date.now() };
    db.inboxFolders.push(folder); save();
    return send(res, 200, { ok: true, folder });
  }
  if (p === '/api/inbox/folder/delete' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can delete folders.' });
    const f = db.inboxFolders.find(x => x.id === b.folderId);
    if (!f) return send(res, 404, { ok: false, error: 'That folder does not exist.' });
    if (f.kind !== 'custom') return send(res, 400, { ok: false, error: 'Automatic folders (one per person) cannot be deleted.' });
    db.inbox.forEach(item => { if (item.folderId === f.id) item.folderId = senderFolderOfItem(item).id; }); // back to the sender's folder — media is never deleted
    db.inboxFolders = db.inboxFolders.filter(x => x.id !== f.id);
    save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/inbox/move' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can move saved media.' });
    const item = db.inbox.find(x => x.id === b.itemId);
    if (!item) return send(res, 404, { ok: false, error: 'That photo or video does not exist.' });
    const f = db.inboxFolders.find(x => x.id === b.folderId);
    if (!f) return send(res, 400, { ok: false, error: 'That folder does not exist.' });
    item.folderId = f.id;
    save();
    return send(res, 200, { ok: true, item });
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
    const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    pruneBattles();
    // In the regular chat anyone inside can send a face. During a live video
    // battle (2+ people in it) only the owner can send reactions.
    const battleLive = !!(db.battle && db.battle.participants && db.battle.participants.length >= 2);
    if (battleLive && !s.isOwner) return send(res, 403, { ok: false, error: 'Only the owner can send reactions during a battle.' });
    const emoji = String(b.emoji || '');
    if (!['👏', '❤️', '😊', '🔥', '💋', '😈', '🤡', '🎈', '🎂', '👎', '😴', '🙌', '🏆', '💔', '🫰'].includes(emoji)) return send(res, 400, { ok: false, error: 'Unknown reaction.' });
    const lang = (b.lang === 'es' || b.lang === 'en') ? b.lang : null;
    // target: the session id of the battler the owner tapped — null means the whole chat.
    // Only the owner can target one person's camera (battle only).
    const target = (s.isOwner && typeof b.target === 'string' && db.sessions.some(x => x.id === b.target && x.status === 'approved')) ? b.target : null;
    const r = { id: uid('r_'), emoji, lang, target, by: s.name, createdAt: Date.now() };
    db.reactions.push(r);
    if (db.reactions.length > 50) db.reactions = db.reactions.slice(-50);
    save();
    return send(res, 200, { ok: true, reaction: r });
  }

  // ----- Video battles: invite from the chat, up to 8 people -----
  if (p === '/api/battle/invite' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const to = db.sessions.find(x => x.id === b.to && x.status === 'approved');
    if (!to || to.id === s.id) return send(res, 400, { ok: false, error: 'That person is not inside right now.' });
    pruneBattles();
    if (db.karaoke) return send(res, 400, { ok: false, error: 'Hay karaoke en vivo — espera a que termine para batallar.' });
    const inBattle = db.battle && db.battle.participants.some(x => x.id === s.id);
    const n = db.battle ? db.battle.participants.length : 0;
    if (inBattle && n >= 8) return send(res, 400, { ok: false, error: 'The battle is full (8 people max).' });
    if (!inBattle && n >= 7) return send(res, 400, { ok: false, error: 'The battle is full (8 people max).' });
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
    if (b.accept && db.karaoke) { inv.status = 'declined'; inv.updatedAt = Date.now(); save(); return send(res, 400, { ok: false, error: 'Hay karaoke en vivo — espera a que termine para batallar.' }); }
    inv.status = b.accept ? 'accepted' : 'declined'; inv.updatedAt = Date.now();
    if (b.accept && db.battle) {
      if (db.battle.participants.length >= 8) { inv.status = 'declined'; save(); return send(res, 400, { ok: false, error: 'The battle is full (8 people max).' }); }
      if (!db.battle.participants.some(x => x.id === s.id)) db.battle.participants.push({ id: s.id, name: s.name, isOwner: s.isOwner });
    }
    save(); return send(res, 200, { ok: true, invite: inv, battle: db.battle });
  }
  if (p === '/api/battle/join' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (!db.battle) return send(res, 400, { ok: false, error: 'No battle live right now.' });
    if (db.karaoke) return send(res, 400, { ok: false, error: 'Hay karaoke en vivo — espera a que termine.' });
    if (db.battle.participants.length >= 8) return send(res, 400, { ok: false, error: 'The battle is full (8 people max).' });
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

  // ----- En vivo: the owner broadcasts herself (video + voice) to every
  // guest inside. Guests only watch — they never publish, and there is no
  // button for them. One live at a time; it ends when she taps Terminar,
  // leaves, or her phone goes quiet (see pruneLive). A live never starts
  // while a battle or a private call is going — finish that first.
  if (p === '/api/live/start' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can go live.' });
    if (db.live) return send(res, 200, { ok: true, live: db.live }); // already live (page reloaded) — resume publishing it
    if (db.karaoke) return send(res, 400, { ok: false, error: 'Hay karaoke en vivo — termínalo primero para salir en vivo.' });
    if (db.battle && db.battle.participants && db.battle.participants.length >= 2) return send(res, 400, { ok: false, error: 'Hay una batalla en vivo — termínala primero para salir en vivo.' });
    if (db.privateCall && (db.privateCall.status === 'ringing' || db.privateCall.status === 'active')) return send(res, 400, { ok: false, error: 'Hay una llamada privada — cuelga primero para salir en vivo.' });
    const s = sessionOf(b.token);
    db.live = { id: uid('live_'), ownerId: s.id, startedAt: Date.now() };
    save(); return send(res, 200, { ok: true, live: db.live });
  }
  if (p === '/api/live/end' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can end the live.' });
    db.live = null; save();
    return send(res, 200, { ok: true });
  }

  // ----- Karaoke: one guest sings, everyone inside hears her live -----
  // A guest taps "Quiero cantar" → the owner approves (like a battle
  // invite) → the singer's mic goes live to everyone (audio only, same
  // one-to-many WebRTC pattern as En vivo / the host mic). The song comes
  // from DJ Music: the owner picks a YouTube karaoke video with the lyrics
  // on screen, which guests already see and hear. One singer at a time;
  // the owner or the singer can stop it at any moment.
  if (p === '/api/karaoke/request' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (s.isOwner) return send(res, 400, { ok: false, error: 'The owner does not request the mic — guests sing.' });
    pruneKaraoke();
    const blocked = karaokeBlockedReason();
    if (blocked) return send(res, 400, { ok: false, error: blocked });
    const pending = (db.karaokeInvites || []).find(x => x.status === 'pending');
    if (pending) return send(res, 400, { ok: false, error: 'Alguien ya pidió cantar — espera tu turno.' });
    const ownerId = db.owner ? db.owner.sessionId : null;
    if (!ownerId) return send(res, 400, { ok: false, error: 'Lady Spice is not inside right now.' });
    const inv = { id: uid('kinv_'), from: s.id, fromName: s.name, to: ownerId, status: 'pending', createdAt: Date.now(), updatedAt: Date.now() };
    db.karaokeInvites.push(inv); save();
    return send(res, 200, { ok: true, invite: inv });
  }
  if (p === '/api/karaoke/respond' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can approve karaoke.' });
    pruneKaraoke();
    const inv = (db.karaokeInvites || []).find(x => x.id === b.inviteId && x.to === s.id && x.status === 'pending');
    if (!inv) return send(res, 404, { ok: false, error: 'That request is gone.' });
    if (!b.accept) { inv.status = 'declined'; inv.updatedAt = Date.now(); save(); return send(res, 200, { ok: true, invite: inv, declined: true }); }
    const blocked = karaokeBlockedReason();
    if (blocked) { inv.status = 'declined'; inv.updatedAt = Date.now(); save(); return send(res, 400, { ok: false, error: blocked }); }
    const singer = db.sessions.find(x => x.id === inv.from && x.status === 'approved');
    if (!singer) { inv.status = 'declined'; inv.updatedAt = Date.now(); save(); return send(res, 400, { ok: false, error: 'That person is not inside anymore.' }); }
    inv.status = 'accepted'; inv.updatedAt = Date.now();
    db.karaoke = { id: uid('kara_'), singerId: singer.id, singerName: singer.name, startedAt: Date.now() };
    save(); return send(res, 200, { ok: true, invite: inv, karaoke: db.karaoke });
  }
  if (p === '/api/karaoke/end' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (!db.karaoke) return send(res, 200, { ok: true });
    if (!s.isOwner && db.karaoke.singerId !== s.id) return send(res, 403, { ok: false, error: 'Only the singer or the owner can stop the karaoke.' });
    db.karaoke = null; save();
    return send(res, 200, { ok: true });
  }

  // ----- Juegos: invite a companion, play versus — solo needs no server -----
  // Invites work exactly like battle invites (pending 90s, then gone;
  // declined/accepted linger 15s so the inviter sees it). Accepting starts
  // the versus game: misiones runs 45s from acceptance, memoria is a shared
  // turn-based board. The server is the scorekeeper — the phones just render.
  function shuffleDeck(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }
  if (p === '/api/game/invite' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (b.game !== 'misiones' && b.game !== 'memoria') return send(res, 400, { ok: false, error: 'Unknown game.' });
    const to = db.sessions.find(x => x.id === b.to && x.status === 'approved');
    if (!to || to.id === s.id) return send(res, 400, { ok: false, error: 'That person is not inside right now.' });
    pruneGames();
    const busy = db.games.find(g => g.status === 'playing' && g.players.some(x => x.id === s.id));
    if (busy) return send(res, 400, { ok: false, error: 'Ya estás en un juego — termínalo primero.' });
    const busyTo = db.games.find(g => g.status === 'playing' && g.players.some(x => x.id === to.id));
    if (busyTo) return send(res, 400, { ok: false, error: 'Esa persona ya está en un juego.' });
    const inv = { id: uid('ginv_'), game: b.game, from: s.id, fromName: s.name, fromOwner: !!s.isOwner, to: to.id, toName: to.name, toOwner: !!to.isOwner, status: 'pending', createdAt: Date.now(), updatedAt: Date.now() };
    db.gameInvites.push(inv); save();
    return send(res, 200, { ok: true, invite: inv });
  }
  if (p === '/api/game/respond' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    pruneGames();
    const inv = db.gameInvites.find(x => x.id === b.inviteId && x.to === s.id && x.status === 'pending');
    if (!inv) return send(res, 404, { ok: false, error: 'That invite is gone.' });
    inv.status = b.accept ? 'accepted' : 'declined'; inv.updatedAt = Date.now();
    let game = null;
    if (b.accept) {
      const inviterOwner = !!(db.owner && db.owner.sessionId === inv.from);
      const players = [{ id: inv.from, name: inv.fromName, isOwner: inviterOwner }, { id: s.id, name: s.name, isOwner: !!s.isOwner }];
      if (inv.game === 'misiones') {
        game = { id: uid('game_'), game: 'misiones', players, status: 'playing', startedAt: Date.now(), duration: MISSIONS_DURATION, scores: {}, winnerId: null, loserId: null, draw: false, finishedAt: null, createdAt: Date.now(), updatedAt: Date.now() };
      } else {
        game = { id: uid('game_'), game: 'memoria', players, status: 'playing', board: shuffleDeck(MEMO_EMOJIS.concat(MEMO_EMOJIS)), matched: {}, flipped: [], flipAt: 0, flipBackAt: 0, turn: inv.from, pairs: {}, winnerId: null, loserId: null, draw: false, finishedAt: null, createdAt: Date.now(), updatedAt: Date.now() };
      }
      db.games.push(game);
    }
    save(); return send(res, 200, { ok: true, invite: inv, game });
  }
  // Misiones versus: each player posts her own chili count (absolute, not a
  // +1 — a lost tap is re-sent on the next tap). The server finishes the
  // game when the 45s run out (see pruneGames) and picks the winner.
  if (p === '/api/game/score' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const g = db.games.find(x => x.id === b.gameId && x.status === 'playing' && x.game === 'misiones' && x.players.some(p => p.id === s.id));
    if (!g) return send(res, 404, { ok: false, error: 'No hay juego de misiones activo.' });
    g.scores[s.id] = Math.max(0, Math.min(999, Number(b.score) || 0));
    g.updatedAt = Date.now(); save();
    return send(res, 200, { ok: true, game: g });
  }
  // Memoria versus: flip one card on your turn. The server checks the turn,
  // the match and the end of the game — the phones only render the board.
  if (p === '/api/game/flip' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const g = db.games.find(x => x.id === b.gameId && x.status === 'playing' && x.game === 'memoria' && x.players.some(p => p.id === s.id));
    if (!g) return send(res, 404, { ok: false, error: 'No hay juego de memoria activo.' });
    const i = Number(b.index);
    if (!Number.isInteger(i) || i < 0 || i > 15) return send(res, 400, { ok: false, error: 'Bad card.' });
    if (g.turn !== s.id) return send(res, 400, { ok: false, error: 'No es tu turno.' });
    if (g.matched[i] || g.flipped.includes(i) || g.flipped.length >= 2) return send(res, 400, { ok: false, error: 'Esa carta no se puede voltear ahora.' });
    g.flipped.push(i);
    if (g.flipped.length === 2) {
      const a = g.flipped[0], c = g.flipped[1];
      if (g.board[a] === g.board[c]) {
        g.matched[a] = s.id; g.matched[c] = s.id;
        g.pairs[s.id] = (g.pairs[s.id] || 0) + 1;
        g.flipped = []; g.flipAt = 0; g.flipBackAt = 0;
        // same player goes again after a match; game ends when all 8 pairs are found
        if (Object.keys(g.matched).length >= 16) finishGame(g);
      } else {
        g.flipAt = Date.now(); g.flipBackAt = Date.now() + 2500; // prune flips them back and passes the turn
      }
    }
    g.updatedAt = Date.now(); save();
    return send(res, 200, { ok: true, game: g });
  }
  // Leave a versus game: quitting is losing — the other player wins and you
  // get the torta. The finished game stays visible for a minute so both
  // phones see the result (and the loser sees her cake).
  if (p === '/api/game/leave' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    const g = db.games.find(x => x.id === b.gameId && x.players.some(p => p.id === s.id));
    if (!g) return send(res, 404, { ok: false, error: 'No hay juego.' });
    if (g.status === 'playing') {
      const other = g.players.find(p => p.id !== s.id);
      g.status = 'finished'; g.draw = false; g.winnerId = other ? other.id : null; g.loserId = s.id; g.finishedAt = Date.now(); g.updatedAt = Date.now(); save();
    }
    return send(res, 200, { ok: true, game: g });
  }

  // ----- Daily phrase (owner picks it, everyone sees it) -----
  if (p === '/api/phrase' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can set the phrase.' });
    db.dailyPhrase = { text: String(b.text || '').slice(0, 140), updatedAt: Date.now() };
    save(); return send(res, 200, { ok: true, dailyPhrase: db.dailyPhrase });
  }

  // ----- Seasonal chat effect (owner picks it, everyone sees it) -----
  if (p === '/api/effect' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can change the effect.' });
    const ok = ['chili', 'primavera', 'verano', 'otono', 'invierno', 'halloween', 'thanksgiving', 'navidad', 'julio', 'anonuevo', 'none', 'leaves', 'snow', 'fireworks'];
    let eff = String(b.effect || '');
    if (eff.indexOf('custom:') === 0) {
      const t = eff.slice(7).trim();
      if (!t || t.length > 12) return send(res, 400, { ok: false, error: 'Write one emoji or a short word (up to 12 characters).' });
      eff = 'custom:' + t;
    } else if (!ok.includes(eff)) return send(res, 400, { ok: false, error: 'Unknown effect.' });
    else eff = normalizeEffect(eff);
    db.effect = eff;
    save(); return send(res, 200, { ok: true, effect: db.effect });
  }

  // ----- Owner settings (Ajustes): tab order + what guests see -----
  if (p === '/api/settings' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can change settings.' });
    const KNOWN = ['chat', 'call', 'people', 'games', 'music', 'invite', 'privados', 'inbox', 'season', 'limpiar'];
    if (Array.isArray(b.tabOrder)) {
      const clean = b.tabOrder.filter(x => KNOWN.includes(x));
      if (clean.length === KNOWN.length && new Set(clean).size === KNOWN.length) db.tabOrder = clean;
    } else if (b.tabOrder === null) db.tabOrder = null;
    if (typeof b.guestSeePeople === 'boolean') db.guestSeePeople = b.guestSeePeople;
    if (typeof b.guestSeeNowPlaying === 'boolean') db.guestSeeNowPlaying = b.guestSeeNowPlaying;
    // disco lights (owner-only in Ajustes): on/off, one color or all colors, blink speed
    if (b.lights && typeof b.lights === 'object') {
      const L = db.lights || { on: true, color: 'multi', speed: 'medio' };
      if (typeof b.lights.on === 'boolean') L.on = b.lights.on;
      if (['multi', 'dorado', 'rosa', 'morado', 'azul', 'verde', 'rojo'].includes(b.lights.color)) L.color = b.lights.color;
      if (['lento', 'medio', 'rapido'].includes(b.lights.speed)) L.speed = b.lights.speed;
      db.lights = L;
    }
    save(); return send(res, 200, { ok: true, tabOrder: db.tabOrder, guestSeePeople: db.guestSeePeople, guestSeeNowPlaying: db.guestSeeNowPlaying, lights: db.lights });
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
  // ----- Private 1:1 call: a guest calls Lady Spice (NOT a battle). One call
  // at a time. The owner answers voice-only by default — her camera stays off
  // until she turns it on. Signalling reuses /api/signal (data.privCall).
  if (p === '/api/call/request' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (s.isOwner) return send(res, 403, { ok: false, error: 'The owner does not call herself.' });
    if (db.privateCall) return send(res, 200, { ok: false, busy: true });
    if (db.karaoke) return send(res, 400, { ok: false, error: 'Hay karaoke en vivo — espera a que termine.' });
    const call = { id: uid('pcall_'), guestId: s.id, guestName: s.name, ownerId: db.owner ? db.owner.sessionId : null, withCamera: !!b.withCamera, status: 'ringing', createdAt: Date.now() };
    db.privateCall = call; save();
    return send(res, 200, { ok: true, call });
  }
  if (p === '/api/call/respond' && req.method === 'POST') {
    const b = await readBody(req);
    if (!isOwner(b.token)) return send(res, 403, { ok: false, error: 'Only the owner can answer a call.' });
    if (!db.privateCall || (b.callId && db.privateCall.id !== b.callId)) return send(res, 404, { ok: false, error: 'No incoming call.' });
    if (!b.accept) { db.privateCall = null; save(); return send(res, 200, { ok: true, declined: true }); }
    db.privateCall.status = 'active'; save();
    return send(res, 200, { ok: true, call: db.privateCall });
  }
  if (p === '/api/call/end' && req.method === 'POST') {
    const b = await readBody(req); const s = sessionOf(b.token);
    if (!s || s.status !== 'approved') return send(res, 403, { ok: false, error: 'Not approved.' });
    if (!db.privateCall || (b.callId && db.privateCall.id !== b.callId)) return send(res, 404, { ok: false, error: 'No call to end.' });
    if (!s.isOwner && db.privateCall.guestId !== s.id) return send(res, 403, { ok: false, error: 'That is not your call.' });
    db.privateCall = null; save();
    return send(res, 200, { ok: true });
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
