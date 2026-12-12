const assert = require("assert");
const Module = require("module");
const { PassThrough } = require("stream");
const { ROAD_INFO_MAX_BODY_BYTES } = require("../server/road_info_limits");
const calls = [];
let fileWrites = 0;
let owner = 7;
let duplicate = false;
const conn = {
  async beginTransaction() { calls.push("begin"); },
  async commit() { calls.push("commit"); },
  async rollback() { calls.push("rollback"); },
  release() {},
  async query(sql, params) {
    calls.push({ sql, params });
    if (sql.includes("response_payload FROM")) return [duplicate ? [{ response_payload: { success: true, pointId: 99 } }] : []];
    if (sql.includes("FOR UPDATE")) return [[{ id: 2, created_by: owner, status: "active" }]];
    if (sql.includes("SELECT id, code")) return [[{ id: 1, code: "complete" }]];
    if (sql.includes("SELECT code, label_ja")) return [[{ code: "complete", label_ja: "完了" }]];
    return [{ insertId: 2, affectedRows: 1 }];
  },
};
const pool = { async query() { return [[]]; }, async getConnection() { return conn; } };
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (parent?.filename.endsWith("/server/api/road_info.js")) {
    if (request === "../db") return { createDbPool: () => ({ pool }) };
    if (request === "../auth_user") return { resolveAuthenticatedUserId: async () => 7 };
    if (request === "../road_info_config") return { loadRoadInfoConfig: () => ({ imageMaxBytes: 2 * 1024 * 1024 }) };
    if (request === "../road_info_authorization") return { isPointOwner: (a, b) => a === b, isRoadInfoAdmin: async () => false };
    if (request === "fs") return { promises: { mkdir: async () => {}, writeFile: async () => { fileWrites++; }, unlink: async () => {} } };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const createHandler = require("../server/api/road_info");
Module._load = originalLoad;
function post(body, chunks) {
  return new Promise((resolve) => {
    const req = new PassThrough();
    req.method = "POST";
    req.headers = { "idempotency-key": "road:test-handler" };
    const handler = createHandler({ sendJson: (_res, status, payload) => resolve({ status, payload }) });
    handler(req, {});
    for (const chunk of chunks || [Buffer.from(JSON.stringify(body))]) req.write(chunk);
    req.end();
  });
}
(async () => {
  const image = { dataUrl: `data:image/jpeg;base64,${Buffer.alloc(2 * 1024 * 1024).toString("base64")}` };
  assert.strictEqual((await post({ lat: 35, lng: 139, images: [image] })).status, 201);
  assert.strictEqual(fileWrites, 1);
  const beginCount = () => calls.filter((call) => call === "begin").length;
  const before = beginCount();
  const oversized = { dataUrl: `data:image/jpeg;base64,${Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64")}` };
  assert.strictEqual((await post({ lat: 35, lng: 139, images: [oversized] })).payload.error, "image_too_large");
  assert.strictEqual((await post({ lat: 35, lng: 139, images: [{ dataUrl: "data:image/jpeg;base64,====" }] })).payload.error, "invalid_image_data");
  assert.strictEqual(beginCount(), before);
  assert.strictEqual((await post(null, [Buffer.alloc(ROAD_INFO_MAX_BODY_BYTES + 1)])).status, 413);
  const multibyte = Buffer.from(JSON.stringify({ detail: "あ".repeat(ROAD_INFO_MAX_BODY_BYTES / 3 + 1) }));
  assert.strictEqual((await post(null, [multibyte])).status, 413, "limit counts UTF-8 bytes, not JS characters");
  duplicate = true;
  const replay = await post({ lat: 35, lng: 139, images: [image] });
  assert.strictEqual(replay.status, 200);
  assert.strictEqual(replay.payload.pointId, 99);
  assert.strictEqual(replay.payload.duplicate, true);
  assert.strictEqual(fileWrites, 1, "idempotency replay must not save images again");
  duplicate = false;
  assert.strictEqual((await post({ pointId: 2, tagIds: ["complete"] })).status, 201);
  assert(calls.some((call) => call.sql?.includes("SET status = ?") && call.params[0] === "hidden"));
  assert.strictEqual((await post({ pointId: 2, status: "inactive" })).status, 201);
  owner = 8;
  assert.strictEqual((await post({ pointId: 2, tagIds: ["complete"] })).status, 403);
  assert(calls.includes("rollback"));
  console.log("road-info handler validates bounded images and persists completion as hidden without live writes");
})().catch((error) => { console.error(error); process.exitCode = 1; });
