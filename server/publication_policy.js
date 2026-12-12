"use strict";

// プレビュー用の公開方針。送信可否・管理者の承認状態とは独立させる。
const INTERNAL_LEVELS = Object.freeze({ proRoad: 0, route: 0 });

function publicationRules(pro) {
  return {
    tactile: { create: true, initial: 2, levels: pro ? [0, 2] : [2] },
    proRoad: { create: pro === true, initial: INTERNAL_LEVELS.proRoad, levels: [INTERNAL_LEVELS.proRoad] },
    location: { create: true, initial: pro ? 0 : 1, levels: [0, 1] },
    route: { create: pro === true, initial: INTERNAL_LEVELS.route, levels: [INTERNAL_LEVELS.route] },
  };
}

function newRecordDefaults(pro) {
  return Object.fromEntries(Object.entries(publicationRules(pro)).map(([kind, rule]) => [kind, rule.initial]));
}

function validatePublication(kind, pro, level) {
  const rules = publicationRules(pro);
  if (!Object.hasOwn(rules, kind)) return false;
  const rule = rules[kind];
  return rule.create && (kind === "tactile" || level === 0 || level === 1) && rule.levels.includes(level);
}

module.exports = { publicationRules, newRecordDefaults, validatePublication };
