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

test("共有先IDの形式・自分自身・重複を作成前に拒否する",async () => {
  const request = makeHandler({});
  for (const recipientIds of [null,"2",["1"],["2",2],["invalid"],Array.from({length:31},(_,i)=>i+2)]) {
    const result = await request("POST",1,{action:"create",name:"Fixture",items:[{pointId:123}],recipientIds});
    assert.equal(result.status,400);
  }
});

for (const blocked of [false,true]) {
  test(blocked ? "共有先にブロックされている場合は経路ごとロールバックする" :
    "経路作成とすべての共有を同じトランザクションで確定する",async () => {
    const events = [];
    const connection = {
      beginTransaction:async()=>events.push("begin"),
      commit:async()=>events.push("commit"),
      rollback:async()=>events.push("rollback"),
      release:()=>events.push("release"),
      async query(sql,params) {
        if (sql.includes("FROM login.users")) return [[{}]];
        if (sql.includes("INSERT INTO sharing.routes")) return [{insertId:"7"}];
        if (sql.includes("route_item_visible")) return [[{visible:true}]];
        if (sql.includes("INSERT INTO sharing.route_items")) events.push("item");
        if (sql.includes("sharing.grant_route")) {
          events.push(params);
          return [[{shared:!blocked || params[1]!=="3"}]];
        }
        return [{}];
      }
    };
    const request = makeHandler({getConnection:async()=>connection});
    const result = await request("POST",1,{action:"create",name:"Fixture",items:[{pointId:123}],recipientIds:["3","2"]});
    assert.deepEqual(events,["begin","item",["1","2","7"],["1","3","7"],blocked?"rollback":"commit","release"]);
    assert.deepEqual(result,blocked ? {status:409,body:{error:"route_recipient_unavailable"}} :
      {status:200,body:{success:true,id:"7"}});
  });
}
