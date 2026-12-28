// server.js - Phục vụ site tĩnh + API lưu dữ liệu vào MySQL + đăng nhập phía server
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { promisify } = require('util');
const mysql = require('mysql2/promise');

const scrypt = promisify(crypto.scrypt);

const PORT = process.env.PORT || 3000;

// Thông tin kết nối MySQL - lấy từ database bạn tạo trong aaPanel (Databases -> Add database)
const DB_HOST = process.env.DB_HOST || 'localhost';
const DB_PORT = process.env.DB_PORT || 3306;
const DB_USER = process.env.DB_USER || 'calaci_store';
const DB_PASSWORD = process.env.DB_PASSWORD || '';
const DB_NAME = process.env.DB_NAME || 'calaci_store';

// Khi frontend host ở nơi khác (vd. GitHub Pages), khai báo domain được phép gọi API,
// cách nhau bởi dấu phẩy. Để trống/không set = cho phép tất cả (chỉ nên dùng khi test).
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Đặt biến này trong .env để đặt (hoặc khôi phục khi quên) mật khẩu tài khoản "admin"
// mỗi lần server khởi động.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
// Mật khẩu cho tài khoản "user" khi tạo mới lần đầu (chỉ dùng khi database chưa có tài khoản nào).
const USER_PASSWORD = process.env.USER_PASSWORD || '';

const SESSION_DAYS = 30;
const MIN_PASSWORD_LENGTH = 6;
const WEAK_PASSWORDS = ['admin', '123456', '12345678', 'password', '1234', '123456789', 'abc123'];

// ---- Phân quyền dữ liệu key/value ----
// Ai cũng đọc được (trang người dùng cần trước cả khi đăng nhập)
const PUBLIC_READ_KEYS = [
  'tnag_popup_settings',
  'tnag_ui_settings',
  'tnag_plan_cafes',
  'tnag_plan_movies',
  'tnag_plan_thankyou',
  'tnag_dishes',
  'tnag_music'
];
// Chỉ admin đọc được (log hành động, kế hoạch người dùng đã chốt)
const ADMIN_READ_KEYS = PUBLIC_READ_KEYS.concat(['tnag_user_actions', 'tnag_plans']);
// Chỉ admin được ghi đè / xóa
const ADMIN_WRITE_KEYS = ADMIN_READ_KEYS;
// Ghi thêm dòng: log hành động thì ai cũng ghi được (kể cả lần đăng nhập thất bại),
// kế hoạch thì phải đăng nhập.
const APPEND_RULES = {
  tnag_user_actions: { max: 500, needLogin: false },
  tnag_plans: { max: 500, needLogin: true }
};

const pool = mysql.createPool({
  host: DB_HOST,
  port: DB_PORT,
  user: DB_USER,
  password: DB_PASSWORD,
  database: DB_NAME,
  charset: 'utf8mb4',
  waitForConnections: true,
  connectionLimit: 10
});

