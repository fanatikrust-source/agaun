const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { WebSocketServer } = require('ws');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.MOMY_DATA_DIR ? path.resolve(process.env.MOMY_DATA_DIR) : path.join(ROOT, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
const AVATARS_DIR = path.join(DATA_DIR, 'avatars');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const DEFAULT_PORT = Number(process.env.MOMY_PORT || 8765);
const SESSION_COOKIE = 'mc_token';
const SESSION_DAYS = 365;

fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(AVATARS_DIR, { recursive: true });

const emptyDb = () => ({
  users: {},
  friends: {},
  groups: {},
  gameInvites: {},
  messages: [],
  files: {},
  sessions: {},
  seq: { user: 0, message: 0, group: 0, invite: 0 }
});

let db = emptyDb();
let saveTimer = null;
let dirty = false;

function loadDb() {
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    db = Object.assign(emptyDb(), parsed);
    db.seq = Object.assign({ user: 0, message: 0, group: 0, invite: 0 }, db.seq);
  } catch {
    db = emptyDb();
  }
}

function saveNow() {
  if (!dirty) return;
  dirty = false;
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_PATH);
}

function save() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { saveNow(); } catch (e) { console.error('save failed', e); }
  }, 150);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, user) {
  const expected = Buffer.from(user.passHash, 'hex');
  const actual = Buffer.from(hashPassword(password, user.salt), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { userId, createdAt: Date.now() };
  save();
  return token;
}

function userByToken(token) {
  if (!token) return null;
  const session = db.sessions[token];
  if (!session) return null;
  if (Date.now() - session.createdAt > SESSION_DAYS * 86400000) {
    delete db.sessions[token];
    save();
    return null;
  }
  return db.users[session.userId] || null;
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function tokenFromRequest(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return parseCookies(req.headers.cookie || '')[SESSION_COOKIE] || null;
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    bio: user.bio || '',
    avatar: user.avatar || null,
    status: user.status || 'online',
    game: user.game || null,
    createdAt: user.createdAt
  };
}

function selfView(user) {
  return Object.assign(publicUser(user), {
    theme: user.theme || 'midnight',
    shareActivity: user.shareActivity !== false
  });
}

function friendKey(a, b) {
  const x = Number(a), y = Number(b);
  return x < y ? `${x}:${y}` : `${y}:${x}`;
}

function getFriend(a, b) {
  return db.friends[friendKey(a, b)] || null;
}

function isFriend(a, b) {
  const f = getFriend(a, b);
  return !!f && f.status === 'accepted';
}

function friendIdsOf(userId) {
  const ids = [];
  for (const f of Object.values(db.friends)) {
    if (f.status !== 'accepted') continue;
    if (f.a === userId) ids.push(f.b);
    else if (f.b === userId) ids.push(f.a);
  }
  return ids;
}

function unreadCount(me, other) {
  let n = 0;
  for (const m of db.messages) {
    if (m.recipient === me && m.sender === other && !m.readAt && !m.deletedAt) n++;
  }
  return n;
}

function findUserByName(username) {
  const name = String(username || '').trim().toLowerCase();
  if (!name) return null;
  return Object.values(db.users).find(u => u.usernameLower === name) || null;
}

function fileMeta(fileId) {
  const f = db.files[fileId];
  if (!f) return null;
  return { id: f.id, name: f.name, mime: f.mime, size: f.size };
}

function messageView(m) {
  return {
    id: m.id,
    sender: m.sender,
    recipient: m.recipient,
    groupId: m.groupId || null,
    chatType: m.groupId ? 'group' : 'dm',
    senderName: (db.users[m.sender] && db.users[m.sender].displayName) || '',
    body: m.body,
    kind: m.kind,
    file: m.fileId ? fileMeta(m.fileId) : null,
    createdAt: m.createdAt,
    readAt: m.readAt || null,
    editedAt: m.editedAt || null,
    deleted: !!m.deletedAt
  };
}

function friendView(me, otherId, friendship) {
  const u = publicUser(db.users[otherId]);
  if (!u) return null;
  const other = db.users[otherId];
  return Object.assign(u, {
    friendshipId: friendship.id,
    online: isOnline(otherId),
    lastSeen: other.lastSeen || null,
    activity: other.shareActivity === false ? null : (other.activity || null),
    unread: unreadCount(me, otherId)
  });
}

function friendsPayload(me) {
  const friends = [];
  const incoming = [];
  const outgoing = [];
  for (const f of Object.values(db.friends)) {
    if (f.a !== me && f.b !== me) continue;
    const otherId = f.a === me ? f.b : f.a;
    if (!db.users[otherId]) continue;
    if (f.status === 'accepted') {
      const view = friendView(me, otherId, f);
      if (view) friends.push(view);
    } else if (f.requestedBy === me) {
      outgoing.push({ friendshipId: f.id, user: publicUser(db.users[otherId]) });
    } else {
      incoming.push({ friendshipId: f.id, user: publicUser(db.users[otherId]) });
    }
  }
  friends.sort((a, b) => (a.displayName || a.username).localeCompare(b.displayName || b.username, 'ru'));
  return { friends, incoming, outgoing };
}

/* ---------- groups and game lobbies ---------- */

function groupById(id) {
  return db.groups[id] || null;
}

function isGroupMember(group, userId) {
  return !!group && group.members.includes(userId);
}

function groupMembers(group) {
  return group.members.map(id => {
    const view = publicUser(db.users[id]);
    return view ? Object.assign(view, { online: isOnline(id) }) : null;
  }).filter(Boolean);
}

function groupUnread(me, group) {
  const since = (group.reads && group.reads[me]) || 0;
  let n = 0;
  for (const m of db.messages) {
    if (m.groupId === group.id && m.sender !== me && !m.deletedAt && m.createdAt > since) n++;
  }
  return n;
}

function groupLastMessage(group) {
  for (let i = db.messages.length - 1; i >= 0; i--) {
    const m = db.messages[i];
    if (m.groupId !== group.id) continue;
    return {
      id: m.id,
      sender: m.sender,
      senderName: (db.users[m.sender] && db.users[m.sender].displayName) || '',
      body: m.deletedAt ? '' : m.body,
      kind: m.deletedAt ? 'text' : m.kind,
      deleted: !!m.deletedAt,
      createdAt: m.createdAt
    };
  }
  return null;
}

function groupView(me, group) {
  return {
    id: group.id,
    name: group.name,
    kind: group.kind,
    game: group.game || null,
    createdBy: group.createdBy,
    createdAt: group.createdAt,
    members: groupMembers(group),
    online: group.members.filter(id => isOnline(id)).length,
    unread: groupUnread(me, group),
    last: groupLastMessage(group)
  };
}

function groupsPayload(me) {
  const groups = Object.values(db.groups)
    .filter(group => group.members.includes(me))
    .map(group => groupView(me, group));
  groups.sort((a, b) => {
    const at = (a.last && a.last.createdAt) || a.createdAt;
    const bt = (b.last && b.last.createdAt) || b.createdAt;
    return bt - at;
  });
  return { groups };
}

function groupNotify(group, obj) {
  for (const id of group.members) sendTo(id, obj);
}

function inviteView(invite) {
  return {
    id: invite.id,
    from: publicUser(db.users[invite.from]),
    to: invite.to,
    groupId: invite.groupId,
    game: invite.game,
    status: invite.status,
    createdAt: invite.createdAt
  };
}

function pendingInvitesFor(userId) {
  return Object.values(db.gameInvites)
    .filter(invite => invite.to === userId && invite.status === 'pending')
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(inviteView);
}

function activeGameGroup(userId) {
  const user = db.users[userId];
  const gid = user && user.game && user.game.groupId;
  const group = gid ? db.groups[gid] : null;
  return group && group.kind === 'game' && group.members.includes(userId) ? group : null;
}

function cancelInvitesFor(groupId) {
  for (const [id, invite] of Object.entries(db.gameInvites)) {
    if (invite.groupId === groupId && invite.status === 'pending') delete db.gameInvites[id];
  }
}

function announceGame(userId) {
  const user = db.users[userId];
  if (user) notifyFriends(userId, { type: 'profile', user: publicUser(user) });
}

function clearGame(userId, groupId) {
  const user = db.users[userId];
  if (!user || !user.game) return;
  if (groupId && user.game.groupId !== groupId) return;
  user.game = null;
  announceGame(userId);
}

const conns = new Map();

function isOnline(userId) {
  const set = conns.get(userId);
  return !!set && set.size > 0;
}

function wsSend(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function sendTo(userId, obj) {
  const set = conns.get(userId);
  if (!set) return;
  for (const ws of set) wsSend(ws, obj);
}

function broadcast(obj, exceptUserId = null) {
  for (const [uid, set] of conns) {
    if (uid === exceptUserId) continue;
    for (const ws of set) wsSend(ws, obj);
  }
}

function notifyFriends(userId, obj) {
  for (const id of friendIdsOf(userId)) sendTo(id, obj);
}

function setOnline(userId, online) {
  if (online) {
    if (!isOnline(userId)) broadcast({ type: 'presence', userId, online: true }, userId);
  } else {
    const user = db.users[userId];
    if (user) { user.lastSeen = Date.now(); save(); }
    broadcast({ type: 'presence', userId, online: false }, userId);
  }
}

function contentDisposition(name, mime) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name);
  const kind = mime && (mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/')) ? 'inline' : 'attachment';
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function json(res, code, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, extraHeaders));
  res.end(body);
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new Error('Слишком большой запрос')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('Некорректный JSON')); }
    });
    req.on('error', reject);
  });
}

