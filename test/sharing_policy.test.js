"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { acceptNewShare, canEditRecordContent, publicRoadIntervals } = require("../server/sharing_policy");

test("公開区間を結合し、非公開部分と未記録の隙間は追加しない", () => {
  const records = [{level: 1, from: 0, to: 5}, {level: 2, from: 8, to: 3},
    {level: 0, from: 7, to: 11}, {level: 1, from: 10, to: 14}];
  assert.deepEqual(publicRoadIntervals(records), [[0, 8], [10, 14]]);
  assert.deepEqual(publicRoadIntervals(records.filter(r => r.level === 0)), []);
  assert.equal(records[1].from, 8);
});

test("ブロック中は新規共有だけを拒否し、既存の共有先は内容を編集できる", () => {
  assert.equal(acceptNewShare({recipientBlockedSender: true}), false);
  assert.equal(acceptNewShare({recipientBlockedSender: false}), true);
  assert.equal(canEditRecordContent({hasShareGrant: true}), true);
  assert.equal(canEditRecordContent({isCreator: true}), true);
  assert.equal(canEditRecordContent({}), false);
});
