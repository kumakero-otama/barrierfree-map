const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { OAuth2Client } = require("google-auth-library");
const { createDbPool } = require("../db");
const TERMS_VERSION = "2026-08-17";
const PRIVACY_VERSION = "2026-08-17";
const {
  createAccessToken,
  verifyAccessToken,
  extractBearerToken,
  getAccessTokenExpiresInSeconds,
} = require("../auth_token");

const SESSION_COOKIE_NAME = "session";
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days
const MAX_ICON_BYTES = 5 * 1024 * 1024; // 5MB
const USER_ICON_DIR = path.join(__dirname, "..", "..", "uploads", "user_icons");
const GUEST_USERNAME = "Guest";

// Cookie ヘッダーを連想配列へ変換し、セッション Cookie を読みやすくする。
function parseCookies(rawCookieHeader) {
  const cookieHeader = rawCookieHeader || "";
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((acc, part) => {
      const eq = part.indexOf("=");
      if (eq <= 0) {
        return acc;
      }
      const key = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      acc[key] = decodeURIComponent(value);
      return acc;
    }, {});
}

// サーバー側セッション ID を安全な属性付き Cookie 文字列へ変換する。
function createSessionCookie(sessionId, { secure = false, maxAge = SESSION_MAX_AGE_SECONDS } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

// ログアウト時に即失効する Cookie 文字列を組み立てる。
function clearSessionCookie({ secure = false } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

// Google ログイン・ゲストログイン・プロフィール更新をまとめて扱うハンドラを生成する。
function createGoogleAuthHandler({ sendJson, GOOGLE_CLIENT_ID }) {
  const dbResult = createDbPool();
  const pool = dbResult.pool;

  const client = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
  const memoryStore = {
    usersBySub: new Map(),
    sessions: new Map(),
    nextUserId: 1,
  };
  let initialized = false;
  let initPromise = null;

  // 認証イベント記録で共通利用する、HTTP リクエスト由来のメタ情報を抜き出す。
  function getRequestMeta(req) {
    return {
      method: req.method || "",
      path: req.url || "",
      host: (req.headers && req.headers.host) || "",
      origin: (req.headers && req.headers.origin) || "",
      userAgent: (req.headers && req.headers["user-agent"]) || "",
    };
  }

  // 認証系の成功・失敗を構造化ログで残す。
  function logAuthEvent(label, req, details = {}) {
    const meta = getRequestMeta(req);
    const payload = {
      ...meta,
      ...details,
    };
    console.log(`[auth] ${label} ${JSON.stringify(payload)}`);
  }

  // login 系スキーマと最低限の認証テーブルを遅延で初期化する。
  async function ensureSchema() {
    if (!pool) {
      return;
    }
    if (initialized) {
      return;
    }
    if (initPromise) {
      await initPromise;
      return;
    }
    initPromise = (async () => {
      await pool.query("CREATE SCHEMA IF NOT EXISTS login");

      await pool.query(`
        CREATE TABLE IF NOT EXISTS login.users (
          user_id BIGSERIAL PRIMARY KEY,
          username VARCHAR(50),
          icon_url TEXT,
          is_guest BOOLEAN DEFAULT FALSE,
          is_pro BOOLEAN DEFAULT FALSE,
          total_tactile_length NUMERIC(10,3) DEFAULT 0,
          total_road_posts INTEGER DEFAULT 0,
          total_hearts INTEGER DEFAULT 0,
          is_active BOOLEAN DEFAULT TRUE,
          email_verified BOOLEAN DEFAULT FALSE,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          last_login_at TIMESTAMP
        )
      `);

      await pool.query(`
        ALTER TABLE login.users
        ADD COLUMN IF NOT EXISTS is_guest BOOLEAN DEFAULT FALSE
      `);

      await pool.query(`
        ALTER TABLE login.users
        ADD COLUMN IF NOT EXISTS is_pro BOOLEAN DEFAULT FALSE
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS login.user_auth_providers (
          auth_id SERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES login.users(user_id) ON DELETE CASCADE,
          provider VARCHAR(20) NOT NULL CHECK (provider IN ('email','google')),
          provider_user_id TEXT,
          email VARCHAR(255),
          password_hash TEXT,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT chk_uap_fields_by_provider CHECK (
            (provider='email' AND email IS NOT NULL AND password_hash IS NOT NULL AND provider_user_id IS NULL)
            OR
            (provider='google' AND provider_user_id IS NOT NULL AND password_hash IS NULL)
          )
        )
      `);

      await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uix_uap_email_only
        ON login.user_auth_providers (email)
        WHERE provider = 'email'
      `);

      await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uix_uap_google_sub
        ON login.user_auth_providers (provider_user_id)
        WHERE provider = 'google'
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS login.user_sessions (
          session_id TEXT PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES login.users(user_id) ON DELETE CASCADE,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          expires_at TIMESTAMP NOT NULL
        )
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS login.user_consents (
          consent_id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES login.users(user_id) ON DELETE RESTRICT,
          terms_version TEXT NOT NULL,
          privacy_version TEXT NOT NULL,
          accepted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          acceptance_source TEXT NOT NULL,
          UNIQUE (user_id, terms_version, privacy_version)
        )
      `);

      await pool.query(`
        CREATE OR REPLACE FUNCTION login.prevent_consent_mutation()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'User consent history is append-only';
        END $$
      `);
      await pool.query("DROP TRIGGER IF EXISTS user_consents_append_only ON login.user_consents");
      await pool.query(`
        CREATE TRIGGER user_consents_append_only
        BEFORE UPDATE OR DELETE ON login.user_consents
        FOR EACH ROW EXECUTE FUNCTION login.prevent_consent_mutation()
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS ix_user_sessions_user_id
        ON login.user_sessions (user_id)
      `);

      initialized = true;
    })();

    try {
      await initPromise;
    } finally {
      initPromise = null;
    }
  }

  // HTTPS リクエストかどうかを見て Secure Cookie の付与可否を決める。
  function isSecureRequest(req) {
    return Boolean(req.socket && req.socket.encrypted);
  }

  // data URL 形式のユーザーアイコンを検証し、保存可能なら buffer と拡張子へ分解する。
  function parseDataUrlImage(dataUrl) {
    if (!dataUrl || typeof dataUrl !== "string") {
      return null;
    }
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) {
      return null;
    }
    const mimeType = match[1].toLowerCase();
    const base64Data = match[2];
    const buffer = Buffer.from(base64Data, "base64");
    if (!buffer.length || buffer.length > MAX_ICON_BYTES) {
      return null;
    }
    const extMap = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/jpg": "jpg",
      "image/webp": "webp",
      "image/gif": "gif",
    };
    const ext = extMap[mimeType];
    if (!ext) {
      return null;
    }
    return { buffer, ext };
  }

  // ユーザーアイコンを uploads 配下へ保存し、公開 URL を返す。
  function saveUserIcon({ sub, iconDataUrl }) {
    if (!iconDataUrl) {
      return null;
    }
    const parsed = parseDataUrlImage(iconDataUrl);
    if (!parsed) {
      throw new Error("invalid_icon_image");
    }
    fs.mkdirSync(USER_ICON_DIR, { recursive: true });
    const filename = `${sub}-${Date.now()}.${parsed.ext}`;
    const absPath = path.join(USER_ICON_DIR, filename);
    fs.writeFileSync(absPath, parsed.buffer);
    return `/uploads/user_icons/${filename}`;
  }

  // 認証系 API の小さな JSON ボディを Promise ベースで読む。
  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        if (!body) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });
  }

  // Google の sub から既存ユーザーを引き当てる。
  async function findGoogleUserBySub(sub) {
    if (!pool) {
      return memoryStore.usersBySub.get(sub) || null;
    }
    await ensureSchema();
    const [rows] = await pool.query(
      `SELECT u.user_id, u.username, u.icon_url, u.email_verified, p.email
       FROM login.user_auth_providers p
       JOIN login.users u ON u.user_id = p.user_id
       WHERE p.provider = 'google' AND p.provider_user_id = ?
       LIMIT 1`,
      [sub]
    );
    return rows[0] || null;
  }

  async function findUserById(userId) {
    const safeUserId = Number(userId);
    if (!Number.isFinite(safeUserId) || safeUserId <= 0) {
      return null;
    }
    if (!pool) {
      for (const user of memoryStore.usersBySub.values()) {
        if (Number(user.user_id) === safeUserId) {
          return user;
        }
      }
      return null;
    }
    await ensureSchema();
    const [rows] = await pool.query(
      `SELECT u.user_id, u.username, u.icon_url, u.email_verified, p.email,
              u.total_tactile_length, u.total_road_posts, u.total_hearts, u.is_guest
       FROM login.users u
       LEFT JOIN login.user_auth_providers p
         ON p.user_id = u.user_id AND p.provider = 'google'
       WHERE u.user_id = ?
       LIMIT 1`,
      [safeUserId]
    );
    return rows[0] || null;
  }

  function toAuthUserPayload(user) {
    const isGuest = Boolean(user && user.is_guest);
    return {
      userId: user.user_id,
      email: user.email || null,
      username: isGuest ? GUEST_USERNAME : (user.username || null),
      iconUrl: isGuest ? null : (user.icon_url || null),
      totalTactileLength: Number(user.total_tactile_length || 0),
      totalRoadPosts: Number(user.total_road_posts || 0),
      totalHearts: Number(user.total_hearts || 0),
      isGuest,
    };
  }

  async function resolveUserFromAccessToken(req) {
    const bearerToken = extractBearerToken(req);
    if (!bearerToken) {
      return { user: null, authError: null };
    }
    try {
      const verified = verifyAccessToken(bearerToken);
      const user = await findUserById(verified.userId);
      if (!user) {
        return { user: null, authError: "user_not_found" };
      }
      return { user, authError: null };
    } catch (err) {
      return { user: null, authError: err.message || "invalid_access_token" };
    }
  }

  async function createGoogleUser({ payload, username, iconUrl }) {
    const sub = payload.sub;
    const email = payload.email || null;
    const name = payload.name || null;
    const finalUsername = username || name || null;
    const finalIconUrl = iconUrl || payload.picture || null;
    const emailVerified = Boolean(payload.email_verified);

    if (!pool) {
      const existing = memoryStore.usersBySub.get(sub);
      if (existing) {
        return existing;
      }
      const user = {
        user_id: memoryStore.nextUserId++,
        username: finalUsername,
        icon_url: finalIconUrl,
        is_guest: false,
        is_pro: false,
        email,
        email_verified: emailVerified,
        total_tactile_length: 0,
        total_road_posts: 0,
        total_hearts: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        last_login_at: new Date().toISOString(),
        consent: { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, acceptedAt: new Date().toISOString() },
      };
      memoryStore.usersBySub.set(sub, user);
      return user;
    }

    await ensureSchema();
    const [createdRows] = await pool.query(
      `WITH new_user AS (
         INSERT INTO login.users (
           username, icon_url, is_guest, email_verified, created_at, updated_at, last_login_at
         )
         VALUES (?, ?, false, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING user_id, username, icon_url, email_verified, is_guest
       ),
       new_provider AS (
         INSERT INTO login.user_auth_providers (
           user_id, provider, provider_user_id, email, password_hash, created_at
         )
         SELECT user_id, 'google', ?, ?, NULL, CURRENT_TIMESTAMP
         FROM new_user
         RETURNING user_id, email
       ),
       new_consent AS (
         INSERT INTO login.user_consents (
           user_id, terms_version, privacy_version, accepted_at, acceptance_source
         )
         SELECT user_id, ?, ?, CURRENT_TIMESTAMP, 'google_signup'
         FROM new_user
         RETURNING user_id
       )
       SELECT n.user_id, n.username, n.icon_url, n.email_verified, n.is_guest, p.email
       FROM new_user n
       JOIN new_provider p ON p.user_id = n.user_id
       JOIN new_consent c ON c.user_id = n.user_id`,
      [finalUsername, finalIconUrl, emailVerified, sub, email, TERMS_VERSION, PRIVACY_VERSION]
    );

    return createdRows[0];
  }

  async function recordSignupConsent(userId) {
    if (!pool) return;
    await ensureSchema();
    await pool.query(
      `INSERT INTO login.user_consents (
         user_id, terms_version, privacy_version, accepted_at, acceptance_source
       ) VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'google_signup')
       ON CONFLICT (user_id, terms_version, privacy_version) DO NOTHING
       RETURNING consent_id`,
      [userId, TERMS_VERSION, PRIVACY_VERSION]
    );
  }

  async function updateLoginMeta({ userId, payload }) {
    const emailVerified = Boolean(payload.email_verified);
    const name = payload.name || null;
    const picture = payload.picture || null;

    if (!pool) {
      for (const user of memoryStore.usersBySub.values()) {
        if (user.user_id === userId) {
          user.last_login_at = new Date().toISOString();
          user.updated_at = new Date().toISOString();
          user.email_verified = user.email_verified || emailVerified;
          if (!user.username && name) {
            user.username = name;
          }
          if (!user.icon_url && picture) {
            user.icon_url = picture;
          }
          break;
        }
      }
      return;
    }

    await ensureSchema();
    await pool.query(
      `UPDATE login.users
       SET last_login_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP,
           email_verified = (email_verified OR ?),
           username = COALESCE(username, ?),
           icon_url = COALESCE(icon_url, ?)
       WHERE user_id = ?`,
      [emailVerified, name, picture, userId]
    );
  }

  async function updateSignupProfile({ userId, username, iconUrl, payload }) {
    const emailVerified = Boolean(payload.email_verified);

    if (!pool) {
      for (const user of memoryStore.usersBySub.values()) {
        if (user.user_id === userId) {
          user.username = username;
          user.icon_url = iconUrl;
          user.last_login_at = new Date().toISOString();
          user.updated_at = new Date().toISOString();
          user.email_verified = user.email_verified || emailVerified;
          break;
        }
      }
      return;
    }

    await ensureSchema();
    await pool.query(
      `UPDATE login.users
       SET username = ?,
           icon_url = ?,
           updated_at = CURRENT_TIMESTAMP,
           last_login_at = CURRENT_TIMESTAMP,
           email_verified = (email_verified OR ?)
       WHERE user_id = ?`,
      [username, iconUrl, emailVerified, userId]
    );
  }

  async function createSession(userId) {
    const sessionId = crypto.randomBytes(32).toString("hex");

    if (!pool) {
      const expiresAt = Date.now() + SESSION_MAX_AGE_SECONDS * 1000;
      memoryStore.sessions.set(sessionId, { userId, expiresAt });
      return sessionId;
    }

    await ensureSchema();
    await pool.query(
      `INSERT INTO login.user_sessions (session_id, user_id, expires_at)
       VALUES (?, ?, CURRENT_TIMESTAMP + INTERVAL '7 days')
       RETURNING session_id`,
      [sessionId, userId]
    );
    return sessionId;
  }

  async function createGuestUser() {
    if (!pool) {
      const user = {
        user_id: memoryStore.nextUserId++,
        username: GUEST_USERNAME,
        icon_url: null,
        is_guest: true,
        is_pro: false,
        email: null,
        email_verified: false,
        total_tactile_length: 0,
        total_road_posts: 0,
        total_hearts: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        last_login_at: new Date().toISOString(),
      };
      memoryStore.usersBySub.set(`guest-${user.user_id}`, user);
      return user;
    }

    await ensureSchema();
    const [createdRows] = await pool.query(
      `WITH new_user AS (
         INSERT INTO login.users (
           username, icon_url, is_guest, email_verified, created_at, updated_at, last_login_at
         )
         VALUES (?, NULL, true, false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING user_id
       ),
       new_consent AS (
         INSERT INTO login.user_consents (
           user_id, terms_version, privacy_version, accepted_at, acceptance_source
         )
         SELECT user_id, ?, ?, CURRENT_TIMESTAMP, 'guest_signup'
         FROM new_user
         RETURNING user_id
       )
       SELECT u.user_id AS id FROM new_user u JOIN new_consent c ON c.user_id=u.user_id`,
      [GUEST_USERNAME, TERMS_VERSION, PRIVACY_VERSION]
    );
    const guestUserId = Number(createdRows[0] && createdRows[0].id);
    if (!Number.isFinite(guestUserId) || guestUserId <= 0) {
      return null;
    }
    return findUserById(guestUserId);
  }

  async function findSession(sessionId) {
    if (!sessionId) {
      return null;
    }

    if (!pool) {
      const session = memoryStore.sessions.get(sessionId);
      if (!session || session.expiresAt <= Date.now()) {
        memoryStore.sessions.delete(sessionId);
        return null;
      }
      for (const user of memoryStore.usersBySub.values()) {
        if (user.user_id === session.userId) {
          return {
            user_id: user.user_id,
            username: user.username,
            icon_url: user.icon_url,
            is_guest: Boolean(user.is_guest),
            is_pro: Boolean(user.is_pro),
            email: user.email || null,
            total_tactile_length: user.total_tactile_length || 0,
            total_road_posts: user.total_road_posts || 0,
            total_hearts: user.total_hearts || 0,
          };
        }
      }
      return null;
    }

    await ensureSchema();
    const [rows] = await pool.query(
      `SELECT s.user_id,
              u.username,
              u.icon_url,
              u.is_guest,
              u.is_pro,
              p.email,
              u.total_tactile_length,
              u.total_road_posts,
              u.total_hearts
       FROM login.user_sessions s
       JOIN login.users u ON u.user_id = s.user_id
       LEFT JOIN login.user_auth_providers p
         ON p.user_id = s.user_id AND p.provider = 'google'
       WHERE s.session_id = ?
         AND s.expires_at > CURRENT_TIMESTAMP
       LIMIT 1`,
      [sessionId]
    );
    return rows[0] || null;
  }

  async function deleteSession(sessionId) {
    if (!sessionId) {
      return;
    }
    if (!pool) {
      memoryStore.sessions.delete(sessionId);
      return;
    }
    await ensureSchema();
    await pool.query("DELETE FROM login.user_sessions WHERE session_id = ?", [sessionId]);
  }

  async function getGoogleSubByUserId(userId) {
    if (!pool) {
      for (const [sub, user] of memoryStore.usersBySub.entries()) {
        if (user.user_id === userId) {
          return sub;
        }
      }
      return `user-${userId}`;
    }
    await ensureSchema();
    const [rows] = await pool.query(
      `SELECT provider_user_id
       FROM login.user_auth_providers
       WHERE user_id = ? AND provider = 'google'
       LIMIT 1`,
      [userId]
    );
    return (rows[0] && rows[0].provider_user_id) || `user-${userId}`;
  }

  async function updateProfile({ userId, username, iconUrl }) {
    if (!pool) {
      for (const user of memoryStore.usersBySub.values()) {
        if (user.user_id === userId) {
          if (user.is_guest) {
            return user;
          }
          user.username = username;
          if (iconUrl) {
            user.icon_url = iconUrl;
          }
          user.updated_at = new Date().toISOString();
          return user;
        }
      }
      return null;
    }

    await ensureSchema();
    const existingUser = await findUserById(userId);
    if (existingUser && existingUser.is_guest) {
      return existingUser;
    }
    let result;
    if (iconUrl) {
      [result] = await pool.query(
        `UPDATE login.users
         SET username = ?,
             icon_url = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ?`,
        [username, iconUrl, userId]
      );
    } else {
      [result] = await pool.query(
        `UPDATE login.users
         SET username = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ?`,
        [username, userId]
      );
    }
    if (!result || Number(result.affectedRows || 0) < 1) {
      return null;
    }
    const [rows] = await pool.query(
      `SELECT user_id, username, icon_url, is_guest,
              total_tactile_length, total_road_posts, total_hearts
       FROM login.users
       WHERE user_id = ?
       LIMIT 1`,
      [userId]
    );
    return rows[0] || null;
  }

  async function verifyGoogleToken(idToken) {
    const ticket = await client.verifyIdToken({
      idToken,
      audience: GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    if (!payload || !payload.sub) {
      throw new Error("invalid_token_payload");
    }
    if (process.env.STEPBY_ALPHA_AUTH === "true") {
      const allowed = new Set([process.env.STEPBY_ALPHA_GOOGLE_EMAIL,process.env.STEPBY_ALPHA_GOOGLE_EXTRA_EMAILS]
        .flatMap(value => String(value || "").split(",")).map(email => email.trim().toLowerCase()).filter(Boolean));
      if (payload.email_verified !== true || !allowed.has(String(payload.email || "").trim().toLowerCase())) {
        throw new Error("alpha_google_account_not_allowed");
      }
    }
    return payload;
  }

  function isTokenError(err) {
    const msg = err && err.message ? String(err.message) : "";
    return (
      msg.includes("Token used too late") ||
      msg.includes("Wrong number of segments") ||
      msg.includes("No pem found for envelope") ||
      msg.includes("audience") ||
      msg.includes("issuer") ||
      msg.includes("invalid_token_payload")
    );
  }

  async function handleGoogleLogin(req, res) {
    logAuthEvent("login_request", req, {
      hasGoogleClientId: Boolean(GOOGLE_CLIENT_ID && client),
    });

    if (req.method !== "POST") {
      logAuthEvent("login_rejected_method", req);
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (!GOOGLE_CLIENT_ID || !client) {
      logAuthEvent("login_missing_google_client_id", req);
      sendJson(res, 500, { error: "google_client_id_not_configured" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      logAuthEvent("login_invalid_json", req);
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    const idToken = body.id_token;
    if (!idToken || typeof idToken !== "string") {
      logAuthEvent("login_missing_id_token", req);
      sendJson(res, 400, { error: "missing_id_token" });
      return;
    }

    let payload;
    try {
      payload = await verifyGoogleToken(idToken);
    } catch (err) {
      logAuthEvent("login_invalid_token", req, {
        error: err.message,
      });
      sendJson(res, 401, { error: "invalid_token", message: err.message });
      return;
    }

    try {
      const user = await findGoogleUserBySub(payload.sub);
      if (!user) {
        logAuthEvent("login_account_not_found", req, {
          googleSub: payload.sub,
          email: payload.email || null,
        });
        sendJson(res, 404, { error: "account_not_found" });
        return;
      }
      await updateLoginMeta({ userId: user.user_id, payload });
      const accessToken = createAccessToken(user.user_id);
      const sessionId = await createSession(user.user_id);

      logAuthEvent("login_success", req, {
        userId: user.user_id,
        hasUsername: Boolean(user.username),
        email: user.email || null,
        sessionCreated: Boolean(sessionId),
      });

      res.setHeader(
        "Set-Cookie",
        createSessionCookie(sessionId, {
          secure: isSecureRequest(req),
          maxAge: SESSION_MAX_AGE_SECONDS,
        })
      );

      sendJson(res, 200, {
        ok: true,
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: getAccessTokenExpiresInSeconds(),
        user: toAuthUserPayload(user),
      });
    } catch (err) {
      logAuthEvent("login_failed", req, {
        error: err.message,
      });
      sendJson(res, 500, { error: "login_failed", message: err.message });
    }
  }

  async function handleGoogleSignup(req, res) {
    logAuthEvent("signup_request", req, {
      hasGoogleClientId: Boolean(GOOGLE_CLIENT_ID && client),
    });

    if (req.method !== "POST") {
      logAuthEvent("signup_rejected_method", req);
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (!GOOGLE_CLIENT_ID || !client) {
      logAuthEvent("signup_missing_google_client_id", req);
      sendJson(res, 500, { error: "google_client_id_not_configured" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      logAuthEvent("signup_invalid_json", req);
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    const idToken = body.id_token;
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const iconDataUrl = typeof body.icon_data_url === "string" ? body.icon_data_url : "";
    const consentAccepted = body.terms_accepted === true && body.privacy_accepted === true;
    const consentVersionsValid = body.terms_version === TERMS_VERSION && body.privacy_version === PRIVACY_VERSION;

    if (!idToken || typeof idToken !== "string") {
      logAuthEvent("signup_missing_id_token", req);
      sendJson(res, 400, { error: "missing_id_token" });
      return;
    }
    if (!username) {
      logAuthEvent("signup_missing_username", req);
      sendJson(res, 400, { error: "missing_username" });
      return;
    }
    if (username && username.length > 50) {
      logAuthEvent("signup_username_too_long", req, {
        usernameLength: username.length,
      });
      sendJson(res, 400, { error: "username_too_long" });
      return;
    }
    if (!iconDataUrl) {
      logAuthEvent("signup_missing_icon_image", req);
      sendJson(res, 400, { error: "missing_icon_image" });
      return;
    }
    if (!consentAccepted) {
      logAuthEvent("signup_consent_required", req);
      sendJson(res, 400, { error: "consent_required" });
      return;
    }
    if (!consentVersionsValid) {
      logAuthEvent("signup_invalid_consent_version", req, {
        termsVersion: body.terms_version || null,
        privacyVersion: body.privacy_version || null,
      });
      sendJson(res, 400, { error: "invalid_consent_version" });
      return;
    }

    let payload;
    try {
      payload = await verifyGoogleToken(idToken);
    } catch (err) {
      logAuthEvent("signup_invalid_token", req, {
        error: err.message,
      });
      sendJson(res, 401, { error: "invalid_token", message: err.message });
      return;
    }

    try {
      const existing = await findGoogleUserBySub(payload.sub);
      let iconUrl = saveUserIcon({ sub: payload.sub, iconDataUrl });
      if (existing) {
        const finalUsername = username;
        await updateSignupProfile({
          userId: existing.user_id,
          username: finalUsername,
          iconUrl,
          payload,
        });
        await recordSignupConsent(existing.user_id);
        const accessToken = createAccessToken(existing.user_id);
        const sessionId = await createSession(existing.user_id);
        res.setHeader(
          "Set-Cookie",
          createSessionCookie(sessionId, {
            secure: isSecureRequest(req),
            maxAge: SESSION_MAX_AGE_SECONDS,
          })
        );
        logAuthEvent("signup_existing_user_updated", req, {
          userId: existing.user_id,
          email: existing.email || null,
        });
        sendJson(res, 200, {
          ok: true,
          updated: true,
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: getAccessTokenExpiresInSeconds(),
          user: {
            userId: existing.user_id,
            email: existing.email || null,
            username: finalUsername,
            iconUrl,
          },
        });
        return;
      }

      const user = await createGoogleUser({
        payload,
        username,
        iconUrl,
      });
      const accessToken = createAccessToken(user.user_id);
      const sessionId = await createSession(user.user_id);

      logAuthEvent("signup_success", req, {
        userId: user.user_id,
        email: user.email || null,
        sessionCreated: Boolean(sessionId),
      });

      res.setHeader(
        "Set-Cookie",
        createSessionCookie(sessionId, {
          secure: isSecureRequest(req),
          maxAge: SESSION_MAX_AGE_SECONDS,
        })
      );

      sendJson(res, 200, {
        ok: true,
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: getAccessTokenExpiresInSeconds(),
        user: {
          userId: user.user_id,
          email: user.email || null,
          username: user.username || null,
          iconUrl: user.icon_url || null,
        },
      });
    } catch (err) {
      logAuthEvent("signup_failed", req, {
        error: err.message,
      });
      if (err.message === "invalid_icon_image") {
        sendJson(res, 400, { error: "invalid_icon_image" });
        return;
      }
      if (isTokenError(err)) {
        sendJson(res, 401, { error: "invalid_token", message: err.message });
        return;
      }
      sendJson(res, 500, { error: "signup_failed", message: err.message });
    }
  }

  async function handleMe(req, res) {
    logAuthEvent("me_request", req, {
      hasAuthorization: Boolean(extractBearerToken(req)),
      hasCookie: Boolean((req.headers.cookie || "").includes(`${SESSION_COOKIE_NAME}=`)),
    });

    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    const bearerResolved = await resolveUserFromAccessToken(req);
    if (bearerResolved.authError) {
      logAuthEvent("me_invalid_access_token", req, {
        error: bearerResolved.authError,
      });
      sendJson(res, 401, { authenticated: false, error: "invalid_access_token" });
      return;
    }
    let sessionUser = bearerResolved.user;
    if (!sessionUser) {
      const cookies = parseCookies(req.headers.cookie || "");
      const sessionId = cookies[SESSION_COOKIE_NAME];
      sessionUser = await findSession(sessionId);
    }
    if (!sessionUser) {
      logAuthEvent("me_unauthenticated", req);
      sendJson(res, 401, { authenticated: false });
      return;
    }
    logAuthEvent("me_success", req, {
      userId: sessionUser.user_id,
    });
    sendJson(res, 200, {
      authenticated: true,
      user: toAuthUserPayload(sessionUser),
    });
  }

  async function handleGuestLogin(req, res) {
    logAuthEvent("guest_request", req, {
      hasAuthorization: Boolean(extractBearerToken(req)),
      hasCookie: Boolean((req.headers.cookie || "").includes(`${SESSION_COOKIE_NAME}=`)),
    });

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    const bearerResolved = await resolveUserFromAccessToken(req);
    if (bearerResolved.authError) {
      logAuthEvent("guest_invalid_access_token", req, {
        error: bearerResolved.authError,
      });
      sendJson(res, 401, { error: "invalid_access_token" });
      return;
    }

    let sessionUser = bearerResolved.user;
    if (!sessionUser) {
      const cookies = parseCookies(req.headers.cookie || "");
      const sessionId = cookies[SESSION_COOKIE_NAME];
      sessionUser = await findSession(sessionId);
    }

    if (sessionUser && !sessionUser.is_guest) {
      logAuthEvent("guest_rejected_authenticated_user", req, {
        userId: sessionUser.user_id,
      });
      sendJson(res, 409, { error: "already_authenticated" });
      return;
    }

    if (!sessionUser) {
      const consentAccepted = body.terms_accepted === true && body.privacy_accepted === true;
      if (!consentAccepted) {
        logAuthEvent("guest_consent_required", req);
        sendJson(res, 400, { error: "consent_required" });
        return;
      }
      if (body.terms_version !== TERMS_VERSION || body.privacy_version !== PRIVACY_VERSION) {
        logAuthEvent("guest_invalid_consent_version", req);
        sendJson(res, 400, { error: "invalid_consent_version" });
        return;
      }
    }

    try {
      const guestUser = sessionUser || await createGuestUser();
      if (!guestUser) {
        throw new Error("guest_user_create_failed");
      }
      const accessToken = createAccessToken(guestUser.user_id);
      const sessionId = await createSession(guestUser.user_id);
      res.setHeader(
        "Set-Cookie",
        createSessionCookie(sessionId, {
          secure: isSecureRequest(req),
        })
      );
      logAuthEvent("guest_success", req, {
        userId: guestUser.user_id,
      });
      sendJson(res, 200, {
        authenticated: true,
        access_token: accessToken,
        expires_in: getAccessTokenExpiresInSeconds(),
        user: toAuthUserPayload(guestUser),
      });
    } catch (err) {
      logAuthEvent("guest_failed", req, {
        error: err.message,
      });
      sendJson(res, 500, { error: "guest_login_failed", message: err.message });
    }
  }

  async function handleLogout(req, res) {
    logAuthEvent("logout_request", req, {
      hasAuthorization: Boolean(extractBearerToken(req)),
      hasCookie: Boolean((req.headers.cookie || "").includes(`${SESSION_COOKIE_NAME}=`)),
    });

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    const bearerToken = extractBearerToken(req);
    if (bearerToken) {
      try {
        verifyAccessToken(bearerToken);
      } catch {
        logAuthEvent("logout_invalid_access_token", req);
        sendJson(res, 401, { error: "invalid_access_token" });
        return;
      }
    }
    const cookies = parseCookies(req.headers.cookie || "");
    const sessionId = cookies[SESSION_COOKIE_NAME];
    try {
      await deleteSession(sessionId);
    } catch {
      // Continue and clear cookie even if DB delete fails.
    }
    logAuthEvent("logout_success", req, {
      hadSessionCookie: Boolean(sessionId),
    });
    res.setHeader(
      "Set-Cookie",
      clearSessionCookie({
        secure: isSecureRequest(req),
      })
    );
    sendJson(res, 200, { ok: true });
  }

  async function handleProfileUpdate(req, res) {
    logAuthEvent("profile_update_request", req, {
      hasAuthorization: Boolean(extractBearerToken(req)),
      hasCookie: Boolean((req.headers.cookie || "").includes(`${SESSION_COOKIE_NAME}=`)),
    });

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    const bearerResolved = await resolveUserFromAccessToken(req);
    if (bearerResolved.authError) {
      logAuthEvent("profile_update_invalid_access_token", req, {
        error: bearerResolved.authError,
      });
      sendJson(res, 401, { error: "invalid_access_token" });
      return;
    }
    let sessionUser = bearerResolved.user;
    if (!sessionUser) {
      const cookies = parseCookies(req.headers.cookie || "");
      const sessionId = cookies[SESSION_COOKIE_NAME];
      sessionUser = await findSession(sessionId);
    }
    if (!sessionUser) {
      logAuthEvent("profile_update_unauthenticated", req);
      sendJson(res, 401, { authenticated: false });
      return;
    }
    if (sessionUser.is_guest) {
      logAuthEvent("profile_update_guest_forbidden", req, {
        userId: sessionUser.user_id,
      });
      sendJson(res, 403, { error: "guest_profile_locked" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      logAuthEvent("profile_update_invalid_json", req, {
        userId: sessionUser.user_id,
      });
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    const username = typeof body.username === "string" ? body.username.trim() : "";
    const iconDataUrl = typeof body.icon_data_url === "string" ? body.icon_data_url : "";

    if (!username) {
      logAuthEvent("profile_update_missing_username", req, {
        userId: sessionUser.user_id,
      });
      sendJson(res, 400, { error: "missing_username" });
      return;
    }
    if (username.length > 50) {
      logAuthEvent("profile_update_username_too_long", req, {
        userId: sessionUser.user_id,
        usernameLength: username.length,
      });
      sendJson(res, 400, { error: "username_too_long" });
      return;
    }

    try {
      let iconUrl = null;
      if (iconDataUrl) {
        const sub = await getGoogleSubByUserId(sessionUser.user_id);
        iconUrl = saveUserIcon({ sub, iconDataUrl });
      }
      const updatedUser = await updateProfile({
        userId: sessionUser.user_id,
        username,
        iconUrl,
      });
      if (!updatedUser) {
        logAuthEvent("profile_update_user_not_found", req, {
          userId: sessionUser.user_id,
        });
        sendJson(res, 404, { error: "user_not_found" });
        return;
      }
      logAuthEvent("profile_update_success", req, {
        userId: updatedUser.user_id,
        hasIconUrl: Boolean(updatedUser.icon_url),
      });
      sendJson(res, 200, {
        ok: true,
        user: {
          userId: updatedUser.user_id,
          username: updatedUser.username || null,
          iconUrl: updatedUser.icon_url || null,
        },
      });
    } catch (err) {
      if (err.message === "invalid_icon_image") {
        logAuthEvent("profile_update_invalid_icon_image", req, {
          userId: sessionUser.user_id,
        });
        sendJson(res, 400, { error: "invalid_icon_image" });
        return;
      }
      console.error(`[auth/profile] profile_update_failed: ${err.message}`);
      sendJson(res, 500, { error: "profile_update_failed", message: err.message });
    }
  }

  return async function handleGoogleAuth(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/auth/guest") {
      await handleGuestLogin(req, res);
      return;
    }
    if (url.pathname === "/auth/google") {
      await handleGoogleLogin(req, res);
      return;
    }
    if (url.pathname === "/auth/google/signup") {
      await handleGoogleSignup(req, res);
      return;
    }
    if (url.pathname === "/auth/me") {
      await handleMe(req, res);
      return;
    }
    if (url.pathname === "/auth/logout") {
      await handleLogout(req, res);
      return;
    }
    if (url.pathname === "/auth/profile") {
      await handleProfileUpdate(req, res);
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  };
}

module.exports = createGoogleAuthHandler;
