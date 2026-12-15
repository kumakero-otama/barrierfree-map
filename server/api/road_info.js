const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createDbPool } = require("../db");
const { resolveAuthenticatedUserId } = require("../auth_user");
const { loadRoadInfoConfig } = require("../road_info_config");
const { isRoadInfoAdmin, isPointOwner } = require("../road_info_authorization");
const { ROAD_INFO_MAX_BODY_BYTES } = require("../road_info_limits");

const UPLOAD_ROOT = path.join(__dirname, "..", "..", "uploads", "road_info_media");
// 完了はDB制約が許すhiddenへ寄せる（詳細・履歴を残し、地図一覧から除外）。
const COMPLETION_TAG_CODES = new Set(["complete", "completed", "done", "resolved", "inactive"]);
let submissionKeySchemaReady = null;

function ensureSubmissionKeySchema(pool) {
  if (!submissionKeySchemaReady) {
    submissionKeySchemaReady = pool.query(`CREATE TABLE IF NOT EXISTS roadinfo.submission_keys (
      user_id bigint NOT NULL,
      submission_key text NOT NULL,
      response_payload jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT NOW(),
      PRIMARY KEY(user_id, submission_key)
    )`).catch((error) => { submissionKeySchemaReady = null; throw error; });
  }
  return submissionKeySchemaReady;
}

// JSON ボディを受け取り、サイズ超過や JSON 不正を共通処理する。
function parseJsonBody(req, callback) {
  let done = false;
  const finish = (err, payload) => {
    if (done) {
      return;
    }
    done = true;
    callback(err, payload);
  };

  const chunks = [];
  let bodyBytes = 0;
  req.on("data", (chunk) => {
    if (done) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bodyBytes += buffer.length;
    if (bodyBytes > ROAD_INFO_MAX_BODY_BYTES) {
      chunks.length = 0;
      finish(new Error("payload_too_large"));
      return;
    }
    chunks.push(buffer);
  });
  req.on("end", () => {
    if (done) return;
    const body = Buffer.concat(chunks).toString("utf8");
    if (!body) {
      finish(null, {});
      return;
    }
    try {
      finish(null, JSON.parse(body));
    } catch {
      finish(new Error("invalid_json"));
    }
  });
  req.on("error", (err) => {
    finish(err);
  });
}

// タグID配列を「空文字除外 + 重複排除」で正規化する。
function sanitizeTagIds(rawTagIds) {
  if (!Array.isArray(rawTagIds)) {
    return [];
  }
  const tags = rawTagIds
    .map((tagId) => (typeof tagId === "string" ? tagId.trim() : ""))
    .filter(Boolean);
  return [...new Set(tags)];
}

// point.status に保存できる値を正規化する（未指定はnull）。
function normalizePointStatus(rawStatus) {
  if (rawStatus == null) {
    return null;
  }
  if (typeof rawStatus !== "string") {
    return null;
  }
  const normalized = rawStatus.trim().toLowerCase();
  // 旧クライアントとの互換性。inactiveはDBの許可値ではない。
  if (normalized === "inactive") return "hidden";
  if (normalized === "active" || normalized === "inactive" || normalized === "hidden" || normalized === "deleted") {
    return normalized;
  }
  return null;
}

// リクエストで受け取ったタグコードが完了扱いか判定する。
function isCompletionTagCode(rawCode) {
  if (typeof rawCode !== "string") {
    return false;
  }
  const code = rawCode.trim().toLowerCase();
  if (!code) {
    return false;
  }
  if (COMPLETION_TAG_CODES.has(code)) {
    return true;
  }
  return code === "完了";
}

// 選択タグの中に「完了扱い」を含むか判定する。
async function hasCompletionTag(conn, tagIds) {
  if (!Array.isArray(tagIds) || tagIds.length < 1) {
    return false;
  }
  const placeholders = tagIds.map(() => "?").join(", ");
  const [rows] = await conn.query(
    `SELECT code, label_ja
     FROM roadinfo.road_info_tag
     WHERE id IN (${placeholders})`,
    tagIds
  );
  const safeRows = Array.isArray(rows) ? rows : [];
  return safeRows.some((row) => {
    const code = String(row && row.code ? row.code : "").trim().toLowerCase();
    const labelJa = String(row && row.label_ja ? row.label_ja : "").trim();
    return COMPLETION_TAG_CODES.has(code) || labelJa.includes("完了");
  });
}

