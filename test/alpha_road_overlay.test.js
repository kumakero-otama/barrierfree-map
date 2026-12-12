"use strict";
const assert = require("node:assert/strict");
const {buildPublicRoadOverlay} = require("../server/alpha_road_overlay");
const path = (id,level=2) => ({session_id:id, publication_level:level,
  record_class:"stepby_tactile", tag_codes:["tactile_paving"]});
const segment = (id,from,to,side="left") => ({
  record_id:id,way_id:"10",way_version:1,full_coordinates:[[0,0],[1,0],[2,0]],
  segment_from:{kind:"projection",segmentIndex:0,fraction:from},
  segment_to:{kind:"projection",segmentIndex:0,fraction:to},
  tactile_side:side,original_tags:{highway:"residential"}
});
const result = buildPublicRoadOverlay(
  [path("a"),path("b"),path("private",0),path("otherSide"),path("gap"),path("unknown")],
  [segment("a",0,.4),segment("b",.2,.6),segment("private",.5,.8),
    segment("otherSide",.5,.7,"right"),segment("gap",.8,.95),segment("unknown",.5,.9,null)]
);
assert.deepEqual(result.coveredSessionIds,["a","b","otherSide","gap"]);
assert.deepEqual(result.lines,[[[0,0],[.6,0]],[[.8,0],[.95,0]],[[.5,0],[.7,0]]]);
console.log("alpha public Way intervals preserve gaps, sides, original records and private scope");
