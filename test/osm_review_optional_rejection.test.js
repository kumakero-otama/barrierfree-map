"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

test("review decisions accept optional reasons and preserve note bodies through a GET", async () => {
  for (const { action, body } of [
    { action: "reject", body: {} },
    { action: "reject", body: { reason: "   " } },
    { action: "reject", body: { reason: "  duplicate  " } },
    { action: "memo", body: { note: "  調査メモ  " } },
    { action: "hold", body: { note: "  保留理由  " } },
  ]) {
    const calls = [];
    let savedNote = "existing note";
    const conn = {
      query: async (sql, params) => {
        calls.push({ sql, params });
        if (sql.startsWith("UPDATE osmchange.review_queue") && sql.includes("admin_note=?")) savedNote = params[0];
        return [[]];
      },
      beginTransaction: async () => { calls.push({ sql: "BEGIN" }); },
      commit: async () => { calls.push({ sql: "COMMIT" }); },
      rollback: async () => { throw new Error("unexpected rollback"); },
      release() {},
    };
    const pool = {
      query: async (sql) => {
        if (sql.includes("SELECT q.*")) return [[{ review_id: "review-1", review_status: "pending" }]];
        if (sql.includes("q.admin_note")) return [[{ review_id: "review-1", admin_note: savedNote }]];
        return [[]];
      },
      getConnection: async () => conn,
    };
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../server/api/osm_changes.js"), "utf8"), {
      module, process: { env: { NODE_ENV: "development" } }, URL, Buffer, console,
      require(name) {
        if (name === "crypto") return require("node:crypto");
        if (name === "../db") return { createDbPool: () => ({ pool }) };
        if (name === "../osm/review_queue") return {
          ensureReviewSchema: async () => {}, isReviewAdmin: async () => true,
        };
        if (name === "../osm/record_links") return { ensureRecordLinkSchema: async () => {} };
        if (name === "../osm/opt_out") return { ensureOptOutSchema: async () => {} };
        return {};
      },
    });
    let response;
    const handler = module.exports({ sendJson: (_res, status, payload) => { response = { status, payload }; } });
    const req = new EventEmitter();
    Object.assign(req, { method: "POST", url: `/api/osm/reviews/review-1/${action}`, headers: {}, authUserId: 7 });
    const handled = handler(req, {});
    req.emit("data", JSON.stringify(body));
    req.emit("end");
    await handled;
    assert.equal(response.status, 200);
    assert.equal(response.payload.status, action === "reject" ? "rejected" : action === "hold" ? "held" : "pending");
    assert.equal(response.payload.osmSent, false);
    const expectedValue = String(body.reason || body.note || "").trim();
    assert.equal(calls.find(call => call.sql.startsWith("UPDATE osmchange.review_queue")).params[0], expectedValue);
    const event = calls.find(call => call.sql.includes("INSERT INTO osmchange.review_events"));
    assert.equal(event.params[1], action === "reject" ? "rejected" : action === "hold" ? "held" : "admin_note_saved");
    assert.deepEqual(JSON.parse(event.params[3]), action === "reject" ? { reason: expectedValue } : { note: expectedValue });
    assert.equal(calls.at(-1).sql, "COMMIT");
    await handler({ method: "GET", url: "/api/osm/reviews?status=all", headers: {}, authUserId: 7 }, {});
    assert.equal(response.status, 200);
    assert.equal(response.payload.reviews[0].admin_note, action === "reject" ? "existing note" : expectedValue);
  }
});
