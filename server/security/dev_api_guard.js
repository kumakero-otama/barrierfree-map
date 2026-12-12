const crypto = require("crypto");
const path = require("path");
const { extractBearerToken, verifyAccessToken } = require("../auth_token");
const { createLogger } = require("../logger");
const { assertSecurityConfiguration } = require("./security_config");
const { ROAD_INFO_MAX_BODY_BYTES } = require("../road_info_limits");

const WINDOW_MS = 60 * 1000;
const counters = new Map();

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function clientAddress(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket.remoteAddress || "unknown";
}

function isSameOrigin(req, origin) {
  if (!origin) return false;
  try {
    const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    const protocol = forwardedProto || (req.socket && req.socket.encrypted ? "https" : "http");
    const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    const host = forwardedHost || String(req.headers.host || "").trim();
    return Boolean(host) && new URL(origin).origin === `${protocol}://${host}`;
  } catch {
    return false;
  }
}

function consumeRateLimit(key, limit) {
  const now = Date.now();
  const current = counters.get(key);
  if (!current || now >= current.resetAt) {
    counters.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 };
  }
  current.count += 1;
  return {
    allowed: current.count <= limit,
    remaining: Math.max(0, limit - current.count),
    retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
  };
}

function createDevApiGuard({ sendJson, logDir, allowedOrigins, verifyAdminSession = () => false }) {
  const securityConfig = assertSecurityConfiguration();
  const securityLogger = createLogger(path.join(logDir, "dev_api_security.csv"));
  const adminKey = securityConfig.adminKey;
  const tokenSecretConfigured = true;
  const allowedOriginSet = new Set(allowedOrigins || []);

  function log(label, req, details = {}) {
    securityLogger.appendLog(label, JSON.stringify({
      requestId: req.securityRequestId,
      method: req.method,
      path: req.url,
      ip: clientAddress(req),
      origin: req.headers.origin || "",
      userId: req.authUserId || null,
      ...details,
    }));
  }

  return function guardDevApi(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const isApi = pathname.startsWith("/api/") || pathname.startsWith("/auth/");
    if (!isApi) return true;

    req.securityRequestId = crypto.randomUUID();
    res.setHeader("X-Request-Id", req.securityRequestId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");

    const ip = clientAddress(req);
    const coarseRate = consumeRateLimit(`all:${ip}`, 300);
    if (!coarseRate.allowed) {
      res.setHeader("Retry-After", String(coarseRate.retryAfterSeconds));
      sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: coarseRate.retryAfterSeconds, requestId: req.securityRequestId });
      return false;
    }

    const origin = String(req.headers.origin || "");
    if (origin && !allowedOriginSet.has(origin) && !isSameOrigin(req, origin)) {
      log("ORIGIN_REJECTED", req);
      sendJson(res, 403, { error: "origin_not_allowed", requestId: req.securityRequestId });
      return false;
    }

    const contentLength = Number(req.headers["content-length"] || 0);
    const isProfileWriteRoute = pathname.startsWith("/auth/profile") || pathname === "/auth/google/signup";
    // 5MBの画像はBase64化で約6.7MBになるため、JSONの付帯情報を含めて8MBまで許可する。
    const maxBodyBytes = isProfileWriteRoute
      ? 8 * 1024 * 1024
      : pathname === "/api/road-info" && req.method === "POST" ? ROAD_INFO_MAX_BODY_BYTES
        : pathname === "/api/osm/split-plan" ? 1024 * 1024 : 128 * 1024;
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      log("BODY_REJECTED", req, { contentLength, maxBodyBytes });
      sendJson(res, 413, { error: "payload_too_large", requestId: req.securityRequestId });
      return false;
    }
    // 管理APIは後段で本文上限付きのJSON readerを使う。ここでdata listenerを付けると、
    // 後段が購読する前に本文が流れ始める競合が起きるためContent-Length検査だけに留める。
    // 認証・PRO更新は、後段で認証DBを確認してから本文readerを登録する。
    // ここでdata listenerを付けると、その待ち時間に本文を先に消費してしまい
    // 後段がendを受け取れずタイムアウトするため、Content-Length検査だけにする。
    const delayedBodyReaderRoute = isProfileWriteRoute || pathname === "/api/pro-status"
      || (pathname === "/api/road-info" && req.method === "POST");
    if (!pathname.startsWith("/api/admin/") && !delayedBodyReaderRoute) {
      let streamedBytes = 0;
      req.on("data", (chunk) => {
        streamedBytes += chunk.length;
        if (streamedBytes > maxBodyBytes && !res.headersSent) {
          log("STREAM_BODY_REJECTED", req, { streamedBytes, maxBodyBytes });
          sendJson(res, 413, { error: "payload_too_large", requestId: req.securityRequestId });
          req.destroy();
        }
      });
    }

    const publicStats = ["/api/public/stats", "/api/public/tactile-ranking"].includes(pathname) && req.method === "GET";
    const publicRoute = publicStats || pathname === "/api/config" || pathname === "/auth/guest" || pathname === "/auth/google" || pathname === "/auth/google/signup" || pathname === "/auth/osm/callback";
    if (publicRoute) {
      const rate = consumeRateLimit(`public:${ip}:${pathname}`, publicStats ? 180 : pathname === "/api/config" ? 60 : 10);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        log("RATE_LIMITED_PUBLIC", req);
        sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds, requestId: req.securityRequestId });
        return false;
      }
      if (pathname !== "/api/config" && (!tokenSecretConfigured || !adminKey)) {
        log("SECURITY_CONFIG_MISSING", req);
        sendJson(res, 503, { error: "security_not_configured", requestId: req.securityRequestId });
        return false;
      }
      return true;
    }

    if (!tokenSecretConfigured || !adminKey) {
      log("SECURITY_CONFIG_MISSING", req);
      sendJson(res, 503, { error: "security_not_configured", requestId: req.securityRequestId });
      return false;
    }

    if (pathname.startsWith("/api/admin/")) {
      const attemptRate = consumeRateLimit(`admin-api-attempt:${ip}`, 30);
      if (!attemptRate.allowed) {
        res.setHeader("Retry-After", String(attemptRate.retryAfterSeconds));
        sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: attemptRate.retryAfterSeconds, requestId: req.securityRequestId });
        return false;
      }
      if (verifyAdminSession(req)) {
        req.authUserId = "admin-session";
        req.stepByAdminAuthorized = true;
        log("ADMIN_SESSION_ALLOWED", req);
        return true;
      }
      try {
        const verified = verifyAccessToken(extractBearerToken(req));
        req.authUserId = verified.userId;
      } catch (error) {
        log("ADMIN_AUTH_REJECTED", req, { reason: error.message });
        sendJson(res, 401, { error: "unauthorized", requestId: req.securityRequestId });
        return false;
      }
      if (!adminKey || !safeEqual(req.headers["x-stepby-admin-key"], adminKey)) {
        log("ADMIN_REJECTED", req);
        sendJson(res, 403, { error: "admin_required", requestId: req.securityRequestId });
        return false;
      }
      req.stepByAdminAuthorized = true;
      const rate = consumeRateLimit(`admin-api:${ip}:${req.authUserId}`, 60);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds, requestId: req.securityRequestId });
        return false;
      }
      log("ADMIN_ALLOWED", req);
      return true;
    }

    if (pathname === "/api/fitting-comparisons" && req.method === "GET") {
      const attemptRate = consumeRateLimit(`admin-attempt:${ip}`, 20);
      if (!attemptRate.allowed) {
        res.setHeader("Retry-After", String(attemptRate.retryAfterSeconds));
        sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: attemptRate.retryAfterSeconds, requestId: req.securityRequestId });
        return false;
      }
      if (!adminKey || !safeEqual(req.headers["x-stepby-admin-key"], adminKey)) {
        log("ADMIN_REJECTED", req);
        sendJson(res, 403, { error: "admin_required", requestId: req.securityRequestId });
        return false;
      }
      const rate = consumeRateLimit(`admin:${ip}`, 30);
      if (!rate.allowed) {
        res.setHeader("Retry-After", String(rate.retryAfterSeconds));
        log("RATE_LIMITED_ADMIN", req);
        sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds, requestId: req.securityRequestId });
        return false;
      }
      log("ADMIN_ALLOWED", req);
      return true;
    }

    const anonymousApiRate = consumeRateLimit(`protected-attempt:${ip}`, 180);
    if (!anonymousApiRate.allowed) {
      res.setHeader("Retry-After", String(anonymousApiRate.retryAfterSeconds));
      sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: anonymousApiRate.retryAfterSeconds, requestId: req.securityRequestId });
      return false;
    }

    try {
      const verified = verifyAccessToken(extractBearerToken(req));
      req.authUserId = verified.userId;
    } catch (error) {
      log("AUTH_REJECTED", req, { reason: error.message });
      sendJson(res, 401, { error: "unauthorized", requestId: req.securityRequestId });
      return false;
    }

    // 同じカウンタへ異なる上限を適用しない。地図読込の増加で記録保存を塞がない。
    const networkRoute = pathname === "/api/osm-walkable-network" || pathname === "/api/osm-tactile-ways";
    const traceWriteRoute = pathname === "/api/trace" && req.method !== "GET";
    const policyGroup = networkRoute ? "network" : traceWriteRoute ? "trace-write" : "ordinary";
    const heavyRoute = networkRoute || traceWriteRoute;
    const ipLimit = consumeRateLimit(`protected-ip:${policyGroup}:${ip}`, heavyRoute ? 30 : 180);
    if (!ipLimit.allowed) {
      res.setHeader("Retry-After", String(ipLimit.retryAfterSeconds));
      log("RATE_LIMITED_IP", req, { heavyRoute });
      sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: ipLimit.retryAfterSeconds, requestId: req.securityRequestId });
      return false;
    }
    const limit = heavyRoute ? 15 : pathname === "/api/match" ? 60 : 120;
    const rate = consumeRateLimit(`user:${req.authUserId}:${pathname}`, limit);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      log("RATE_LIMITED_USER", req, { limit });
      sendJson(res, 429, { error: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds, requestId: req.securityRequestId });
      return false;
    }
    res.setHeader("X-RateLimit-Remaining", String(rate.remaining));
    return true;
  };
}

module.exports = createDevApiGuard;