function sessionHeaders(token) {
  return {
    'Set-Cookie': `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`
  };
}

async function handleHttp(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(url.pathname);

  if (p === '/api/health') return json(res, 200, { ok: true, name: 'Momy Chat' });

  if ((req.method === 'GET' || req.method === 'HEAD') && (p === '/download' || p === '/site')) {
    const page = path.join(PUBLIC_DIR, 'download.html');
    let stat;
    try { stat = fs.statSync(page); } catch { return json(res, 404, { error: 'Страница не найдена' }); }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache'
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(page).pipe(res);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && p === '/download/file') {
    const archive = path.join(ROOT, 'dist', 'MomyChat-portable.zip');
    let stat;
    try { stat = fs.statSync(archive); } catch { return json(res, 404, { error: 'Сборка ещё не готова' }); }
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': stat.size,
      'Content-Disposition': 'attachment; filename="MomyChat-portable.zip"',
      'Cache-Control': 'no-store'
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(archive).pipe(res);
    return;
  }

  if (req.method === 'POST' && p === '/api/register') {
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim();
    if (!/^[a-zA-Z0-9_.]{3,20}$/.test(username)) {
      return json(res, 400, { error: 'Логин: 3–20 символов, латиница, цифры, точка или _' });
    }
    if (!body.password || String(body.password).length < 6) {
      return json(res, 400, { error: 'Пароль должен быть не короче 6 символов' });
    }
    if (findUserByName(username)) return json(res, 409, { error: 'Этот логин уже занят' });
    const salt = crypto.randomBytes(16).toString('hex');
    const id = ++db.seq.user;
    const now = Date.now();
    db.users[id] = {
      id,
      username,
      usernameLower: username.toLowerCase(),
      salt,
      passHash: hashPassword(String(body.password), salt),
      displayName: String(body.displayName || username).trim().slice(0, 40) || username,
      bio: '',
      avatar: null,
      status: 'online',
      theme: 'midnight',
      shareActivity: true,
      activity: null,
      createdAt: now,
      lastSeen: now
    };
    save();
    const token = createSession(id);
    return json(res, 200, { user: selfView(db.users[id]) }, sessionHeaders(token));
  }

  if (req.method === 'POST' && p === '/api/login') {
    const body = await readJsonBody(req);
    const user = findUserByName(body.username);
    if (!user || !verifyPassword(String(body.password || ''), user)) {
      return json(res, 401, { error: 'Неверный логин или пароль' });
    }
    const token = createSession(user.id);
    return json(res, 200, { user: selfView(user) }, sessionHeaders(token));
  }

  if (req.method === 'POST' && p === '/api/logout') {
    const token = tokenFromRequest(req);
    if (token && db.sessions[token]) { delete db.sessions[token]; save(); }
    return json(res, 200, { ok: true }, {
      'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
    });
  }

  const user = userByToken(tokenFromRequest(req));

  if (p === '/api/me') {
    if (!user) return json(res, 401, { error: 'Не авторизован' });
    return json(res, 200, { user: selfView(user) });
  }

  if (req.method === 'POST' && p === '/api/upload') {
    if (!user) return json(res, 401, { error: 'Не авторизован' });
    let name = 'file';
    try { name = decodeURIComponent(req.headers['x-file-name'] || 'file'); } catch {}
    name = path.basename(String(name)).slice(0, 180) || 'file';
    const mime = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 120);
    const id = crypto.randomUUID();
    const dest = path.join(FILES_DIR, id);
    try {
      await pipeline(req, fs.createWriteStream(dest));
      const stat = await fsp.stat(dest);
      db.files[id] = { id, owner: user.id, name, mime, size: stat.size, createdAt: Date.now() };
      save();
      return json(res, 200, { file: fileMeta(id) });
    } catch (e) {
      try { await fsp.unlink(dest); } catch {}
      return json(res, 500, { error: 'Не удалось загрузить файл' });
    }
  }

  if (req.method === 'POST' && p === '/api/avatar') {
    if (!user) return json(res, 401, { error: 'Не авторизован' });
    const mime = String(req.headers['content-type'] || '');
    const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
    const ext = extMap[mime];
    if (!ext) return json(res, 400, { error: 'Поддерживаются PNG, JPG, WEBP и GIF' });
    const fileName = `${user.id}-${Date.now()}.${ext}`;
    const dest = path.join(AVATARS_DIR, fileName);
    let size = 0;
    const limiter = new (require('stream').Transform)({
      transform(chunk, enc, cb) {
        size += chunk.length;
        if (size > 10 * 1024 * 1024) return cb(new Error('too large'));
        cb(null, chunk);
      }
    });
    try {
      await pipeline(req, limiter, fs.createWriteStream(dest));
      const old = user.avatar;
      user.avatar = fileName;
      save();
      if (old) fsp.unlink(path.join(AVATARS_DIR, old)).catch(() => {});
      const view = publicUser(user);
      notifyFriends(user.id, { type: 'profile', user: view });
      return json(res, 200, { avatar: fileName, url: `/api/avatar/${user.id}?v=${Date.now()}` });
    } catch {
      try { await fsp.unlink(dest); } catch {}
      return json(res, 400, { error: 'Аватар слишком большой (макс. 10 МБ)' });
    }
  }

  if (req.method === 'GET' && p.startsWith('/api/file/')) {
    if (!user) return json(res, 401, { error: 'Не авторизован' });
    const id = p.slice('/api/file/'.length);
    const meta = db.files[id];
    if (!meta) return json(res, 404, { error: 'Файл не найден' });
    const filePath = path.join(FILES_DIR, id);
    if (!fs.existsSync(filePath)) return json(res, 404, { error: 'Файл удалён' });
    const stat = await fsp.stat(filePath);
    const headers = {
      'Content-Type': meta.mime || 'application/octet-stream',
      'Content-Disposition': contentDisposition(meta.name, meta.mime),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes'
    };

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (match) {
        let start = match[1] ? Number(match[1]) : 0;
        let end = match[2] ? Number(match[2]) : stat.size - 1;
        if (!match[1] && match[2]) {
          start = Math.max(0, stat.size - Number(match[2]));
          end = stat.size - 1;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= stat.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          return res.end();
        }
        end = Math.min(end, stat.size - 1);
        res.writeHead(206, Object.assign(headers, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1
        }));
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }
    }

    res.writeHead(200, Object.assign(headers, { 'Content-Length': stat.size }));
    return fs.createReadStream(filePath).pipe(res);
  }

  if (req.method === 'GET' && p.startsWith('/api/avatar/')) {
    if (!user) return json(res, 401, { error: 'Не авторизован' });
    const id = Number(p.slice('/api/avatar/'.length).split('/')[0]);
    const target = db.users[id];
    if (!target || !target.avatar) return json(res, 404, { error: 'Нет аватара' });
    const filePath = path.join(AVATARS_DIR, target.avatar);
    if (!fs.existsSync(filePath)) return json(res, 404, { error: 'Нет аватара' });
    const ext = path.extname(target.avatar).slice(1);
    const type = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[ext] || 'application/octet-stream';
    const stat = await fsp.stat(filePath);
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': stat.size,
      'Cache-Control': 'private, max-age=86400'
    });
    return fs.createReadStream(filePath).pipe(res);
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res, p);
  }

  return json(res, 405, { error: 'Метод не поддерживается' });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp'
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const full = path.resolve(PUBLIC_DIR, rel);
  if (!full.startsWith(path.resolve(PUBLIC_DIR))) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(full, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(full).pipe(res);
  });
}

