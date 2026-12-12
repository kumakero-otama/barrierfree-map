"use strict";

// 新規共有の可否。既存の共有許可を読み取る際には使わない。
const acceptNewShare = ({ recipientBlockedSender }) => !recipientBlockedSender;

// 有効な共有許可をDBで確認した結果だけを渡す。
const canEditRecordContent = ({ isCreator, hasShareGrant }) => isCreator === true || hasShareGrant === true;

// 同一Way・側・情報種別に揃えた距離区間。元記録には変更を加えない。
function publicRoadIntervals(records) {
  const intervals = records.filter(({ level, from, to }) =>
    [1, 2].includes(level) && Number.isFinite(from) && Number.isFinite(to) && from !== to
  ).map(({ from, to }) => [Math.min(from, to), Math.max(from, to)]).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const interval of intervals) {
    const last = merged.at(-1);
    if (last && interval[0] <= last[1]) last[1] = Math.max(last[1], interval[1]);
    else merged.push(interval);
  }
  return merged;
}

module.exports = { acceptNewShare, canEditRecordContent, publicRoadIntervals };