// ラベル文字列から英数字ベースのコード候補を作る。
function buildBaseCode(label) {
  const normalized = String(label || "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized || "tag";
}

// 指定コードが既存タグに存在するか確認する。
async function codeExists(conn, code) {
  const [rows] = await conn.query(
    "SELECT 1 FROM roadinfo.road_info_tag WHERE code = ? LIMIT 1",
    [code]
  );
  return Array.isArray(rows) && rows.length > 0;
}

// 重複しないタグコードを作る（base, base_2 ... の順に探索）。
async function buildUniqueCode(conn, label) {
  const base = buildBaseCode(label);
  if (!(await codeExists(conn, base))) {
    return base;
  }

  for (let i = 2; i <= 10000; i += 1) {
    const candidate = `${base}_${i}`;
    if (!(await codeExists(conn, candidate))) {
      return candidate;
    }
  }

  const fallback = `tag_${Date.now()}`;
  if (!(await codeExists(conn, fallback))) {
    return fallback;
  }
  throw new Error("tag_code_generation_failed");
}

// 指定タグコードを解決し、未登録タグはその場で追加して tag_id 配列を返す。
async function resolveOrCreateTagIds(conn, rawTagCodes) {
  const tagCodes = sanitizeTagIds(rawTagCodes);
  if (tagCodes.length < 1) {
    return { tagIds: [], createdTags: [] };
  }

  const placeholders = tagCodes.map(() => "?").join(", ");
  const [existingRows] = await conn.query(
    `SELECT id, code
     FROM roadinfo.road_info_tag
     WHERE code IN (${placeholders})`,
    tagCodes
  );

  const tagIdByCode = new Map(existingRows.map((row) => [row.code, row.id]));
  const missingCodes = tagCodes.filter((code) => !tagIdByCode.has(code));
  const createdTags = [];

  if (missingCodes.length > 0) {
    const [maxRows] = await conn.query(
      "SELECT COALESCE(MAX(sort_order), 0) AS max_sort_order FROM roadinfo.road_info_tag"
    );
    let nextSortOrder = Number(maxRows[0] && maxRows[0].max_sort_order) || 0;

    for (const rawCode of missingCodes) {
      const code = /^[a-z0-9_]+$/.test(rawCode) ? rawCode : await buildUniqueCode(conn, rawCode);
      const labelJa = rawCode;
      nextSortOrder += 1;

      const [insertedRows] = await conn.query(
        `WITH inserted AS (
           INSERT INTO roadinfo.road_info_tag (code, label_ja, sort_order, is_active)
           VALUES (?, ?, ?, true)
           ON CONFLICT (code)
           DO UPDATE SET label_ja = roadinfo.road_info_tag.label_ja
           RETURNING id, code
         )
         SELECT id, code FROM inserted`,
        [code, labelJa, nextSortOrder]
      );

      const inserted = Array.isArray(insertedRows) ? insertedRows[0] : null;
      if (!inserted || !inserted.id || !inserted.code) {
        throw new Error("tag_insert_failed");
      }
      tagIdByCode.set(rawCode, inserted.id);
      createdTags.push(inserted.code);
    }
  }

  return {
    tagIds: tagCodes.map((code) => tagIdByCode.get(code)).filter(Boolean),
    createdTags,
  };
}

// ユーザーが作成した active / hidden ポイント数を再集計して users テーブルへ反映する。
async function refreshUserRoadPostCount(conn, userId) {
  const safeUserId = Number(userId);
  if (!Number.isFinite(safeUserId) || safeUserId <= 0) {
    return;
  }

  await conn.query(
    `UPDATE login.users
     SET total_road_posts = COALESCE((
           SELECT COUNT(*)
           FROM roadinfo.road_info_point
           WHERE created_by = ?
             AND status IN ('active', 'hidden')
         ), 0),
         updated_at = NOW()
     WHERE user_id = ?`,
    [safeUserId, safeUserId]
  );
}

// data URL 形式の画像を検証し、保存可能なバイナリへ変換する。
function parseDataUrl(dataUrl, maxImageBytes) {
  if (typeof dataUrl !== "string") {
    throw new Error("invalid_image_data");
  }
  const match = dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    throw new Error("invalid_image_data");
  }
  const mimeType = match[1].toLowerCase();
  if (!mimeType.startsWith("image/")) {
    throw new Error("invalid_image_type");
  }
  if (match[2].length > 4 * Math.ceil(maxImageBytes / 3)) {
    throw new Error("image_too_large");
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(match[2])) {
    throw new Error("invalid_image_data");
  }
  const binary = Buffer.from(match[2], "base64");
  if (!binary.length) {
    throw new Error("invalid_image_data");
  }
  if (binary.length > maxImageBytes) {
    throw new Error("image_too_large");
  }
  return { mimeType, binary };
}

