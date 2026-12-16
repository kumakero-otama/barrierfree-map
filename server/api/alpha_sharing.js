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
      if (url.pathname === "/api/alpha-sharing/defaults") {
        if (req.method === "GET") {
          const [rows] = await pool.query("SELECT * FROM sharing.record_defaults(?)",[actor]);
          return rows.length ? sendJson(res, 200, rows[0].is_pro ? rows[0] : {...rows[0],tactile_level:2,location_level:1}) : sendJson(res, 404, {error:"user_not_found"});
        }
        if (req.method !== "POST") return sendJson(res, 405, {error:"method_not_allowed"});
        const body = await readBody(req);
        if (![0,2].includes(body?.tactileLevel) || ![0,1].includes(body?.locationLevel)) {
          return sendJson(res, 400, {error:"invalid_publication_level"});
        }
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          const [users] = await conn.query("SELECT is_pro FROM login.users WHERE user_id=? AND is_active FOR UPDATE",[actor]);
          if (users[0]?.is_pro !== true) {
            await conn.rollback();
            return sendJson(res, 403, {error:"publication_level_not_allowed"});
          }
          await conn.query(`INSERT INTO sharing.publication_defaults(user_id,tactile_level,location_level)
            VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET tactile_level=EXCLUDED.tactile_level,
            location_level=EXCLUDED.location_level RETURNING user_id`,[actor,body.tactileLevel,body.locationLevel]);
          await conn.commit();
          return sendJson(res, 200, {success:true});
        } catch (error) {
          await conn.rollback();
          throw error;
        } finally { conn.release(); }
      }
      const body = req.method === "POST" ? await readBody(req) : null;
      if (url.pathname === "/api/alpha-sharing/replace-recipients") {
        if (req.method !== "POST") return sendJson(res,405,{error:"method_not_allowed"});
        const session = typeof body?.sessionId === "string" && uuid.test(body.sessionId) ? body.sessionId : null;
        const point = id(body?.pointId);
        if (Boolean(session) === Boolean(point) || (session && body.pointId != null) || (point && body.sessionId != null)) {
          return sendJson(res,400,{error:"invalid_record"});
        }
        const recipients = Array.isArray(body?.recipientIds) ? body.recipientIds.map(id) : null;
        if (!recipients || recipients.length > 30 || recipients.some(peer=>!peer || peer===actor)
          || new Set(recipients).size !== recipients.length) return sendJson(res,400,{error:"invalid_recipients"});
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          const [owned] = session
            ? await conn.query(`SELECT 1 FROM tactile.sessions s JOIN login.users u ON u.user_id=s.user_id
              WHERE s.session_id=?::uuid AND s.user_id=? AND s.is_active AND s.ended_at IS NOT NULL
                AND u.is_active AND u.is_pro AND NOT COALESCE(u.is_guest,false) FOR UPDATE OF s`,[session,actor])
            : await conn.query(`SELECT 1 FROM roadinfo.road_info_point p JOIN login.users u ON u.user_id=p.created_by
              WHERE p.id=?::bigint AND p.created_by=? AND p.status <> 'deleted'
                AND u.is_active AND u.is_pro AND NOT COALESCE(u.is_guest,false) FOR UPDATE OF p`,[point,actor]);
          if (!owned.length) {
            await conn.rollback();
            return sendJson(res,404,{error:"record_not_found"});
          }
          const [grants] = await conn.query(`SELECT recipient_id::text AS id FROM sharing.grants
            WHERE session_id=?::uuid OR point_id=?::bigint FOR UPDATE`,[session,point]);
          const existing = new Set(grants.map(grant=>grant.id));
          // 既存の共有は通知も含めて維持し、新規追加だけをブロック判定する。
          for (const peer of recipients.slice().sort((a,b)=>a.length-b.length||a.localeCompare(b))) {
            if (existing.has(peer)) continue;
            const [rows] = await conn.query("SELECT sharing.grant_record(?,?,?::uuid,?::bigint) AS shared",[actor,peer,session,point]);
            if (rows[0]?.shared !== true) {
              await conn.rollback();
              return sendJson(res,409,{error:"recipient_unavailable"});
            }
          }
          await conn.query(`DELETE FROM sharing.grants WHERE (session_id=?::uuid OR point_id=?::bigint)
            AND NOT (recipient_id=ANY(?::bigint[]))`,[session,point,recipients]);
          await conn.commit();
          return sendJson(res,200,{success:true});
        } catch (error) {
          await conn.rollback();
          throw error;
        } finally { conn.release(); }
      }
      if (url.pathname === "/api/alpha-sharing/notices") {
        if (req.method === "GET") {
          const [notices]=await pool.query(`SELECT g.notice_id AS id, u.username AS sender,
            p.id::text AS "pointId",s.session_id::text AS "sessionId",
            CASE WHEN g.point_id IS NULL THEN 'path' ELSE 'place' END AS kind
            FROM sharing.grants g
            LEFT JOIN roadinfo.road_info_point p ON p.id=g.point_id AND p.status <> 'deleted'
            LEFT JOIN tactile.sessions s ON s.session_id=g.session_id AND s.is_active AND s.ended_at IS NOT NULL
            JOIN login.users u ON u.user_id=COALESCE(p.created_by,s.user_id) AND u.is_active
            WHERE g.recipient_id=? AND g.notice_pending
            ORDER BY g.notice_created_at,g.notice_id LIMIT 10`,[actor]);
          return sendJson(res,200,{notices});
        }
        if (req.method === "POST") {
          const ids=body?.ids;
          if (!Array.isArray(ids) || !ids.length || ids.length>10 || !ids.every(value=>typeof value==="string"&&uuid.test(value))) {
            return sendJson(res,400,{error:"invalid_notice_ids"});
          }
          await pool.query("UPDATE sharing.grants SET notice_pending=false WHERE recipient_id=? AND notice_id=ANY(?::uuid[])",[actor,ids]);
          return sendJson(res,200,{success:true});
        }
        return sendJson(res,405,{error:"method_not_allowed"});
      }
      if (url.pathname === "/api/alpha-sharing/session-publication" && req.method === "POST") {
        const session = body?.sessionId;
        const level = body?.publicationLevel;
        if (typeof session !== "string" || !uuid.test(session) || ![0,2].includes(level)) {
          return sendJson(res,400,{error:"invalid_record"});
        }
        const [rows] = await pool.query(`WITH changed AS (
          UPDATE tactile.sessions s SET publication_level=?
          FROM login.users u WHERE s.session_id=?::uuid AND s.user_id=? AND u.user_id=s.user_id
            AND u.is_active AND u.is_pro AND s.is_active AND s.ended_at IS NOT NULL
            AND EXISTS(SELECT FROM tactile.session_tags st JOIN tactile.tags t ON t.id=st.tag_id
              WHERE st.session_id=s.session_id AND t.osm_exportable)
            AND NOT EXISTS(SELECT FROM osmchange.record_links l WHERE l.record_id=s.session_id
              AND l.osm_status IN ('merged','revert_draft'))
          RETURNING s.publication_level)
          SELECT publication_level FROM changed`,[level,session,actor]);
        if (!rows.length) return sendJson(res,403,{error:"publication_change_not_allowed"});
        return sendJson(res,200,{publicationLevel:rows[0].publication_level});
      }
      if (url.pathname === "/api/alpha-sharing/session-recipients" && req.method === "GET") {
        const session = url.searchParams.get("sessionId");
        if (!uuid.test(session || "")) return sendJson(res,400,{error:"invalid_record"});
        const [rows] = await pool.query(`SELECT jsonb_build_object('id',owner.user_id::text,'username',owner.username) AS owner,
          EXISTS (SELECT FROM sharing.contacts c WHERE c.owner_id=? AND c.peer_id=owner.user_id AND c.blocked) AS "ownerBlocked", COALESCE(
          jsonb_agg(jsonb_build_object('id',u.user_id::text,'username',u.username) ORDER BY u.username,u.user_id)
            FILTER (WHERE u.user_id IS NOT NULL),'[]'::jsonb) AS users
          FROM tactile.sessions s JOIN login.users owner ON owner.user_id=s.user_id
          LEFT JOIN sharing.grants g ON g.session_id=s.session_id
          LEFT JOIN login.users u ON u.user_id=g.recipient_id
          WHERE s.session_id=?::uuid AND s.is_active AND s.ended_at IS NOT NULL AND owner.is_active
            AND ((s.user_id=? AND owner.is_pro) OR EXISTS (
              SELECT FROM sharing.grants mine WHERE mine.session_id=s.session_id AND mine.recipient_id=?))
          GROUP BY s.session_id,owner.user_id,owner.username`,[actor,session,actor,actor]);
        return rows.length ? sendJson(res,200,rows[0]) : sendJson(res,404,{error:"record_not_found"});
      }
      const isBlockRequest=req.method==="POST"&&url.pathname==="/api/alpha-sharing/contact"&&body?.kind==="blocked";
      if (isBlockRequest) {
        const [users]=await pool.query("SELECT 1 FROM login.users WHERE user_id=? AND is_active AND NOT COALESCE(is_guest,false)",[actor]);
        if(!users.length)return sendJson(res,403,{error:"account_required"});
      } else if (["/api/alpha-sharing/users", "/api/alpha-sharing/contact"].includes(url.pathname)) {
        const [pro] = await pool.query("SELECT 1 FROM login.users WHERE user_id=? AND is_active AND is_pro",[actor]);
        if (!pro.length) return sendJson(res, 403, {error:"pro_mode_required"});
      }
      if (req.method === "GET" && url.pathname === "/api/alpha-sharing/users") {
        const query = (url.searchParams.get("q") || "").trim().slice(0, 50);
        const proPicker = url.searchParams.get("mode") === "pro";
        const [users] = await pool.query(`SELECT u.user_id::text AS id,u.username,
          COALESCE(c.bookmarked,false) bookmarked,COALESCE(c.blocked,false) blocked
          FROM login.users u LEFT JOIN sharing.contacts c ON c.owner_id=? AND c.peer_id=u.user_id
          WHERE u.user_id<>? AND u.is_active AND NOT COALESCE(u.is_guest,false)
          AND (?::boolean=false OR (u.is_pro AND NOT COALESCE(c.blocked,false)))
          AND CASE WHEN ?='' THEN ?::boolean OR c.bookmarked OR c.blocked ELSE strpos(lower(u.username),lower(?))>0 END
          ORDER BY COALESCE(c.bookmarked,false) DESC,u.username,u.user_id LIMIT 30`, [actor,actor,proPicker,query,proPicker,query]);
        return sendJson(res, 200, {users});
      }
      if (req.method === "GET" && url.pathname === "/api/alpha-sharing/point-recipients") {
        const point = id(url.searchParams.get("pointId"));
        if (!point) return sendJson(res,400,{error:"invalid_record"});
        const [rows] = await pool.query(`SELECT jsonb_build_object('id',owner.user_id::text,'username',owner.username) AS owner,
          EXISTS (SELECT FROM sharing.contacts c WHERE c.owner_id=? AND c.peer_id=owner.user_id AND c.blocked) AS "ownerBlocked", COALESCE(
          jsonb_agg(jsonb_build_object('id',u.user_id::text,'username',u.username) ORDER BY u.username,u.user_id)
            FILTER (WHERE u.user_id IS NOT NULL),'[]'::jsonb) AS users
          FROM roadinfo.road_info_point p JOIN login.users owner ON owner.user_id=p.created_by
          LEFT JOIN sharing.grants g ON g.point_id=p.id
          LEFT JOIN login.users u ON u.user_id=g.recipient_id
          WHERE p.id=? AND p.status <> 'deleted' AND owner.is_active
            AND ((p.created_by=? AND owner.is_pro) OR EXISTS (
              SELECT FROM sharing.grants mine WHERE mine.point_id=p.id AND mine.recipient_id=?))
          GROUP BY p.id,owner.user_id,owner.username`,[actor,point,actor,actor]);
        if (!rows.length) return sendJson(res,404,{error:"record_not_found"});
        return sendJson(res,200,rows[0]);
      }
      if (req.method !== "POST") return sendJson(res, 404, {error:"not_found"});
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
      if (url.pathname === "/api/alpha-sharing/grant" || url.pathname === "/api/alpha-sharing/ungrant") {
        const session = typeof body.sessionId === "string" && uuid.test(body.sessionId) ? body.sessionId : null;
        const point = id(body.pointId);
        if (Boolean(session) === Boolean(point)) return sendJson(res, 400, {error:"invalid_record"});
        if (url.pathname.endsWith("/ungrant")) {
          const [removed] = await pool.query(`DELETE FROM sharing.grants g WHERE g.recipient_id=?
            AND ((g.session_id=?::uuid AND EXISTS (SELECT FROM tactile.sessions s WHERE s.session_id=g.session_id AND s.user_id=?))
              OR (g.point_id=?::bigint AND EXISTS (SELECT FROM roadinfo.road_info_point p WHERE p.id=g.point_id AND p.created_by=?)))`,
            [peer,session,actor,point,actor]);
          return sendJson(res, 200, {removed:removed.affectedRows > 0});
        }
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
