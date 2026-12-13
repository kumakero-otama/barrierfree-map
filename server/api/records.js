const { createDbPool } = require("../db");
const { resolveAuthenticatedUserId } = require("../auth_user");
const { ensureProTagSchema } = require("../pro_record_policy");
const { buildPublicRoadOverlay } = require("../alpha_road_overlay");

// 保存済み経路一覧を返す API ハンドラを生成し、必要なら認証ユーザーで絞り込む。
function createRecordsHandler({ sendJson }) {
  const alpha = process.env.STEPBY_ALPHA_AUTH === "true";
  const dbResult = createDbPool();
  const pool = dbResult.pool;
  const dbError = dbResult.error;

  if (dbError) {
    console.warn("records_handler_db_init_failed", dbError.message);
  } else if (!pool) {
    console.warn("records_handler_no_pool");
  }

  // 保存済みの経路ライン（session_paths）を地図描画用に返す。
  return async function handleRecords(req, res) {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    // DB接続がない場合
    if (!pool) {
      sendJson(res, 503, { error: "database_unavailable" });
      return;
    }

    try {
      await ensureProTagSchema(pool);
      const url = new URL(req.url, `http://${req.headers.host}`);
      const centerLat = Number(url.searchParams.get("centerLat"));
      const centerLng = Number(url.searchParams.get("centerLng"));
      const radiusKm = Number(url.searchParams.get("radiusKm"));
      const mineOnly = url.searchParams.get("mine") === "1";
      const visibility = alpha ? url.searchParams.get("visibility") : null;
      const currentUserId = await resolveAuthenticatedUserId(req, pool);
      if (!currentUserId) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      // 基本は全経路を取得し、検索条件があれば同じ SQL に WHERE を積み増していく。
      const sharedContent = alpha ? "OR shared.session_id IS NOT NULL" : "";
      let query = `
        SELECT
          sp.session_id,
          s.user_id,
          source,
          sp.created_at,
          ST_AsGeoJSON(sp.geom) AS geom_geojson,
          ${alpha ? "s.publication_level, (shared.session_id IS NOT NULL) AS is_shared," : ""}
          CASE WHEN s.user_id = ? ${sharedContent}
            THEN COALESCE(tag_info.all_tags,
              CASE WHEN migrated.record_id IS NOT NULL THEN ARRAY['点字ブロック']::text[] ELSE ARRAY[]::text[] END)
            ELSE COALESCE(tag_info.public_tags,
              CASE WHEN migrated.record_id IS NOT NULL THEN ARRAY['点字ブロック']::text[] ELSE ARRAY[]::text[] END)
          END AS tags,
          CASE WHEN s.user_id = ? ${sharedContent}
            THEN COALESCE(tag_info.all_tag_codes,
              CASE WHEN migrated.record_id IS NOT NULL THEN ARRAY['tactile_paving']::text[] ELSE ARRAY[]::text[] END)
            ELSE COALESCE(tag_info.public_tag_codes,
              CASE WHEN migrated.record_id IS NOT NULL THEN ARRAY['tactile_paving']::text[] ELSE ARRAY[]::text[] END)
          END AS tag_codes,
          osm_link.osm_status,
          CASE WHEN COALESCE(tag_info.has_private,FALSE) AND NOT COALESCE(tag_info.has_public,FALSE)
            THEN 'pro_private' ELSE 'stepby_tactile' END AS record_class
        FROM tactile.session_paths sp
        LEFT JOIN tactile.sessions s ON s.session_id = sp.session_id
        LEFT JOIN osmchange.record_links osm_link ON osm_link.record_id = sp.session_id
        LEFT JOIN migration.legacy_record_sources migrated ON migrated.record_id = sp.session_id
        ${alpha ? `LEFT JOIN LATERAL (
          SELECT g.session_id FROM sharing.grants g
          WHERE g.session_id=s.session_id AND g.recipient_id=? AND s.ended_at IS NOT NULL LIMIT 1
        ) AS shared ON TRUE` : ""}
        LEFT JOIN LATERAL (
          SELECT
            ARRAY_AGG(t.label_ja ORDER BY t.sort_order ASC, t.id ASC) AS all_tags,
            ARRAY_AGG(t.code ORDER BY t.sort_order ASC, t.id ASC) AS all_tag_codes,
            ARRAY_AGG(t.label_ja ORDER BY t.sort_order ASC, t.id ASC)
              FILTER (WHERE t.osm_exportable) AS public_tags,
            ARRAY_AGG(t.code ORDER BY t.sort_order ASC, t.id ASC)
              FILTER (WHERE t.osm_exportable) AS public_tag_codes,
            BOOL_OR(t.osm_exportable) AS has_public,
            BOOL_OR(NOT t.osm_exportable) AS has_private
          FROM tactile.session_tags st
          JOIN tactile.tags t ON t.id = st.tag_id
          WHERE st.session_id = sp.session_id
        ) AS tag_info ON TRUE
      `;
      const params = [currentUserId, currentUserId];
      if (alpha) params.push(currentUserId);
      const whereClauses = [];

      whereClauses.push("s.is_active = true");
      // 非公開タグだけの経路は、座標も含め所有者以外へ返さない。
      // 旧記録の公開扱いは、移行元が明示され、非公開タグがない場合だけ許可する。
      const legacyPublic = `COALESCE(tag_info.has_public, FALSE)
        OR (migrated.record_id IS NOT NULL AND NOT COALESCE(tag_info.has_private, FALSE))`;
      whereClauses.push(alpha
        ? `(s.user_id = ? OR (s.ended_at IS NOT NULL AND
            (shared.session_id IS NOT NULL OR s.publication_level=2))
            OR (s.publication_level IS NULL AND (${legacyPublic})))`
        : `(s.user_id = ? OR ${legacyPublic})`);
      params.push(currentUserId);
      if (visibility === "public") {
        whereClauses.push(`((s.publication_level=2 AND s.ended_at IS NOT NULL) OR
          (s.publication_level IS NULL AND (${legacyPublic})))`);
      } else if (visibility === "with-private") {
        // 通常の閲覧権限を維持しつつ、確定前の記録を表示対象に含めない。
        whereClauses.push(`(s.ended_at IS NOT NULL OR (s.publication_level IS NULL AND (${legacyPublic})))`);
      } else if (visibility === "my-private") {
        whereClauses.push(`s.user_id=? AND s.ended_at IS NOT NULL AND
          (s.publication_level=0 OR (s.publication_level IS NULL AND NOT (${legacyPublic})))`);
        params.push(currentUserId);
      }

      // 中心点と半径が揃っている場合だけ、PostGIS の距離検索を有効にする。
      if (Number.isFinite(centerLat) && Number.isFinite(centerLng) && Number.isFinite(radiusKm) && radiusKm > 0) {
        whereClauses.push(`
          ST_DWithin(
            sp.geom,
            ST_SetSRID(ST_MakePoint(?, ?), 4326)::geography,
            ?
          )
        `);
        params.push(centerLng, centerLat, radiusKm * 1000);
      }
      if (mineOnly) {
        // mine=1 のときは認証済みユーザーの経路だけへ制限する。
        whereClauses.push(alpha ? "(s.user_id = ? OR (s.ended_at IS NOT NULL AND shared.session_id IS NOT NULL))" : "s.user_id = ?");
        params.push(currentUserId);
      }

      if (whereClauses.length > 0) {
        query += ` WHERE ${whereClauses.join(" AND ")}`;
      }

      query += " ORDER BY sp.created_at DESC";

      const [paths] = await pool.query(query, params);
      let publicOverlay;
      const publicIds = alpha ? [...new Set(paths.filter(p => p.publication_level === 2).map(p => p.session_id))] : [];
      // 大きな範囲とメタデータを持たない過去データは元の表示を維持する。
      if (publicIds.length > 0 && publicIds.length <= 500) {
        try {
          const [snapshots] = await pool.query(`SELECT record_id,way_id,way_version,full_coordinates,
            segment_from,segment_to,tactile_side,original_tags FROM tactile.way_snapshots
            WHERE record_id=ANY(?::uuid[]) LIMIT 5001`, [publicIds]);
          if (snapshots.length <= 5000) publicOverlay = buildPublicRoadOverlay(paths,snapshots);
        } catch (error) {
          console.warn("alpha_road_overlay_fallback", error.code || "query_failed");
        }
      }

      sendJson(res, 200, {
        success: true,
        count: paths.length,
        paths: paths,
        ...(publicOverlay ? {publicOverlay} : {})
      });
    } catch (err) {
      console.error("records_fetch_error", err.message);
      sendJson(res, 500, { error: "database_error", message: err.message });
    }
  };
}

module.exports = createRecordsHandler;
