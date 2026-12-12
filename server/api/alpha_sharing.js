"use strict";
const {createDbPool} = require("../db");

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error("invalid_body");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("invalid_body"); }
}
const id = value => /^[1-9]\d{0,17}$/.test(String(value)) ? String(value) : null;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
module.exports = function createAlphaSharing({sendJson, pool = createDbPool().pool}) {
  return async function handleAlphaSharing(req, res, url) {
    const actor = id(req.authUserId);
    if (!actor) return sendJson(res, 401, {error:"unauthorized"});
    if (!pool) return sendJson(res, 503, {error:"database_unavailable"});
    try {
      if (req.method === "GET" && url.pathname === "/api/alpha-sharing/users") {
        const query = (url.searchParams.get("q") || "").trim().slice(0, 50);
        const [users] = await pool.query(`SELECT u.user_id::text AS id,u.username,
          COALESCE(c.bookmarked,false) bookmarked,COALESCE(c.blocked,false) blocked
          FROM login.users u LEFT JOIN sharing.contacts c ON c.owner_id=? AND c.peer_id=u.user_id
          WHERE u.user_id<>? AND u.is_active AND NOT COALESCE(u.is_guest,false)
          AND CASE WHEN ?='' THEN c.bookmarked OR c.blocked ELSE strpos(lower(u.username),lower(?))>0 END
          ORDER BY u.username,u.user_id LIMIT 30`, [actor,actor,query,query]);
        return sendJson(res, 200, {users});
      }
      if (req.method !== "POST") return sendJson(res, 404, {error:"not_found"});
      const body = await readBody(req);
      const peer = id(body?.peerId);
      if (!peer || peer === actor) return sendJson(res, 400, {error:"invalid_peer"});
      const [peers] = await pool.query("SELECT 1 FROM login.users WHERE user_id=? AND is_active AND NOT COALESCE(is_guest,false)",[peer]);
      if (!peers.length) return sendJson(res, 404, {error:"peer_not_found"});
      if (url.pathname === "/api/alpha-sharing/contact" && typeof body.enabled === "boolean") {
        if (body.kind === "blocked") await pool.query("SELECT sharing.set_block(?,?,?)", [actor,peer,body.enabled]);
        else if (body.kind === "bookmarked") await pool.query(`INSERT INTO sharing.contacts(owner_id,peer_id,bookmarked)
          VALUES(?,?,?) ON CONFLICT(owner_id,peer_id) DO UPDATE SET bookmarked=EXCLUDED.bookmarked RETURNING peer_id`,[actor,peer,body.enabled]);
        else return sendJson(res, 400, {error:"invalid_contact_kind"});
        return sendJson(res, 200, {success:true});
      }
      if (url.pathname === "/api/alpha-sharing/grant") {
        const session = typeof body.sessionId === "string" && uuid.test(body.sessionId) ? body.sessionId : null;
        const point = id(body.pointId);
        if (Boolean(session) === Boolean(point)) return sendJson(res, 400, {error:"invalid_record"});
        const [rows] = await pool.query("SELECT sharing.grant_record(?,?,?::uuid,?::bigint) AS shared",[actor,peer,session,point]);
        return sendJson(res, 200, {shared: rows[0]?.shared === true});
      }
      return sendJson(res, 400, {error:"invalid_action"});
    } catch (error) {
      if (error.message === "invalid_body") return sendJson(res, 400, {error:"invalid_body"});
      console.error("[alpha_sharing]", error.code || "request_failed");
      return sendJson(res, 500, {error:"sharing_failed"});
    }
  };
};
