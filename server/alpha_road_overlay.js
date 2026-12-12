"use strict";
const {publicRoadIntervals} = require("./sharing_policy");
const walkways = new Set(["footway","path","pedestrian","steps","corridor"]);

function endpoint(value, count) {
  if (value?.kind === "node" && Number.isInteger(value.index) && value.index >= 0 && value.index < count) return value.index;
  if (value?.kind === "projection" && Number.isInteger(value.segmentIndex)
      && value.segmentIndex >= 0 && value.segmentIndex < count-1
      && Number.isFinite(value.fraction) && value.fraction >= 0 && value.fraction <= 1) return value.segmentIndex+value.fraction;
  return NaN;
}

function coordinateAt(coords, pos) {
  const low = Math.floor(pos), t = pos-low;
  return t === 0 ? coords[low] : coords[low].map((v,d) => v+(coords[low+1][d]-v)*t);
}

function buildPublicRoadOverlay(paths, snapshots) {
  const selected = new Set(paths.filter(p => p.publication_level === 2 &&
    p.record_class === "stepby_tactile" && p.tag_codes?.includes("tactile_paving")).map(p => p.session_id));
  const entries = new Map();
  for (const row of snapshots) {
    if (!selected.has(row.record_id)) continue;
    const items = entries.get(row.record_id) || [];
    items.push(row);
    entries.set(row.record_id,items);
  }
  const groups = new Map(), coveredSessionIds = [];
  for (const [sessionId, rows] of entries) {
    const spans = rows.map(row => {
      const coords = row.full_coordinates;
      if (!Array.isArray(coords) || coords.length < 2 || !coords.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) return null;
      const from = endpoint(row.segment_from,coords.length), to = endpoint(row.segment_to,coords.length);
      const side = row.tactile_side || (walkways.has(row.original_tags?.highway) || row.original_tags?.footway === "sidewalk" ? "independent" : null);
      if (!side || !Number.isFinite(from) || !Number.isFinite(to) || from === to) return null;
      // 別Version・別形状・反対側・左右不明は混ぜない。非公開は候補としない。
      return {key:JSON.stringify([row.way_id,row.way_version,side,coords]), coords, level:2,from,to};
    });
    if (spans.some(span => !span)) continue;
    coveredSessionIds.push(sessionId);
    for (const span of spans) {
      if (!groups.has(span.key)) groups.set(span.key,{coords:span.coords,intervals:[]});
      groups.get(span.key).intervals.push(span);
    }
  }
  const lines = [];
  for (const {coords,intervals} of groups.values()) {
    for (const [from,to] of publicRoadIntervals(intervals)) {
      lines.push([coordinateAt(coords,from),...coords.slice(Math.floor(from)+1,Math.ceil(to)),coordinateAt(coords,to)]);
    }
  }
  return {coveredSessionIds,lines};
}

module.exports = {buildPublicRoadOverlay};