// MIME または元ファイル名から保存拡張子を決める。
function getExtension(name, mimeType) {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "image/gif") return "gif";
  const extFromName = path.extname(name || "").replace(".", "").toLowerCase();
  if (extFromName && /^[a-z0-9]+$/.test(extFromName)) {
    return extFromName;
  }
  return "bin";
}

// 道情報画像の保存先ディレクトリを用意する。
async function ensureUploadDir() {
  await fs.promises.mkdir(UPLOAD_ROOT, { recursive: true });
}

// 1枚の画像を保存し、公開URLを返す。
async function saveImage(image, index, maxImageBytes) {
  const { mimeType, binary } = parseDataUrl(image && image.dataUrl, maxImageBytes);
  const ext = getExtension(image && image.name, mimeType);
  const fileName = `${Date.now()}_${index}_${crypto.randomBytes(6).toString("hex")}.${ext}`;
  const absPath = path.join(UPLOAD_ROOT, fileName);
  await fs.promises.writeFile(absPath, binary);
  return {
    absPath,
    url: `/uploads/road_info_media/${fileName}`,
  };
}

// 投稿本文・位置・画像名などの私的情報はログに残さない。
function buildRoadInfoPayloadLog(body) {
  if (!body || typeof body !== "object") {
    return { validObject: false };
  }
  return {
    existingPoint: Number.isInteger(Number(body.pointId)) && Number(body.pointId) > 0,
    tagCount: Array.isArray(body.tagIds) ? body.tagIds.length : 0,
    detailBytes: typeof body.detail === "string" ? Buffer.byteLength(body.detail) : 0,
    imageCount: Array.isArray(body.images) ? body.images.length : 0,
  };
}

