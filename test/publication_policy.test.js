"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {newRecordDefaults, validatePublication} = require("../server/publication_policy");

test("公開範囲の選択肢と作成権限を全組合せで確認する", () => {
  const matrix = {
    tactile: [[2], [0, 2]],
    proRoad: [[], [0]],
    location: [[0, 1], [0, 1]],
    route: [[], [0]],
  };
  for (const [kind, modes] of Object.entries(matrix)) {
    for (const pro of [false, true]) {
      for (const level of [0, 1, 2, 3, "2", null]) {
        assert.equal(validatePublication(kind, pro, level), modes[Number(pro)].includes(level));
      }
    }
  }
  assert.equal(validatePublication("__proto__", true, 2), false);
});

test("モード切替用の既定値は毎回新しく生成する", () => {
  const pro = newRecordDefaults(true);
  pro.location = 1;
  pro.tactile = 0;
  assert.equal(newRecordDefaults(false).location, 1);
  assert.deepEqual(newRecordDefaults(true), {tactile: 2, proRoad: 0, location: 0, route: 0});
});
