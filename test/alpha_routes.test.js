"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const createAlphaRoutes = require("../server/api/alpha_routes");

function makeHandler(pool) {
  const handler = createAlphaRoutes({pool,sendJson: (_,status,body) => ({status,body})});
  return (method, actor, body) => handler({
    method,authUserId:actor,
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); }
  },{});
}

test("経路APIは認証なしにDBへアクセスしない",async () => {
  const request = makeHandler({});
  assert.equal((await request("GET")).status,401);
});

test("元記録の重複と空の経路はトランザクション前に拒否する",async () => {
  const request = makeHandler({});
  for (const items of [[],[{pointId:"123"},{pointId:123}]]) {
    assert.equal((await request("POST",1,{action:"create",name:"Fixture",items})).status,400);
  }
});

test("経路作成はPgCompatのinsertIdを使用する",async () => {
  const statements = [];
  const connection = {
    beginTransaction:async () => {},commit:async () => {},release() {},
    async query(sql,params) {
      statements.push({sql,params});
      if (sql.includes("FROM login.users")) return [[{}]];
      if (sql.includes("INSERT INTO sharing.routes")) return [{insertId:"9007199254740993"}];
      if (sql.includes("route_item_visible")) return [[{visible:true}]];
      return [{}];
    }
  };
  const request = makeHandler({getConnection:async () => connection});
  const {status,body} = await request("POST",1,{action:"create",name:"Fixture",items:[{pointId:123}]});
  assert.equal(status,200);
  assert.equal(body.id,"9007199254740993");
  assert.deepEqual(statements.at(-1).params,["9007199254740993",1,null,"123"]);
});