function createRoadInfoHandler({ sendJson }) {
  const alpha = process.env.STEPBY_ALPHA_AUTH === "true";
  const dbResult = createDbPool();
  const pool = dbResult.pool;
  const dbError = dbResult.error;

  if (dbError) {
    console.warn("[road_info] db_init_failed:", dbError.message);
  } else if (!pool) {
    console.warn("[road_info] db_pool_unavailable");
  }

  // 一覧取得・詳細取得・新規投稿をまとめて扱うAPI。
  return function handleRoadInfo(req, res) {
    if (req.method === "GET") {
      if (!pool) {
        sendJson(res, 503, { error: "database_unavailable" });
        return;
      }

      // GETは pointId の有無で「詳細」か「地図用一覧」かを切り替える。
      const requestUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pointId = Number(requestUrl.searchParams.get("pointId"));
      if (Number.isInteger(pointId) && pointId > 0) {
        pool.query(
          `SELECT id,
                  ST_Y(geom::geometry) AS lat,
                  ST_X(geom::geometry) AS lng,
                  status,
                  created_at${alpha ? `, publication_level, created_by,
                    EXISTS (SELECT FROM login.users u WHERE u.user_id=road_info_point.created_by AND u.is_active AND u.is_pro) AS owner_is_pro,
                    (SELECT u.username FROM login.users u WHERE u.user_id=road_info_point.created_by
                       AND EXISTS (SELECT FROM sharing.grants g WHERE g.point_id=road_info_point.id AND g.recipient_id=?))
                       AS shared_from_username,
                    EXISTS (SELECT FROM sharing.contacts c WHERE c.owner_id=? AND c.peer_id=road_info_point.created_by
                      AND c.blocked) AS shared_from_blocked` : ""}
           FROM roadinfo.road_info_point
           WHERE id = ? AND status <> 'deleted'
           ${alpha ? "AND (COALESCE(publication_level,1)=1 OR created_by=? OR EXISTS (SELECT FROM sharing.grants g WHERE g.point_id=road_info_point.id AND g.recipient_id=?))" : ""}
           LIMIT 1`,
          alpha ? [req.authUserId, req.authUserId, pointId, req.authUserId, req.authUserId] : [pointId]
        )
          .then(async ([pointRows]) => {
            if (!Array.isArray(pointRows) || pointRows.length < 1) {
              sendJson(res, 404, { error: "not_found" });
              return;
            }

            const point = pointRows[0];
            // 詳細表示用にタグ・投稿・画像を別テーブルから組み立てる。
            const [tagRows] = await pool.query(
              `SELECT t.id, t.code, t.label_ja
               FROM roadinfo.road_info_point_tag pt
               JOIN roadinfo.road_info_tag t ON t.id = pt.tag_id
               WHERE pt.point_id = ? AND t.is_active = true
               ORDER BY t.sort_order ASC, t.id ASC`,
              [pointId]
            );

            const [noteRows] = await pool.query(
              `SELECT n.id,
                      n.body,
                      n.created_at,
                      n.created_by,
                      u.username AS created_by_username,
                      u.icon_url AS created_by_icon_url
               FROM roadinfo.road_info_note n
               LEFT JOIN login.users u ON u.user_id = n.created_by
               WHERE n.point_id = ? AND n.is_deleted = false
               ORDER BY created_at DESC, id DESC`,
              [pointId]
            );

            const noteIds = noteRows.map((row) => row.id);
            let mediaRows = [];
            if (noteIds.length > 0) {
              const placeholders = noteIds.map(() => "?").join(", ");
              const [rows] = await pool.query(
                `SELECT id, note_id, media_type, url, created_at
                 FROM roadinfo.road_info_media
                 WHERE is_deleted = false AND note_id IN (${placeholders})
                 ORDER BY created_at ASC, id ASC`,
                noteIds
              );
              mediaRows = rows;
            }

            const mediaByNoteId = new Map();
            mediaRows.forEach((row) => {
              const list = mediaByNoteId.get(row.note_id) || [];
              list.push({
                id: row.id,
                mediaType: row.media_type,
                url: row.url,
                createdAt: row.created_at,
              });
              mediaByNoteId.set(row.note_id, list);
            });

            sendJson(res, 200, {
              success: true,
              point: {
                id: point.id,
                lat: Number(point.lat),
                lng: Number(point.lng),
                status: point.status,
                createdAt: point.created_at,
                ...(alpha ? {
                  publicationLevel: point.publication_level ?? 1,
                  createdBy: point.created_by || null,
                  sharedFromUsername: point.shared_from_username || null,
                  sharedFromBlocked: Boolean(point.shared_from_username && point.shared_from_blocked),
                  canManagePublication: point.owner_is_pro && String(point.created_by) === String(req.authUserId),
                } : {}),
                tags: tagRows.map((row) => ({
                  id: row.id,
                  code: row.code,
                  labelJa: row.label_ja,
                })),
                posts: noteRows.filter(row => !alpha || String(row.body || "").trim() || mediaByNoteId.get(row.id)?.length).map((row) => ({
                  id: row.id,
                  body: row.body,
                  createdAt: row.created_at,
                  createdBy: row.created_by || null,
                  authorUsername: row.created_by_username || null,
                  authorIconUrl: row.created_by_icon_url || null,
                  media: mediaByNoteId.get(row.id) || [],
                })),
              },
            });
          })
          .catch((err) => {
            console.error("[road_info] detail_error:", err.message);
            sendJson(res, 500, { error: "road_info_detail_failed" });
          });
        return;
      }

      const centerLat = Number(requestUrl.searchParams.get("centerLat"));
      const centerLng = Number(requestUrl.searchParams.get("centerLng"));
      const radiusKmRaw = Number(requestUrl.searchParams.get("radiusKm"));
      const radiusKm = Number.isFinite(radiusKmRaw) ? radiusKmRaw : 10;
      const routeSources = alpha && requestUrl.searchParams.get("routeSources") === "1";
      const mineOnly = routeSources || requestUrl.searchParams.get("mine") === "1";
      const visibility = alpha ? requestUrl.searchParams.get("visibility") : null;

      if (!Number.isFinite(centerLat) || !Number.isFinite(centerLng) || Math.abs(centerLat) > 90 || Math.abs(centerLng) > 180) {
        sendJson(res, 400, { error: "invalid_coordinates" });
        return;
      }
      if (!routeSources && (!Number.isFinite(radiusKm) || radiusKm <= 0)) {
        sendJson(res, 400, { error: "invalid_radius" });
        return;
      }

      // 地図用一覧は中心点 + 半径でactiveポイントのみ返す。
      const radiusMeters = Math.min(radiusKm, 20) * 1000;
      (async () => {
        let currentUserId = null;
        if (mineOnly) {
          currentUserId = await resolveAuthenticatedUserId(req, pool);
          if (!currentUserId) {
            sendJson(res, 401, { error: "unauthorized" });
            return;
          }
        }
        if (routeSources) {
          const [pro] = await pool.query("SELECT 1 FROM login.users WHERE user_id=? AND is_active AND is_pro",[currentUserId]);
          if (!pro.length) {
            sendJson(res,403,{error:"pro_mode_required"});
            return;
          }
        }

        const params = routeSources ? [] : [centerLng, centerLat, radiusMeters];
        let query = `SELECT
                       id,
                       ST_Y(geom::geometry) AS lat,
                       ST_X(geom::geometry) AS lng,
                       created_by
                       ${routeSources ? `, created_at, (SELECT array_agg(t.label_ja ORDER BY t.sort_order,t.id)
                         FROM roadinfo.road_info_point_tag pt JOIN roadinfo.road_info_tag t ON t.id=pt.tag_id
                         WHERE pt.point_id=road_info_point.id AND t.is_active) AS labels` : ""}
                     FROM roadinfo.road_info_point
                     WHERE status = 'active'
                       ${routeSources ? "" : `AND ST_DWithin(
                         geom,
                         ST_SetSRID(ST_MakePoint(?, ?), 4326)::geography,
                         ?
                       )`}`;
        if (mineOnly) {
          query += alpha ? " AND (created_by=? OR EXISTS (SELECT FROM sharing.grants mine WHERE mine.point_id=road_info_point.id AND mine.recipient_id=?))" : " AND created_by = ?";
          params.push(currentUserId);
          if (alpha) params.push(currentUserId);
        }
        if (alpha) {
          query += " AND (COALESCE(publication_level,1)=1 OR created_by=? OR EXISTS (SELECT FROM sharing.grants g WHERE g.point_id=road_info_point.id AND g.recipient_id=?))";
          params.push(req.authUserId,req.authUserId);
        }
        if (visibility === "public") query += " AND COALESCE(publication_level,1)=1";
        if (visibility === "my-private") {
          query += " AND publication_level=0 AND created_by=?";
          params.push(req.authUserId);
        }
        query += " ORDER BY created_at DESC LIMIT 3000";

        return pool.query(query, params);
      })()
        .then((queryResult) => {
          if (!queryResult) {
            return;
          }
          const [rows] = queryResult;
          sendJson(res, 200, {
            success: true,
            count: rows.length,
            points: rows.map((row) => ({
              id: row.id,
              lat: Number(row.lat),
              lng: Number(row.lng),
              createdBy: row.created_by == null ? null : Number(row.created_by),
              ...(routeSources ? {createdAt:row.created_at,tags:row.labels || []} : {}),
            })),
          });
        })
        .catch((err) => {
          console.error("[road_info] list_error:", err.message);
          sendJson(res, 500, { error: "road_info_list_failed" });
        });
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (!pool) {
      sendJson(res, 503, { error: "database_unavailable" });
      return;
    }

    // POSTは point + tag関連 + note + media を1トランザクションで保存する。
    parseJsonBody(req, async (parseErr, body) => {
      if (parseErr) {
        const code = parseErr.message === "payload_too_large" ? "payload_too_large" : "invalid_json";
        sendJson(res, code === "payload_too_large" ? 413 : 400, { error: code });
        return;
      }
      console.log("[road_info] received_payload:", JSON.stringify({
        ...buildRoadInfoPayloadLog(body), requestId: req.securityRequestId || null,
      }));

      const pointIdFromBody = Number(body && body.pointId);
      const lat = Number(body && body.lat);
      const lng = Number(body && body.lng);
      const detail = typeof body?.detail === "string" ? body.detail.trim() : "";
      const images = Array.isArray(body?.images) ? body.images : [];
      const tagCodes = sanitizeTagIds(body?.tagIds);
      const statusRequested = normalizePointStatus(body?.status);
      const submissionKeyRaw = String(req.headers["idempotency-key"] || body?.clientSubmissionId || "").trim();
      const submissionKey = /^[A-Za-z0-9:_-]{8,120}$/.test(submissionKeyRaw) ? submissionKeyRaw : null;
      const roadInfoConfig = loadRoadInfoConfig();
      const maxImageBytes = roadInfoConfig.imageMaxBytes;
      const hasExistingPointId = Number.isInteger(pointIdFromBody) && pointIdFromBody > 0;
      let userId = null;
      if (body && Object.prototype.hasOwnProperty.call(body, "status") && !statusRequested) {
        sendJson(res, 400, { error: "invalid_status" });
        return;
      }

      if (!hasExistingPointId) {
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
          sendJson(res, 400, { error: "invalid_coordinates" });
          return;
        }
      }

      // 不正画像はトランザクションやファイル作成を始める前に拒否する。
      try {
        for (const image of images) parseDataUrl(image && image.dataUrl, maxImageBytes);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }

      try {
        userId = await resolveAuthenticatedUserId(req, pool);
        if (!userId) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }

        if (!hasExistingPointId && !submissionKey) {
          sendJson(res, 400, { error: "missing_idempotency_key" });
          return;
        }

        await ensureSubmissionKeySchema(pool);

        await ensureUploadDir();
      } catch (err) {
        console.error("[road_info] upload_dir_error:", err.message);
        sendJson(res, 500, { error: "upload_dir_failed" });
        return;
      }

      const savedFiles = [];
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();

        if (!hasExistingPointId) {
          const [existingSubmissions] = await conn.query(
            "SELECT response_payload FROM roadinfo.submission_keys WHERE user_id = ? AND submission_key = ? LIMIT 1",
            [userId, submissionKey]
          );
          if (Array.isArray(existingSubmissions) && existingSubmissions.length) {
            await conn.commit();
            sendJson(res, 200, { ...existingSubmissions[0].response_payload, duplicate: true });
            return;
          }
        }

        let pointId = null;
        let pointOwnerUserId = userId;
        let currentPointStatus = "active";
        const changesPublication = alpha && hasExistingPointId && body.publicationLevel !== undefined;
        let pro = false;
        if (alpha && (!hasExistingPointId || changesPublication)) {
          const [users] = await conn.query("SELECT is_pro FROM login.users WHERE user_id=? AND is_active FOR UPDATE",[userId]);
          pro = users[0]?.is_pro === true;
          if (!pro && (changesPublication || (body.publicationLevel !== undefined && body.publicationLevel !== 1))) {
            throw new Error("point_state_forbidden");
          }
        }
        if (hasExistingPointId) {
          const [pointRows] = await conn.query(
            `SELECT id, created_by, status${alpha ? ", publication_level" : ""}
             FROM roadinfo.road_info_point
             WHERE id = ? AND status <> 'deleted'
             ${alpha ? "AND (COALESCE(publication_level,1)=1 OR created_by=? OR EXISTS (SELECT FROM sharing.grants g WHERE g.point_id=road_info_point.id AND g.recipient_id=?))" : ""}
             LIMIT 1
             FOR UPDATE`,
            alpha ? [pointIdFromBody, userId, userId] : [pointIdFromBody]
          );
          if (!Array.isArray(pointRows) || pointRows.length < 1) {
            throw new Error("point_not_found");
          }
          pointId = pointIdFromBody;
          pointOwnerUserId = Number(pointRows[0].created_by) || null;
          currentPointStatus = String(pointRows[0].status || "active");
          if (alpha && pointRows[0].publication_level === 0 && images.length) {
            throw new Error("private_media_not_available");
          }
          if (changesPublication) {
            if (pointOwnerUserId !== userId) throw new Error("point_state_forbidden");
            if (![0, 1].includes(body.publicationLevel)) throw new Error("invalid_publication_level");
            if (body.publicationLevel === 0) {
              const [media] = await conn.query(`SELECT 1 FROM roadinfo.road_info_note n
                JOIN roadinfo.road_info_media m ON m.note_id=n.id WHERE n.point_id=? LIMIT 1`, [pointId]);
              if (media.length || images.length) throw new Error("private_media_not_available");
            }
            await conn.query("UPDATE roadinfo.road_info_point SET publication_level=? WHERE id=? AND created_by=?",
              [body.publicationLevel, pointId, userId]);
          }
        } else {
          const level = alpha
            ? (pro ? (body.publicationLevel ?? (await conn.query("SELECT location_level FROM sharing.record_defaults(?)",[userId]))[0][0]?.location_level) : 1)
            : null;
          if (alpha && ![0,1].includes(level)) throw new Error("invalid_publication_level");
          // 写真URLの権限制御が整うまでは、非公開情報に公開URLを作らない。
          if (alpha && level === 0 && images.length) throw new Error("private_media_not_available");
          const [pointResult] = await conn.query(
            alpha ? `INSERT INTO roadinfo.road_info_point (geom,status,created_by,publication_level)
             VALUES (ST_SetSRID(ST_MakePoint(?, ?),4326)::geography,'active',?,?)` :
            `INSERT INTO roadinfo.road_info_point (geom, status, created_by)
             VALUES (ST_SetSRID(ST_MakePoint(?, ?), 4326)::geography, 'active', ?)`,
            alpha ? [lng,lat,userId,level] : [lng, lat, userId]
          );
          pointId = pointResult.insertId;
          if (!pointId) {
            throw new Error("point_insert_failed");
          }
        }

        const deleteOnly = statusRequested === "deleted";
        let resolvedTagIds = [];
        let createdTags = [];
        let completionByRequest = false;
        let completionByDb = false;
        if (!deleteOnly) {
          const resolved = await resolveOrCreateTagIds(conn, tagCodes);
          resolvedTagIds = resolved.tagIds;
          createdTags = resolved.createdTags;
          for (const tagId of resolvedTagIds) {
            await conn.query(
              `INSERT INTO roadinfo.road_info_point_tag (point_id, tag_id)
               VALUES (?, ?)
               ON CONFLICT (point_id, tag_id) DO NOTHING
               RETURNING point_id`,
              [pointId, tagId]
            );
          }
          completionByRequest = tagCodes.some(isCompletionTagCode);
          completionByDb = await hasCompletionTag(conn, resolvedTagIds);
        }
        let nextStatus = statusRequested;
        if (statusRequested !== "hidden" && statusRequested !== "deleted" && (completionByRequest || completionByDb)) {
          nextStatus = "hidden";
        }

        // コメント・タグ・画像の追記は他ユーザーにも許可する一方、地図から消える状態変更は
        // 作成者または環境変数で明示した管理者だけに限定する。
        const changesPointState = hasExistingPointId && nextStatus && nextStatus !== currentPointStatus;
        let stateChangeAsAdmin = false;
        if (changesPointState && !isPointOwner(pointOwnerUserId, userId)) {
          stateChangeAsAdmin = await isRoadInfoAdmin(conn, userId);
          if (!stateChangeAsAdmin) {
            throw new Error("point_state_forbidden");
          }
        }

        let noteId = null;
        if (!deleteOnly && (!alpha || detail || images.length)) {
          const [noteResult] = await conn.query(
            `INSERT INTO roadinfo.road_info_note (point_id, body, created_by, is_deleted)
             VALUES (?, ?, ?, false)`,
            [pointId, detail, userId]
          );
          noteId = noteResult.insertId;
          if (!noteId) {
            throw new Error("note_insert_failed");
          }

          for (let i = 0; i < images.length; i += 1) {
            const saved = await saveImage(images[i], i + 1, maxImageBytes);
            savedFiles.push(saved.absPath);
            await conn.query(
              `INSERT INTO roadinfo.road_info_media (note_id, media_type, url, created_by, is_deleted)
               VALUES (?, 'image', ?, ?, false)`,
              [noteId, saved.url, userId]
            );
          }
        }

        if (nextStatus) {
          // 所有者の場合は created_by もSQL条件に含め、検査と更新の間の競合を防ぐ。
          const [statusResult] = stateChangeAsAdmin
            ? await conn.query(
                `UPDATE roadinfo.road_info_point
                 SET status = ?, updated_at = NOW()
                 WHERE id = ?`,
                [nextStatus, pointId]
              )
            : await conn.query(
                `UPDATE roadinfo.road_info_point
                 SET status = ?, updated_at = NOW()
                 WHERE id = ? AND created_by = ?`,
                [nextStatus, pointId, userId]
              );
          if (changesPointState && (!statusResult || Number(statusResult.affectedRows) !== 1)) {
            throw new Error("point_state_forbidden");
          }
        } else {
          await conn.query(
            `UPDATE roadinfo.road_info_point
             SET updated_at = NOW()
             WHERE id = ?`,
            [pointId]
          );
        }

        if (!hasExistingPointId || nextStatus === "deleted") {
          await refreshUserRoadPostCount(conn, pointOwnerUserId);
        }

        let shared;
        if (alpha && !hasExistingPointId && body.sharePeerId !== undefined) {
          if (!/^[1-9]\d{0,17}$/.test(String(body.sharePeerId))) throw new Error("invalid_share_recipient");
          const [grants] = await conn.query("SELECT sharing.grant_record(?,?,NULL::uuid,?::bigint) AS shared",
            [userId, String(body.sharePeerId), pointId]);
          shared = grants[0]?.shared === true;
        }
        const responsePayload = {
          success: true,
          pointId,
          noteId,
          tagsCount: resolvedTagIds.length,
          createdTags,
          mediaCount: images.length,
          ...(shared === undefined ? {} : {shared}),
        };
        if (!hasExistingPointId) {
          await conn.query(
            "INSERT INTO roadinfo.submission_keys(user_id,submission_key,response_payload) VALUES(?,?,?::jsonb) RETURNING submission_key",
            [userId, submissionKey, JSON.stringify(responsePayload)]
          );
        }
        await conn.commit();
        sendJson(res, 201, responsePayload);
      } catch (err) {
        await conn.rollback();
        for (const absPath of savedFiles) {
          try {
            await fs.promises.unlink(absPath);
          } catch {
            // ignore cleanup failure
          }
        }
        if (err.message === "point_not_found") {
          sendJson(res, 404, { error: "point_not_found" });
          return;
        }
        if (err.message === "point_state_forbidden") {
          sendJson(res, 403, { error: "point_state_forbidden" });
          return;
        }
        if (["invalid_image_data", "invalid_image_type", "image_too_large", "invalid_publication_level", "private_media_not_available", "invalid_share_recipient"].includes(err.message)) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        console.error("[road_info] save_error:", err.message);
        sendJson(res, 500, { error: "road_info_save_failed" });
      } finally {
        conn.release();
      }
    });
  };
}

module.exports = createRoadInfoHandler;
