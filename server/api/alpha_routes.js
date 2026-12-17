"use strict";

const {createDbPool} = require("../db");
const positiveId = value => /^[1-9]\d{0,17}$/.test(String(value)) ? String(value) : null;
const sessionId = value => typeof value === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null;

async function readBody(req) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 16384) throw new Error("invalid_route");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("invalid_route"); }
}

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length > 100) throw new Error("invalid_route");
  const keys = new Set();
  return items.map(item => {
    const sid = sessionId(item?.sessionId);
    const pid = positiveId(item?.pointId);
    const key = sid || pid;
    if (!key || Boolean(sid) === Boolean(pid) || keys.has(key)) throw new Error("invalid_route");
    keys.add(key);
    return [sid,pid];
  });
}

function normalizeRecipients(values, actor) {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > 30) throw new Error("invalid_route");
  const ids = values.map(positiveId);
  if (ids.some(id => !id || id === actor) || new Set(ids).size !== ids.length) {
    throw new Error("invalid_route");
  }
  // 複数の共有先に対するロック取得順をそろえる。
  return ids.sort();
}

module.exports = function createAlphaRoutes({sendJson,pool = createDbPool().pool}) {
  return async function handleAlphaRoutes(req,res) {
    const actor = positiveId(req.authUserId);
    if (!actor) return sendJson(res,401,{error:"unauthorized"});
    if (!pool) return sendJson(res,503,{error:"database_unavailable"});
    try {
      if (req.method === "GET") {
        const displayOnly = new URL(req.url || "/", "http://localhost").searchParams.get("display") === "1";
        const [routes] = await pool.query(`SELECT r.id::text id,r.name,r.owner_id::text "ownerId",
          u.username "ownerName",u.icon_url "ownerIcon",r.created_at "createdAt",
          (r.owner_id=viewer.id) "canManage",COALESCE(items.payload,'[]'::jsonb) items,
          COALESCE(items.hidden,false) "hasHiddenItems",
          (display_pref.route_id IS NOT NULL) "showOnMap",
          EXISTS (SELECT FROM sharing.contacts c WHERE c.owner_id=viewer.id AND c.peer_id=r.owner_id AND c.blocked) "ownerBlocked",
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object('id',recipient.user_id::text,'username',recipient.username)
              ORDER BY recipient.username,recipient.user_id)
            FROM sharing.route_grants g JOIN login.users recipient ON recipient.user_id=g.recipient_id
            WHERE g.route_id=r.id
          ),'[]'::jsonb) recipients
          FROM sharing.routes r JOIN login.users u ON u.user_id=r.owner_id
          CROSS JOIN (SELECT ?::bigint AS id) viewer
          ${displayOnly ? "JOIN" : "LEFT JOIN"} sharing.route_display_preferences display_pref
            ON display_pref.user_id=viewer.id AND display_pref.route_id=r.id
          LEFT JOIN LATERAL (
            SELECT jsonb_agg(
              CASE WHEN i.session_id IS NOT NULL THEN jsonb_build_object('sessionId',i.session_id,
                'geometry',ST_AsGeoJSON(ST_Simplify(sp.geom::geometry,0.000002,true),6)::jsonb,
                'createdAt',sp.created_at,'mine',s.user_id=viewer.id)
              ELSE jsonb_build_object('pointId',i.point_id::text,'geometry',ST_AsGeoJSON(p.geom::geometry,6)::jsonb,
                'createdAt',p.created_at,'mine',p.created_by=viewer.id) END ORDER BY i.ordinal
            ) FILTER (WHERE acl.visible) payload, bool_or(NOT acl.visible) hidden
            FROM sharing.route_items i
            CROSS JOIN LATERAL (SELECT sharing.route_item_visible(viewer.id,i.session_id,i.point_id) IS TRUE visible) acl
            LEFT JOIN tactile.sessions s ON acl.visible AND s.session_id=i.session_id
            LEFT JOIN tactile.session_paths sp ON acl.visible AND sp.session_id=i.session_id
            LEFT JOIN roadinfo.road_info_point p ON acl.visible AND p.id=i.point_id
            WHERE i.route_id=r.id
          ) items ON true WHERE r.owner_id=viewer.id OR EXISTS (
            SELECT FROM sharing.route_grants g WHERE g.route_id=r.id AND g.recipient_id=viewer.id)
          ORDER BY r.created_at DESC NULLS LAST,r.id DESC`,[actor]);
        return sendJson(res,200,{routes});
      }
      if (req.method !== "POST") return sendJson(res,405,{error:"method_not_allowed"});
      const body = await readBody(req);
      const action = body?.action;
      const rid = positiveId(body?.routeId);
      const peer = positiveId(body?.peerId);
      if (action === "set-display") {
        if (!rid || typeof body.enabled !== "boolean") throw new Error("invalid_route");
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          // 共有解除・削除のトランザクションと同じ経路のロックを使う。
          const [visible] = await conn.query(`SELECT 1 FROM sharing.routes r WHERE r.id=?
            AND (r.owner_id=? OR EXISTS (SELECT FROM sharing.route_grants g
              WHERE g.route_id=r.id AND g.recipient_id=?)) FOR UPDATE OF r`,[rid,actor,actor]);
          if (!visible.length) throw new Error("route_not_found");
          // ロック待ち中に共有が解除された場合にも、新しいスナップショットで拒否する。
          const [currentAccess] = await conn.query(`SELECT 1 FROM sharing.routes r WHERE r.id=?
            AND (r.owner_id=? OR EXISTS (SELECT FROM sharing.route_grants g
              WHERE g.route_id=r.id AND g.recipient_id=?))`,[rid,actor,actor]);
          if (!currentAccess.length) throw new Error("route_not_found");
          if (body.enabled) {
            await conn.query(`INSERT INTO sharing.route_display_preferences(user_id,route_id) VALUES(?,?)
              ON CONFLICT DO NOTHING RETURNING route_id`,[actor,rid]);
          } else {
            await conn.query("DELETE FROM sharing.route_display_preferences WHERE user_id=? AND route_id=?",[actor,rid]);
          }
          await conn.commit();
          return sendJson(res,200,{success:true,id:rid,showOnMap:body.enabled});
        } catch(error) {
          await conn.rollback();
          throw error;
        } finally { conn.release(); }
      }
      if (!["create","update","delete","share","unshare"].includes(action) ||
          (action !== "create" && !rid) || (["share","unshare"].includes(action) && !peer)) {
        throw new Error("invalid_route");
      }
      const name = typeof body.name === "string" ? body.name.trim() : null;
      if ((action === "create" || (action === "update" && "name" in body)) &&
          (!name || [...name].length > 100)) throw new Error("invalid_route");
      const items = action === "create" ? normalizeItems(body.items) :
        action === "update" && "items" in body ? normalizeItems(body.items) : null;
      if (action === "create" && !items.length) throw new Error("invalid_route");
      if (!["create","update"].includes(action) && "recipientIds" in body) throw new Error("invalid_route");
      const replaceRecipients = "replaceRecipientIds" in body;
      if (replaceRecipients && (action !== "update" || "recipientIds" in body)) throw new Error("invalid_route");
      const recipients = normalizeRecipients(replaceRecipients ? body.replaceRecipientIds : body.recipientIds,actor);

      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        let routeId = rid;
        let owner = actor;
        if (action === "create") {
          const [users] = await conn.query(`SELECT 1 FROM login.users WHERE user_id=? AND is_active
            AND is_pro AND NOT COALESCE(is_guest,false) FOR UPDATE`,[actor]);
          if (!users.length) throw new Error("route_creation_requires_pro");
          const [insert] = await conn.query("INSERT INTO sharing.routes(owner_id,name) VALUES(?,?) RETURNING id",[actor,name]);
          routeId = String(insert.insertId);
        } else {
          const [rows] = await conn.query(`SELECT owner_id::text FROM sharing.routes r WHERE id=?
            AND (owner_id=? OR (?='update' AND EXISTS(SELECT FROM sharing.route_grants g
              WHERE g.recipient_id=? AND g.route_id=r.id))) FOR UPDATE`,[rid,actor,action,actor]);
          if (!rows.length) throw new Error("route_not_found");
          owner = rows[0].owner_id;
          if ((replaceRecipients || recipients.length) && String(owner) !== actor) throw new Error("route_not_found");
        }
        let shared = false;
        if (action === "delete") await conn.query("DELETE FROM sharing.routes WHERE id=?",[routeId]);
        if (action === "share") {
          const [rows] = await conn.query("SELECT sharing.grant_route(?,?,?) AS shared",[actor,peer,routeId]);
          shared = rows[0]?.shared === true;
        }
        if (action === "unshare") await conn.query("DELETE FROM sharing.route_grants WHERE route_id=? AND recipient_id=?",[routeId,peer]);
        if (action === "update" && name) await conn.query("UPDATE sharing.routes SET name=? WHERE id=?",[name,routeId]);
        if (items) {
          let previousItems = new Set();
          // 見えない元記録を持つユーザーが並べ替えで意図せず削除することを防止。
          if (action === "update") {
            const [hidden] = await conn.query(`SELECT 1 FROM sharing.route_items WHERE route_id=?
              AND NOT sharing.route_item_visible(?,session_id,point_id) LIMIT 1`,[routeId,actor]);
            if (hidden.length) throw new Error("route_has_hidden_items");
            if (String(owner)!==actor) {
              const [existing] = await conn.query(
                "SELECT session_id::text AS id FROM sharing.route_items WHERE route_id=? AND session_id IS NOT NULL",[routeId]);
              previousItems = new Set(existing.map(row=>row.id));
            }
          }
          for (const [sid,pid] of items) {
            const [rows] = await conn.query("SELECT sharing.route_item_visible(?,?,?) visible",[actor,sid,pid]);
            if (!rows[0]?.visible) throw new Error("route_item_not_found");
            if (String(owner)!==actor) {
              const [ownerAccess]=await conn.query("SELECT sharing.route_item_visible(?,?,?) visible",[owner,sid,pid]);
              if(!ownerAccess[0]?.visible) {
                // 個別共有は、共同編集で新規追加した本人の道情報にだけ発生する。
                // 既存項目の共有解除を取り消したり、第三者の情報を再共有したりしない。
                if(!sid||previousItems.has(sid))throw new Error("route_item_not_visible_to_owner");
                const [granted] = await conn.query(`SELECT sharing.grant_record(user_id,?,session_id,NULL::bigint) AS shared
                  FROM tactile.sessions WHERE session_id=?::uuid AND user_id=? AND ended_at IS NOT NULL`,[owner,sid,actor]);
                if(granted[0]?.shared!==true)throw new Error("route_item_not_visible_to_owner");
              }
            }
          }
          await conn.query("DELETE FROM sharing.route_items WHERE route_id=?",[routeId]);
          for (const [index,[sid,pid]] of items.entries()) {
            await conn.query(`INSERT INTO sharing.route_items(route_id,ordinal,session_id,point_id)
              VALUES(?,?,?,?) RETURNING route_id`,[routeId,index+1,sid,pid]);
          }
        }
        // ブロック前の共有は残し、今回新たに選んだ相手だけを再審査する。
        let existingRecipients = new Set();
        if (replaceRecipients) {
          const [grants] = await conn.query("SELECT recipient_id::text AS id FROM sharing.route_grants WHERE route_id=?",[routeId]);
          existingRecipients = new Set(grants.map(row=>row.id));
          await conn.query("DELETE FROM sharing.route_grants WHERE route_id=? AND NOT (recipient_id=ANY(?::bigint[]))",
            [routeId,recipients]);
        }
        // 共有に失敗した場合、経路・項目・既存権限の変更もまとめて取り消す。
        for (const recipient of recipients) {
          if (existingRecipients.has(recipient)) continue;
          const [rows] = await conn.query("SELECT sharing.grant_route(?,?,?) AS shared",[actor,recipient,routeId]);
          if (rows[0]?.shared !== true) throw new Error("route_recipient_unavailable");
        }
        await conn.commit();
        return sendJson(res,200,{success:true,id:routeId,...(action==="share" ? {shared} : {})});
      } catch (error) {
        await conn.rollback();
        throw error;
      } finally { conn.release(); }
    } catch (error) {
      const status = { invalid_route:400, route_creation_requires_pro:403, route_not_found:404,
        route_item_not_found:404,route_has_hidden_items:409,route_recipient_unavailable:409,
        route_item_not_visible_to_owner:409 }[error.message];
      if (status) return sendJson(res,status,{error:error.message});
      console.error("[alpha_routes]",error.code || "request_failed");
      return sendJson(res,500,{error:"route_failed"});
    }
  };
};