// ---------------- Mật khẩu & phiên đăng nhập ----------------
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  const actual = await scrypt(String(password), salt, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function randomPassword() {
  return crypto.randomBytes(9).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
}

function isWeakPassword(pw) {
  return String(pw).length < MIN_PASSWORD_LENGTH || WEAK_PASSWORDS.includes(String(pw).toLowerCase());
}

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function newUserId() {
  return 'u_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}

// ---------------- Khởi tạo database ----------------
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kv_store (
      \`key\` VARCHAR(191) PRIMARY KEY,
      value LONGTEXT NOT NULL,
      updated_at DATETIME NOT NULL
    ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // username dùng collation không phân biệt hoa/thường → "Admin" và "admin" coi là trùng
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id VARCHAR(40) PRIMARY KEY,
      username VARCHAR(64) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(10) NOT NULL,
      created_at VARCHAR(20) NOT NULL
    ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash CHAR(64) PRIMARY KEY,
      user_id VARCHAR(40) NOT NULL,
      expires_at DATETIME NOT NULL,
      INDEX idx_sessions_user (user_id)
    ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await pool.query('DELETE FROM sessions WHERE expires_at < NOW()');
  await setupUsers();
}

async function setupUsers() {
  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM users');

  if (n === 0) {
    // Bản cũ lưu tài khoản (mật khẩu chưa mã hóa) trong kv_store key "tnag_users" → chuyển sang bảng users
    const [rows] = await pool.query('SELECT value FROM kv_store WHERE `key` = ?', ['tnag_users']);
    let legacy = [];
    if (rows.length) {
      try { const v = JSON.parse(rows[0].value); if (Array.isArray(v)) legacy = v; } catch (e) {}
    }
    const seen = new Set();
    for (const u of legacy) {
      if (!u || typeof u.username !== 'string' || typeof u.password !== 'string') continue;
      const name = u.username.trim().slice(0, 64);
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      await pool.query(
        'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
        [String(u.id || newUserId()).slice(0, 40), name, await hashPassword(u.password),
          u.role === 'admin' ? 'admin' : 'user', String(u.createdAt || todayStr()).slice(0, 20)]
      );
    }
    if (seen.size) {
      console.log(`[auth] Đã chuyển ${seen.size} tài khoản cũ sang bảng users (mật khẩu đã được mã hóa).`);
    } else {
      // Database mới tinh: tạo admin + user. Không dùng mật khẩu mặc định đoán được.
      const adminPw = ADMIN_PASSWORD || randomPassword();
      const userPw = USER_PASSWORD || randomPassword();
      await pool.query('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
        ['u_admin', 'admin', await hashPassword(adminPw), 'admin', todayStr()]);
      await pool.query('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
        ['u_user', 'user', await hashPassword(userPw), 'user', todayStr()]);
      console.log('[auth] Đã tạo tài khoản ban đầu:');
      console.log(`         admin / ${ADMIN_PASSWORD ? '(mật khẩu trong ADMIN_PASSWORD)' : adminPw}`);
      console.log(`         user  / ${USER_PASSWORD ? '(mật khẩu trong USER_PASSWORD)' : userPw}`);
      if (!ADMIN_PASSWORD || !USER_PASSWORD) console.log('         → Ghi lại mật khẩu trên, có thể đổi trong trang Admin > Quản Lý User.');
    }
  }

  // Bản sao mật khẩu dạng chữ thường không được phép còn trong kv_store
  await pool.query('DELETE FROM kv_store WHERE `key` = ?', ['tnag_users']);

  // ADMIN_PASSWORD: đặt lại mật khẩu cho tài khoản "admin" (tạo nếu chưa có) — dùng khi quên mật khẩu
  if (ADMIN_PASSWORD) {
    const [admins] = await pool.query('SELECT id FROM users WHERE username = ?', ['admin']);
    if (admins.length) {
      await pool.query('UPDATE users SET password_hash = ?, role = ? WHERE id = ?', [await hashPassword(ADMIN_PASSWORD), 'admin', admins[0].id]);
    } else {
      await pool.query('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
        [newUserId(), 'admin', await hashPassword(ADMIN_PASSWORD), 'admin', todayStr()]);
    }
    if (isWeakPassword(ADMIN_PASSWORD)) console.warn('[auth] CẢNH BÁO: ADMIN_PASSWORD quá yếu, hãy đặt mật khẩu dài hơn.');
  }

  // Cảnh báo nếu còn tài khoản dùng mật khẩu dễ đoán
  const [all] = await pool.query('SELECT username, password_hash FROM users');
  for (const u of all) {
    for (const pw of WEAK_PASSWORDS) {
      if (await verifyPassword(pw, u.password_hash)) {
        console.warn(`[auth] CẢNH BÁO: tài khoản "${u.username}" đang dùng mật khẩu dễ đoán — hãy đổi trong trang Admin.`);
        break;
      }
    }
  }
}

// ---------------- App ----------------
const app = express();
// Chạy sau Nginx/aaPanel reverse proxy trên cùng máy → lấy IP thật của người dùng từ X-Forwarded-For
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

app.use(cors({
  origin: ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS : true
}));
// Dữ liệu lưu dạng chuỗi JSON lớn (kho món, log 500 dòng...) — mặc định 100kb của express quá nhỏ.
app.use('/api', express.json({ limit: '5mb' }));

// Express 4 không tự bắt lỗi của hàm async → bọc lại để trả 500 thay vì làm sập server.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// JSON body không hợp lệ -> trả lỗi gọn
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json_body' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Dữ liệu quá lớn' });
  next(err);
});

// Giới hạn số lần gọi theo IP (chống dò mật khẩu / spam log)
function rateLimiter(maxHits, windowMs) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
  }, windowMs).unref();
  return {
    blocked(key) {
      const v = hits.get(key);
      return !!v && Date.now() - v.start <= windowMs && v.count >= maxHits;
    },
    hit(key) {
      const now = Date.now();
      const v = hits.get(key);
      if (!v || now - v.start > windowMs) hits.set(key, { start: now, count: 1 });
      else v.count++;
    },
    reset(key) { hits.delete(key); }
  };
}
const loginFailures = rateLimiter(10, 15 * 60 * 1000); // 10 lần sai / 15 phút / IP
const appendLimiter = rateLimiter(120, 60 * 1000);     // 120 lần ghi log / phút / IP

// Đọc token "Authorization: Bearer ..." → req.user (null nếu chưa đăng nhập)
app.use('/api', wrap(async (req, res, next) => {
  req.user = null;
  req.sessionInvalid = false;
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(req.header('authorization') || '');
  if (!m) return next();
  const [rows] = await pool.query(
    `SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > NOW()`,
    [sha256(m[1])]
  );
  if (rows.length) {
    req.user = rows[0];
    req.tokenHash = sha256(m[1]);
  } else {
    req.sessionInvalid = true;
  }
  next();
}));

function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: req.sessionInvalid ? 'Phiên đăng nhập đã hết hạn, hãy đăng nhập lại' : 'Cần đăng nhập bằng tài khoản admin' });
  }
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Chỉ admin mới được thực hiện' });
  next();
}

// ---------------- Đăng nhập ----------------
app.post('/api/login', wrap(async (req, res) => {
  const ip = req.ip;
  if (loginFailures.blocked(ip)) {
    return res.status(429).json({ error: 'Sai quá nhiều lần, hãy thử lại sau 15 phút' });
  }
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const [rows] = username
    ? await pool.query('SELECT id, username, role, password_hash FROM users WHERE username = ?', [username.slice(0, 64)])
    : [[]];
  const user = rows[0];
  const ok = user ? await verifyPassword(password, user.password_hash) : (await hashPassword('x'), false);
  if (!ok) {
    loginFailures.hit(ip);
    return res.status(401).json({ error: 'Tên đăng nhập hoặc mật khẩu không đúng' });
  }
  loginFailures.reset(ip);
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))',
    [sha256(token), user.id, SESSION_DAYS]
  );
  res.json({
    token,
    user: { id: user.id, username: user.username, role: user.role },
    weakPassword: isWeakPassword(password)
  });
}));

app.post('/api/logout', wrap(async (req, res) => {
  if (req.tokenHash) await pool.query('DELETE FROM sessions WHERE token_hash = ?', [req.tokenHash]);
  res.json({ ok: true });
}));

app.get('/api/me', (req, res) => {
  res.json({ user: req.user, sessionInvalid: req.sessionInvalid });
});

// ---------------- Quản lý tài khoản (admin) ----------------
function validUsername(name) {
  return typeof name === 'string' && name.trim().length >= 1 && name.trim().length <= 64;
}
function passwordError(pw) {
  if (typeof pw !== 'string' || pw.trim().length < MIN_PASSWORD_LENGTH) {
    return `Mật khẩu phải có ít nhất ${MIN_PASSWORD_LENGTH} ký tự`;
  }
  if (pw.length > 200) return 'Mật khẩu quá dài';
  return null;
}

app.get('/api/users', requireAdmin, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT id, username, role, created_at AS createdAt FROM users ORDER BY created_at, username');
  res.json(rows);
}));

app.post('/api/users', requireAdmin, wrap(async (req, res) => {
  const { username, password, role } = req.body || {};
  if (!validUsername(username)) return res.status(400).json({ error: 'Tên đăng nhập không hợp lệ (1–64 ký tự)' });
  const pwErr = passwordError(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const name = username.trim();
  const [dup] = await pool.query('SELECT id FROM users WHERE username = ?', [name]);
  if (dup.length) return res.status(409).json({ error: `Tên đăng nhập "${name}" đã tồn tại!` });
  const user = { id: newUserId(), username: name, role: role === 'admin' ? 'admin' : 'user', createdAt: todayStr() };
  await pool.query('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
    [user.id, user.username, await hashPassword(password.trim()), user.role, user.createdAt]);
  res.json(user);
}));

app.put('/api/users/:id/password', requireAdmin, wrap(async (req, res) => {
  const pwErr = passwordError((req.body || {}).password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const [r] = await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(req.body.password.trim()), req.params.id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
  // Đăng xuất mọi thiết bị đang dùng mật khẩu cũ (trừ phiên admin hiện tại)
  await pool.query('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [req.params.id, req.tokenHash]);
  res.json({ ok: true });
}));

app.put('/api/users-password-all', requireAdmin, wrap(async (req, res) => {
  const pwErr = passwordError((req.body || {}).password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const [r] = await pool.query('UPDATE users SET password_hash = ?', [await hashPassword(req.body.password.trim())]);
  await pool.query('DELETE FROM sessions WHERE token_hash <> ?', [req.tokenHash]);
  res.json({ ok: true, count: r.affectedRows });
}));

app.delete('/api/users/:id', requireAdmin, wrap(async (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'Không thể xóa tài khoản đang đăng nhập!' });
  const [rows] = await pool.query('SELECT role FROM users WHERE id = ?', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
  if (rows[0].role === 'admin') {
    const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
    if (n <= 1) return res.status(400).json({ error: 'Hệ thống phải có ít nhất 1 tài khoản Admin!' });
  }
  await pool.query('DELETE FROM sessions WHERE user_id = ?', [req.params.id]);
  await pool.query('DELETE FROM users WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
}));

// ---------------- Dữ liệu key/value ----------------
function readableKeys(user) {
  return user && user.role === 'admin' ? ADMIN_READ_KEYS : PUBLIC_READ_KEYS;
}

// Dữ liệu được phép xem theo quyền, dùng để hydrate localStorage khi trang tải lên.
// role = quyền server xác nhận; sessionInvalid = token gửi lên đã hết hạn/không hợp lệ.
app.get('/api/kv', wrap(async (req, res) => {
  const keys = readableKeys(req.user);
  const [rows] = await pool.query('SELECT `key`, value FROM kv_store WHERE `key` IN (?)', [keys]);
  const data = {};
  rows.forEach((row) => { data[row.key] = row.value; });
  res.set('Cache-Control', 'no-store');
  res.json({ role: req.user ? req.user.role : null, sessionInvalid: req.sessionInvalid, data });
}));

app.get('/api/kv/:key', wrap(async (req, res) => {
  if (!readableKeys(req.user).includes(req.params.key)) {
    return res.status(req.user ? 403 : 401).json({ error: 'forbidden' });
  }
  const [rows] = await pool.query('SELECT value FROM kv_store WHERE `key` = ?', [req.params.key]);
  if (!rows.length) return res.status(404).json({ error: 'not_found' });
  res.json({ key: req.params.key, value: rows[0].value });
}));

app.put('/api/kv/:key', requireAdmin, wrap(async (req, res) => {
  if (!ADMIN_WRITE_KEYS.includes(req.params.key)) return res.status(400).json({ error: 'unknown_key' });
  const { value } = req.body || {};
  if (typeof value !== 'string') {
    return res.status(400).json({ error: 'value phải là chuỗi (JSON.stringify trước khi gửi)' });
  }
  await pool.query(
    `INSERT INTO kv_store (\`key\`, value, updated_at) VALUES (?, ?, NOW())
     ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
    [req.params.key, value]
  );
  res.json({ ok: true });
}));

// Nối thêm dòng vào một mảng JSON (log hành động, kế hoạch đã chốt) thay vì ghi đè cả mảng,
// để nhiều thiết bị cùng ghi không xóa mất dữ liệu của nhau.
app.post('/api/kv/:key/append', wrap(async (req, res) => {
  const rule = APPEND_RULES[req.params.key];
  if (!rule) return res.status(400).json({ error: 'unknown_key' });
  if (rule.needLogin && !req.user) return res.status(401).json({ error: 'Cần đăng nhập' });
  const isAdmin = req.user && req.user.role === 'admin';
  if (!isAdmin) {
    if (appendLimiter.blocked(req.ip)) return res.status(429).json({ error: 'too_many_requests' });
    appendLimiter.hit(req.ip);
  }
  const { items } = req.body || {};
  if (!Array.isArray(items)) return res.status(400).json({ error: 'items phải là mảng' });
  // Người thường chỉ gửi vài dòng mới mỗi lần; mỗi dòng phải là object nhỏ
  if (!isAdmin && items.length > 50) return res.status(400).json({ error: 'too_many_items' });
  for (const x of items) {
    if (!x || typeof x !== 'object' || Array.isArray(x) || JSON.stringify(x).length > 4000) {
      return res.status(400).json({ error: 'invalid_item' });
    }
  }
  const limit = rule.max;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT value FROM kv_store WHERE `key` = ? FOR UPDATE', [req.params.key]);
    let list = [];
    if (rows.length) {
      try { const v = JSON.parse(rows[0].value); if (Array.isArray(v)) list = v; } catch (e) {}
    }
    const seen = new Set(list.map((x) => JSON.stringify(x)));
    items.forEach((x) => { const k = JSON.stringify(x); if (!seen.has(k)) { seen.add(k); list.push(x); } });
    if (list.length > limit) list = list.slice(list.length - limit);
    await conn.query(
      `INSERT INTO kv_store (\`key\`, value, updated_at) VALUES (?, ?, NOW())
       ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`,
      [req.params.key, JSON.stringify(list)]
    );
    await conn.commit();
    res.json({ ok: true, count: list.length });
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}));

app.delete('/api/kv/:key', requireAdmin, wrap(async (req, res) => {
  if (!ADMIN_WRITE_KEYS.includes(req.params.key)) return res.status(400).json({ error: 'unknown_key' });
  await pool.query('DELETE FROM kv_store WHERE `key` = ?', [req.params.key]);
  res.json({ ok: true });
}));

// ---- Nhạc MP3 (admin tải lên, lưu trên đĩa VPS; danh sách lưu trong kv_store key tnag_music) ----
const MUSIC_DIR = path.join(__dirname, 'uploads', 'music');
fs.mkdirSync(MUSIC_DIR, { recursive: true });

// Body gửi lên là dữ liệu MP3 thô; tên gốc truyền qua query ?name=
app.post('/api/music', requireAdmin, express.raw({ type: '*/*', limit: '25mb' }), (req, res) => {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 4) return res.status(400).json({ error: 'empty_file' });
  const isId3 = buf.slice(0, 3).toString('latin1') === 'ID3';
  const isFrame = buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
  if (!isId3 && !isFrame) return res.status(400).json({ error: 'not_mp3' });
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const file = id + '.mp3';
  fs.writeFileSync(path.join(MUSIC_DIR, file), buf);
  res.json({ ok: true, id, file });
});

