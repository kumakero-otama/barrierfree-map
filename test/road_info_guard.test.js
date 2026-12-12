const assert = require("assert");
const Module = require("module");
const { PassThrough } = require("stream");
const { ROAD_INFO_MAX_BODY_BYTES } = require("../server/road_info_limits");
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (parent?.filename.endsWith("/server/security/dev_api_guard.js")) {
    if (request === "../auth_token") return { extractBearerToken: () => "token", verifyAccessToken: () => ({ userId: 7 }) };
    if (request === "../logger") return { createLogger: () => ({ appendLog() {} }) };
    if (request === "./security_config") return { assertSecurityConfiguration: () => ({ adminKey: "test" }) };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const createGuard = require("../server/security/dev_api_guard");
Module._load = originalLoad;
const guard = createGuard({ sendJson: (res, status) => { res.status = status; }, logDir: "/unused", allowedOrigins: [] });
function check(url, method, size) {
  const req = new PassThrough();
  Object.assign(req, { url, method, headers: { host: "localhost", "content-length": String(size) }, socket: { remoteAddress: "test" } });
  const res = { setHeader() {} };
  return { allowed: guard(req, res), req, res };
}
const imagePost = check("/api/road-info", "POST", 3 * 1024 * 1024);
assert.strictEqual(imagePost.allowed, true);
assert.strictEqual(imagePost.req.listenerCount("data"), 0, "body must remain paused for the handler");
assert.strictEqual(check("/api/road-info", "POST", ROAD_INFO_MAX_BODY_BYTES + 1).res.status, 413);
assert.strictEqual(check("/api/road-info", "GET", 129 * 1024).res.status, 413);
assert.strictEqual(check("/api/trace", "POST", 129 * 1024).res.status, 413);
assert.strictEqual(check("/api/road-info-other", "POST", 129 * 1024).res.status, 413);
console.log("road-info POST body allowance is bounded and does not relax other routes");