function fail(message) {
  const err = new Error(message);
  err.userFacing = true;
  throw err;
}

function handleWsMessage(ws, user, msg) {
  const me = user.id;

  switch (msg.type) {
    case 'friends.list':
      return friendsPayload(me);

    case 'users.search': {
      const q = String(msg.q || '').trim().toLowerCase();
      if (!q) return { users: [] };
      const out = [];
      for (const u of Object.values(db.users)) {
        if (u.id === me) continue;
        const hit = u.usernameLower.startsWith(q) || (u.displayName || '').toLowerCase().includes(q);
        if (!hit) continue;
        const f = getFriend(me, u.id);
        let relation = 'none';
        if (f) {
          if (f.status === 'accepted') relation = 'friend';
          else relation = f.requestedBy === me ? 'outgoing' : 'incoming';
        }
        out.push(Object.assign(publicUser(u), { relation, online: isOnline(u.id) }));
        if (out.length >= 20) break;
      }
      return { users: out };
    }

    case 'friend.request': {
      const target = findUserByName(msg.username);
      if (!target) fail('Пользователь не найден');
      if (target.id === me) fail('Нельзя добавить самого себя');
      const existing = getFriend(me, target.id);
      if (existing) {
        if (existing.status === 'accepted') fail('Этот пользователь уже в друзьях');
        if (existing.requestedBy === me) fail('Заявка уже отправлена');
        existing.status = 'accepted';
        existing.createdAt = existing.createdAt || Date.now();
        save();
        sendTo(target.id, { type: 'friends' });
        sendTo(me, { type: 'friends' });
        return { status: 'accepted' };
      }
      const f = {
        id: crypto.randomUUID(),
        a: Math.min(me, target.id),
        b: Math.max(me, target.id),
        requestedBy: me,
        status: 'pending',
        createdAt: Date.now()
      };
      db.friends[friendKey(me, target.id)] = f;
      save();
      sendTo(target.id, { type: 'friend_request', user: publicUser(user), friendshipId: f.id });
      sendTo(target.id, { type: 'friends' });
      sendTo(me, { type: 'friends' });
      return { status: 'pending' };
    }

    case 'friend.accept': {
      const f = db.friends[friendKey(me, lookupFriendPartner(me, msg.friendshipId))];
      if (!f || f.id !== msg.friendshipId) fail('Заявка не найдена');
      if (f.requestedBy === me) fail('Нельзя принять собственную заявку');
      f.status = 'accepted';
      save();
      sendTo(f.requestedBy, { type: 'friends' });
      sendTo(me, { type: 'friends' });
      return { ok: true };
    }

    case 'friend.decline':
    case 'friend.remove': {
      const f = db.friends[friendKey(me, lookupFriendPartner(me, msg.friendshipId))];
      if (!f || f.id !== msg.friendshipId) fail('Заявка не найдена');
      if (msg.type === 'friend.decline' && f.requestedBy === me) fail('Нельзя отклонить свою заявку');
      const other = f.a === me ? f.b : f.a;
      delete db.friends[friendKey(me, other)];
      save();
      sendTo(other, { type: 'friends' });
      sendTo(me, { type: 'friends' });
      return { ok: true };
    }

    case 'groups.list':
      return groupsPayload(me);

    case 'groups.create': {
      const name = String(msg.name || '').trim().slice(0, 40);
      if (!name) fail('Название группы не может быть пустым');
      const ids = Array.isArray(msg.memberIds)
        ? [...new Set(msg.memberIds.map(Number))].filter(id => id && id !== me)
        : [];
      for (const id of ids) {
        if (!isFriend(me, id)) fail('В группу можно добавлять только друзей');
      }
      const group = {
        id: ++db.seq.group,
        name,
        kind: 'group',
        createdBy: me,
        createdAt: Date.now(),
        members: [me, ...ids].slice(0, 50),
        reads: {},
        game: null
      };
      db.groups[group.id] = group;
      save();
      groupNotify(group, { type: 'groups' });
      return { group: groupView(me, group) };
    }

    case 'groups.invite': {
      const group = groupById(Number(msg.groupId));
      if (!isGroupMember(group, me)) fail('Группа не найдена');
      const ids = Array.isArray(msg.userIds)
        ? [...new Set(msg.userIds.map(Number))].filter(Boolean)
        : [];
      const added = [];
      for (const id of ids) {
        if (group.members.includes(id)) continue;
        if (!isFriend(me, id)) fail('Приглашать можно только друзей');
        group.members.push(id);
        added.push(id);
      }
      if (!added.length) fail('Некого приглашать');
      save();
      groupNotify(group, { type: 'groups' });
      return { group: groupView(me, group) };
    }

    case 'groups.leave': {
      const group = groupById(Number(msg.groupId));
      if (!isGroupMember(group, me)) fail('Группа не найдена');
      const gid = group.id;
      const members = group.members.slice();
      if (group.kind === 'game' && group.game && group.game.hostId === me) {
        cancelInvitesFor(gid);
        for (const id of members) clearGame(id, gid);
        delete db.groups[gid];
        save();
        for (const id of members) sendTo(id, { type: 'groups' });
      } else {
        group.members = group.members.filter(id => id !== me);
        clearGame(me, gid);
        if (!group.members.length) delete db.groups[gid];
        save();
        if (db.groups[gid]) groupNotify(group, { type: 'groups' });
        sendTo(me, { type: 'groups' });
      }
      return { ok: true };
    }

    case 'groups.history': {
      const group = groupById(Number(msg.groupId));
      if (!isGroupMember(group, me)) fail('Группа не найдена');
      let list = db.messages.filter(m => m.groupId === group.id);
      if (msg.before) list = list.filter(m => m.id < Number(msg.before));
      const limit = Math.min(Math.max(Number(msg.limit) || 40, 1), 100);
      list = list.slice(-limit);
      return { messages: list.map(messageView), hasMore: list.length === limit };
    }

    case 'groups.read': {
      const group = groupById(Number(msg.groupId));
      if (!isGroupMember(group, me)) fail('Группа не найдена');
      group.reads = group.reads || {};
      group.reads[me] = Date.now();
      save();
      return { unread: 0 };
    }

    case 'invites.list':
      return { invites: pendingInvitesFor(me) };

    case 'game.invite': {
      const to = Number(msg.to);
      if (!isFriend(me, to)) fail('Пользователь не в друзьях');
      const gameName = String(msg.game || '').trim().slice(0, 40);
      if (!gameName) fail('Укажи название игры');
      let group = activeGameGroup(me);
      if (group && group.game.name !== gameName) {
        const oldMembers = group.members.slice();
        if (group.game.hostId === me) {
          cancelInvitesFor(group.id);
          for (const id of oldMembers) clearGame(id, group.id);
          delete db.groups[group.id];
          for (const id of oldMembers) sendTo(id, { type: 'groups' });
        }
        group = null;
      }
      if (!group) {
        group = {
          id: ++db.seq.group,
          name: gameName,
          kind: 'game',
          createdBy: me,
          createdAt: Date.now(),
          members: [me],
          reads: {},
          game: { name: gameName, hostId: me, startedAt: Date.now() }
        };
        db.groups[group.id] = group;
      }
      if (group.members.includes(to)) fail('Пользователь уже в этом лобби');
      user.game = { name: gameName, groupId: group.id, since: Date.now() };
      let invite = Object.values(db.gameInvites).find(x =>
        x.groupId === group.id && x.to === to && x.status === 'pending'
      );
      if (invite) {
        invite.game = gameName;
        invite.createdAt = Date.now();
      } else {
        invite = {
          id: ++db.seq.invite,
          from: me,
          to,
          groupId: group.id,
          game: gameName,
          status: 'pending',
          createdAt: Date.now()
        };
        db.gameInvites[invite.id] = invite;
      }
      save();
      sendTo(to, { type: 'game_invite', invite: inviteView(invite) });
      sendTo(me, { type: 'groups' });
      announceGame(me);
      return { invite: inviteView(invite), group: groupView(me, group) };
    }

    case 'game.respond': {
      const invite = db.gameInvites[Number(msg.inviteId)];
      if (!invite || invite.to !== me) fail('Приглашение не найдено');
      if (invite.status !== 'pending') fail('Приглашение уже обработано');
      const group = groupById(invite.groupId);
      if (!group) {
        invite.status = 'declined';
        save();
        fail('Лобби больше не существует');
      }
      if (msg.accept) {
        if (!group.members.includes(me)) group.members.push(me);
        group.reads = group.reads || {};
        group.reads[me] = Date.now();
        invite.status = 'accepted';
        user.game = { name: group.game.name, groupId: group.id, since: Date.now() };
        save();
        groupNotify(group, { type: 'groups' });
        sendTo(invite.from, { type: 'game_joined', invite: inviteView(invite) });
        announceGame(me);
        return { ok: true, group: groupView(me, group), invite: inviteView(invite) };
      }
      invite.status = 'declined';
      save();
      sendTo(invite.from, { type: 'game_declined', invite: inviteView(invite) });
      return { ok: true };
    }

    case 'messages.history': {
      const other = Number(msg.withUser);
      if (!isFriend(me, other)) fail('Пользователь не в друзьях');
      let list = db.messages.filter(m =>
        !m.groupId && ((m.sender === me && m.recipient === other) || (m.sender === other && m.recipient === me))
      );
      if (msg.before) list = list.filter(m => m.id < Number(msg.before));
      const limit = Math.min(Math.max(Number(msg.limit) || 40, 1), 100);
      list = list.slice(-limit);
      return { messages: list.map(messageView), hasMore: list.length === limit };
    }

    case 'messages.send': {
      const group = msg.groupId ? groupById(Number(msg.groupId)) : null;
      if (msg.groupId && !isGroupMember(group, me)) fail('Группа не найдена');
      const to = group ? null : Number(msg.to);
      if (!group && !isFriend(me, to)) fail('Пользователь не в друзьях');
      const kind = ['text', 'image', 'file'].includes(msg.kind) ? msg.kind : 'text';
      const body = String(msg.body || '').slice(0, 8000);
      let fileId = null;
      if (kind !== 'text') {
        const file = db.files[msg.fileId];
        if (!file || file.owner !== me) fail('Файл не найден');
        if (kind === 'image' && !String(file.mime).startsWith('image/')) fail('Это не изображение');
        fileId = file.id;
      } else if (!body.trim()) {
        fail('Пустое сообщение');
      }
      const m = {
        id: ++db.seq.message,
        sender: me,
        recipient: to,
        groupId: group ? group.id : null,
        body,
        kind,
        fileId,
        createdAt: Date.now(),
        readAt: null
      };
      db.messages.push(m);
      save();
      const view = messageView(m);
      if (group) {
        for (const id of group.members) {
          sendTo(id, { type: 'message', message: view, clientId: id === me ? (msg.clientId || null) : null });
        }
        groupNotify(group, { type: 'groups' });
      } else {
        sendTo(to, { type: 'message', message: view });
        sendTo(me, { type: 'message', message: view, clientId: msg.clientId || null });
      }
      return { message: view };
    }

    case 'messages.edit': {
      const id = Number(msg.messageId !== undefined ? msg.messageId : msg.id);
      const m = db.messages.find(x => x.id === id);
      if (!m) fail('Сообщение не найдено');
      if (m.sender !== me) fail('Редактировать можно только свои сообщения');
      if (m.deletedAt) fail('Сообщение удалено');
      if (m.kind !== 'text') fail('Редактировать можно только текст');
      const body = String(msg.body || '').slice(0, 8000).replace(/\s+$/g, '');
      if (!body.trim()) fail('Сообщение не может быть пустым');
      m.body = body;
      m.editedAt = Date.now();
      save();
      const view = messageView(m);
      if (m.groupId) {
        const group = groupById(m.groupId);
        if (group) {
          groupNotify(group, { type: 'message_edit', message: view });
          groupNotify(group, { type: 'groups' });
        }
      } else {
        sendTo(m.sender, { type: 'message_edit', message: view });
        sendTo(m.recipient, { type: 'message_edit', message: view });
      }
      return { message: view };
    }

    case 'messages.delete': {
      const id = Number(msg.messageId !== undefined ? msg.messageId : msg.id);
      const m = db.messages.find(x => x.id === id);
      if (!m) fail('Сообщение не найдено');
      if (m.sender !== me) fail('Удалять можно только свои сообщения');
      if (m.deletedAt) return { ok: true };
      m.deletedAt = Date.now();
      m.body = '';
      m.kind = 'text';
      m.fileId = null;
      save();
      if (m.groupId) {
        const group = groupById(m.groupId);
        if (group) {
          groupNotify(group, { type: 'message_delete', id: m.id });
          groupNotify(group, { type: 'groups' });
        }
      } else {
        sendTo(m.sender, { type: 'message_delete', id: m.id });
        sendTo(m.recipient, { type: 'message_delete', id: m.id });
      }
      return { ok: true };
    }

    case 'messages.read': {
      if (msg.groupId) {
        const group = groupById(Number(msg.groupId));
        if (!isGroupMember(group, me)) return { ok: true };
        group.reads = group.reads || {};
        group.reads[me] = Date.now();
        save();
        return { ok: true };
      }
      const other = Number(msg.withUser);
      if (!isFriend(me, other)) return { ok: true };
      let changed = false;
      for (const m of db.messages) {
        if (m.sender === other && m.recipient === me && !m.readAt) {
          m.readAt = Date.now();
          changed = true;
        }
      }
      if (changed) {
        save();
        sendTo(other, { type: 'read', by: me, at: Date.now() });
      }
      return { ok: true };
    }

    case 'typing': {
      const to = Number(msg.to);
      if (isFriend(me, to)) sendTo(to, { type: 'typing', from: me });
      return { ok: true };
    }

    case 'signal': {
      const to = Number(msg.to);
      if (!isFriend(me, to)) fail('Пользователь не в друзьях');
      if (!msg.data || JSON.stringify(msg.data).length > 64000) fail('Некорректный сигнал');
      sendTo(to, { type: 'signal', from: me, data: msg.data });
      return { ok: true };
    }

    case 'activity.update': {
      if (user.shareActivity === false) return { ok: true };
      const app = String(msg.app || '').slice(0, 40).trim();
      const kind = ['app', 'game', 'browser', 'music'].includes(msg.kind) ? msg.kind : 'app';
      const title = String(msg.title || '').slice(0, 120).trim();
      const prev = user.activity;
      if (prev && prev.app === app && prev.kind === kind && prev.title === title) {
        prev.updatedAt = Date.now();
        return { ok: true };
      }
      user.activity = app ? { app, title, kind, startedAt: Date.now(), updatedAt: Date.now() } : null;
      notifyFriends(me, { type: 'activity', userId: me, activity: user.activity });
      return { ok: true };
    }

    case 'profile.update': {
      if (msg.displayName !== undefined) {
        const name = String(msg.displayName).trim().slice(0, 40);
        if (!name) fail('Имя не может быть пустым');
        user.displayName = name;
      }
      if (msg.bio !== undefined) user.bio = String(msg.bio).slice(0, 200);
      if (msg.status !== undefined) {
        if (!['online', 'idle', 'dnd'].includes(msg.status)) fail('Неизвестный статус');
        user.status = msg.status;
      }
      if (msg.theme !== undefined) {
        if (!['midnight', 'dark', 'light', 'ocean', 'skull'].includes(msg.theme)) fail('Неизвестная тема');
        user.theme = msg.theme;
      }
      if (msg.shareActivity !== undefined) {
        user.shareActivity = !!msg.shareActivity;
        if (!user.shareActivity && user.activity) {
          user.activity = null;
          notifyFriends(me, { type: 'activity', userId: me, activity: null });
        }
      }
      save();
      notifyFriends(me, { type: 'profile', user: publicUser(user) });
      return { user: selfView(user) };
    }

    default:
      fail('Неизвестный запрос');
  }
}

