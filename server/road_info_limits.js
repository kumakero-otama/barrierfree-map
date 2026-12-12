// Base64画像とJSON付帯情報を含む道情報POST専用の上限。他APIには適用しない。
const ROAD_INFO_MAX_BODY_BYTES = 30 * 1024 * 1024;

module.exports = { ROAD_INFO_MAX_BODY_BYTES };