app.delete('/api/music/:file', requireAdmin, (req, res) => {
  if (!/^[a-z0-9]+\.mp3$/.test(req.params.file)) return res.status(400).json({ error: 'bad_name' });
  fs.rm(path.join(MUSIC_DIR, req.params.file), { force: true }, () => res.json({ ok: true }));
});

app.use('/uploads/music', express.static(MUSIC_DIR));

// Chỉ phục vụ đúng các file của trang web. KHÔNG mở cả thư mục dự án, vì trong đó có
// .env (mật khẩu MySQL), .git, server.js, node_modules... ai cũng tải được.
const PUBLIC_FILE = /^\/(index\.html|admin\.html|(app|admin|audio|config|hydrate)\.js|(styles|admin)\.css|data\/[a-z0-9_-]+\.js|favicon\.ico)$/i;
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.use((req, res, next) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && PUBLIC_FILE.test(req.path)) {
    return res.sendFile(path.join(__dirname, req.path));
  }
  next();
});

app.use((req, res) => res.status(404).json({ error: 'not_found' }));
// Lỗi không lường trước (vd. MySQL mất kết nối) → trả 500 gọn, server vẫn chạy tiếp
app.use((err, req, res, next) => {
  console.error('[server]', err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'server_error' });
});

initDb()
  .then(() => {
    // Dọn phiên hết hạn mỗi giờ
    setInterval(() => { pool.query('DELETE FROM sessions WHERE expires_at < NOW()').catch(() => {}); }, 3600 * 1000).unref();
    app.listen(PORT, () => {
      console.log(`First Date Ăn Gì đang chạy tại http://localhost:${PORT}`);
      console.log(`MySQL database: ${DB_NAME}@${DB_HOST}:${DB_PORT}`);
    });
  })
  .catch((err) => {
    console.error('Không kết nối được MySQL:', err.message);
    process.exit(1);
  });