function lookupFriendPartner(me, friendshipId) {
  for (const f of Object.values(db.friends)) {
    if (f.id !== friendshipId) continue;
    if (f.a !== me && f.b !== me) continue;
    return f.a === me ? f.b : f.a;
  }
  return -1;
}

function startServer(port = DEFAULT_PORT) {
  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch(err => {
      if (!res.headersSent) json(res, 500, { error: 'Внутренняя ошибка сервера' });
      console.error(err);
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 20000;

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 512 * 1024 });

  wss.on('connection', (ws, request) => {
    let token = tokenFromRequest(request);
    if (!token) {
      try {
        const url = new URL(request.url, 'http://localhost');
        token = url.searchParams.get('token');
      } catch {}
    }
    const user = userByToken(token);
    if (!user) { ws.close(4001, 'unauthorized'); return; }

    if (!conns.has(user.id)) conns.set(user.id, new Set());
    const first = conns.get(user.id).size === 0;
    conns.get(user.id).add(ws);
    user.lastSeen = Date.now();
    save();
    if (first) setOnline(user.id, true);

    wsSend(ws, { type: 'ready', user: selfView(user) });

    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      try {
        const data = handleWsMessage(ws, user, msg);
        if (msg.id) wsSend(ws, { type: 'result', id: msg.id, ok: true, data });
      } catch (err) {
        if (msg.id) wsSend(ws, { type: 'result', id: msg.id, ok: false, error: err.userFacing ? err.message : 'Ошибка сервера' });
      }
    });

    const cleanup = () => {
        const set = conns.get(user.id);
      if (!set) return;
      set.delete(ws);
      if (set.size === 0) {
        conns.delete(user.id);
        setOnline(user.id, false);
        if (user.activity) {
          user.activity = null;
          notifyFriends(user.id, { type: 'activity', userId: user.id, activity: null });
        }
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      const actual = server.address().port;
      resolve({
        port: actual,
        close: () => new Promise(r => {
          for (const set of conns.values()) for (const ws of set) ws.terminate();
          wss.close();
          server.closeAllConnections?.();
          server.close(() => r());
        })
      });
    });
  });
}

process.on('exit', () => { try { saveNow(); } catch {} });
process.on('SIGINT', () => { saveNow(); process.exit(0); });
process.on('SIGTERM', () => { saveNow(); process.exit(0); });

loadDb();

if (require.main === module) {
  startServer().then(({ port }) => {
    console.log(`Momy Chat server: http://127.0.0.1:${port}`);
  }).catch(err => {
    console.error('Не удалось запустить сервер:', err.message);
    process.exit(1);
  });
}

module.exports = { startServer };
