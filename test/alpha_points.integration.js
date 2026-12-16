"use strict";
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {createDbPool} = require("../server/db");
const {createAccessToken} = require("../server/auth_token");

async function main() {
  if (process.env.STEPBY_ALPHA_AUTH !== "true") throw Error("alpha only");
  const base = new URL(process.env.TEST_API_URL);
  if (base.hostname !== "127.0.0.1" || base.port !== "55531") throw Error("alpha loopback only");
  const {pool} = createDbPool();
  const [db] = await pool.query("SELECT current_database() db, current_setting('port') port");
  assert.deepEqual(db[0], {db:"stepby_alpha", port:"55432"});
  const prefix = "alpha-fixture-" + randomUUID().replaceAll("-", "");
  const users = [];
  const points = [];
  async function call(actor, path, body, retry=true) {
    const response = await fetch(new URL(path, base), {
      method: body ? "POST" : "GET",
      headers: {Authorization: "Bearer " + createAccessToken(actor, {expiresInSeconds:120}),
        "Content-Type":"application/json"},
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    const result=await response.json();
    const delay=Number(result.retryAfterSeconds);
    if(retry&&!body&&response.status===429&&delay>0&&delay<=60){
      await new Promise(resolve=>setTimeout(resolve,(delay+1)*1000));
      return call(actor,path,body,false);
    }
    return {status: response.status, body: result};
  }
  try {
    for (const suffix of ["a","b","c","d"]) {
      const [rows] = await pool.query("WITH fixture AS (INSERT INTO login.users(username,is_pro,is_guest) VALUES(?,true,false) RETURNING user_id) SELECT user_id FROM fixture",[prefix+suffix]);
      users.push(rows[0].user_id);
    }
    const [a,b,c,d] = users, road = "/api/road-info", sharing = "/api/alpha-sharing/";
    await pool.query("UPDATE login.users SET is_pro=false WHERE user_id=?",[c]);
    const proCandidates=await call(a,sharing+"users?mode=pro&q=");
    assert.ok(proCandidates.body.users.some(u=>u.id===String(b)));
    assert.ok(!proCandidates.body.users.some(u=>u.id===String(c)));
    assert.equal((await call(c,sharing+"users")).status,403);
    assert.equal((await call(c,sharing+"defaults",{tactileLevel:2,locationLevel:0})).status,403);
    assert.equal((await call(c,road,{lat:0,lng:0,clientSubmissionId:prefix+"-denied",publicationLevel:0})).status,403);
    assert.equal((await call(c,sharing+"contact",{kind:"bookmarked",peerId:a,enabled:true})).status,403);
    await pool.query("UPDATE login.users SET is_pro=true WHERE user_id=?",[c]);
    assert.equal((await call(c,sharing+"users")).status,200);
    const created = await call(a,road,{lat:0,lng:0,tagIds:[],images:[],detail:"alpha only",clientSubmissionId:prefix,sharePeerId:b});
    if (created.body.pointId) points.push(created.body.pointId);
    assert.equal(created.status,201,JSON.stringify(created.body));
    const [pointId] = points;
    const detail = road+"?pointId="+pointId;
    const recipients = sharing+"point-recipients?pointId="+pointId;
    assert.deepEqual((await call(a,recipients)).body.users.map(u=>u.id),[String(b)]);
    assert.deepEqual((await call(b,recipients)).body,{owner:{id:String(a),username:prefix+"a"},ownerBlocked:false,users:[{id:String(b),username:prefix+"b"}]});
    assert.equal((await call(c,recipients)).status,404);
    assert.equal((await call(b,sharing+"grant",{pointId,peerId:c})).body.shared,false);
    assert.equal((await call(a,sharing+"contact",{kind:"bookmarked",peerId:c,enabled:true})).status,200);
    const results = await call(a,sharing+"users?mode=pro&q="+prefix);
    assert.deepEqual(results.body.users.map(u=>u.id),[String(c),String(b),String(d)]);
    await pool.query("INSERT INTO roadinfo.road_info_note(point_id,body,created_by,is_deleted) VALUES(?,' ',?,false) RETURNING id",[pointId,a]);
    assert.equal((await call(a,detail)).body.point.posts.length,1,"hide legacy blank posts");
    const metadataChange = await call(a,road,{pointId,publicationLevel:0});
    assert.equal(metadataChange.status,201);
    assert.equal(metadataChange.body.noteId,null);
    assert.equal((await call(a,detail)).body.point.posts.length,1,"visibility is not a post");
    const defaults = await call(a,sharing+"defaults");
    assert.equal(defaults.body.location_level,0,"PRO defaults must be private");
    assert.equal((await call(a,detail)).body.point.publicationLevel,0,"saved record must be private");
    assert.equal(created.body.shared,true);
    const notices=sharing+"notices";
    const first=(await call(b,notices)).body.notices;
    assert.equal(first.length,1);
    assert.equal(first[0].kind,"place");
    assert.equal(first[0].pointId,String(pointId));
    assert.equal(first[0].sessionId,null);
    assert.deepEqual((await call(c,notices)).body.notices,[]);
    assert.equal(first[0].sender,prefix+"a");
    assert.equal((await call(a,notices,{ids:[first[0].id]})).status,200);
    assert.equal((await call(b,notices)).body.notices.length,1,"other users cannot acknowledge the notice");
    assert.equal((await call(b,notices,{ids:[first[0].id]})).status,200);
    assert.deepEqual((await call(b,notices)).body.notices,[]);
    assert.equal((await call(b,detail)).body.point.sharedFromUsername,prefix+"a");
    await pool.query("UPDATE login.users SET is_pro=false WHERE user_id=?",[b]);
    assert.equal((await call(b,sharing+"contact",{kind:"blocked",peerId:a,enabled:true})).status,200);
    const blockedDetail=await call(b,detail);
    assert.equal(blockedDetail.status,200,"blocking must preserve existing access");
    assert.equal(blockedDetail.body.point.sharedFromBlocked,true,"reopening shows the saved block");
    assert.equal((await call(b,recipients)).body.ownerBlocked,true);
    const later=await call(a,road,{lat:0,lng:0,tagIds:[],images:[],detail:"blocked fixture",publicationLevel:0,clientSubmissionId:prefix+"-later",sharePeerId:b});
    assert.equal(later.status,201,JSON.stringify(later.body));
    assert.equal(later.body.shared,false);
    assert.equal(later.body.shareError,"recipient_unavailable");
    points.push(later.body.pointId);
    assert.equal((await call(b,road+"?pointId="+later.body.pointId)).status,404);
    assert.equal((await call(b,sharing+"contact",{kind:"blocked",peerId:a,enabled:false})).status,200);
    assert.equal((await call(b,detail)).body.point.sharedFromBlocked,false);
    assert.equal((await call(b,recipients)).body.ownerBlocked,false);
    assert.equal((await call(b,road+"?pointId="+later.body.pointId)).status,404,"unblocking must not revive a rejected share");
    assert.deepEqual((await call(b,notices)).body.notices,[]);
    const after=await call(a,road,{lat:0,lng:0,tagIds:[],images:[],detail:"unblocked fixture",publicationLevel:0,clientSubmissionId:prefix+"-after",sharePeerId:b});
    assert.equal(after.status,201,JSON.stringify(after.body));
    assert.equal((await call(b,road+"?pointId="+after.body.pointId)).status,200);
    assert.deepEqual((await call(b,notices)).body.notices.map(n=>n.pointId),[String(after.body.pointId)]);
    await pool.query("UPDATE login.users SET is_pro=true WHERE user_id=?",[b]);
    assert.equal((await call(a,detail)).body.point.sharedFromUsername,null);
    assert.equal((await call(b,detail)).status,200);
    assert.equal((await call(c,road,{pointId,detail:"no access"})).status,404);
    assert.equal((await call(a,sharing+"grant",{pointId,peerId:b})).body.shared,true);
    assert.equal((await call(b,detail)).status,200);
    assert.equal((await call(c,detail)).status,404);
    assert.equal((await call(b,road,{pointId,detail:"shared content"})).status,201);
    assert.equal((await call(b,road,{pointId,publicationLevel:1})).status,403);
    assert.equal((await call(a,road,{pointId,publicationLevel:1})).status,201);
    assert.equal((await call(c,detail)).status,200);
    assert.equal((await call(c,recipients)).status,404,"public place viewers cannot inspect the roster");
    assert.equal((await call(c,detail)).body.point.sharedFromUsername,null);
    assert.equal((await call(a,road,{pointId,publicationLevel:0})).status,201);
    assert.equal((await call(c,detail)).status,404);
    assert.equal((await call(c,sharing+"contact",{kind:"blocked",peerId:a,enabled:true})).status,200);
    assert.equal((await call(a,sharing+"grant",{pointId,peerId:c})).body.shared,false);
    const replace=sharing+"replace-recipients";
    assert.equal((await call(b,replace,{pointId,recipientIds:[]})).status,404);
    assert.equal((await call(a,replace,{pointId,recipientIds:[b,b]})).status,400);
    // C への追加後に D が拒否されても、C の共有通知・B の共有権限は変わらない。
    // ブロック対象の D を最後にするため、一時的にブロックを切り替える。
    assert.equal((await call(c,sharing+"contact",{kind:"blocked",peerId:a,enabled:false})).status,200);
    assert.equal((await call(d,sharing+"contact",{kind:"blocked",peerId:a,enabled:true})).status,200);
    const deniedReplace=await call(a,replace,{pointId,recipientIds:[c,d]});
    assert.equal(deniedReplace.status,409);
    assert.deepEqual(deniedReplace.body,{error:"recipient_unavailable"});
    assert.deepEqual((await call(a,recipients)).body.users.map(u=>u.id),[String(b)]);
    assert.deepEqual((await call(c,notices)).body.notices,[]);
    assert.equal((await call(c,detail)).status,404);
    assert.equal((await call(b,sharing+"contact",{kind:"blocked",peerId:a,enabled:true})).status,200);
    assert.equal((await call(a,replace,{pointId,recipientIds:[b]})).status,200,"retaining a blocked grant must work");
    assert.equal((await call(a,replace,{pointId,recipientIds:[c]})).status,200);
    assert.equal((await call(b,detail)).status,404);
    assert.equal((await call(c,detail)).status,200);
    assert.equal((await call(c,notices)).body.notices.length,1);
    assert.equal((await call(a,replace,{pointId,recipientIds:[]})).status,200);
    assert.deepEqual((await call(a,recipients)).body.users,[]);
    assert.equal((await call(b,sharing+"contact",{kind:"blocked",peerId:a,enabled:false})).status,200);
    assert.equal((await call(a,replace,{pointId,recipientIds:[b]})).status,200);
    assert.equal((await call(c,sharing+"contact",{kind:"blocked",peerId:a,enabled:false})).status,200);
    assert.equal((await call(c,detail)).status,404);
    const list = road+"?centerLat=0&centerLng=0&radiusKm=1";
    const includesPoint = async (actor, filter) => (await call(actor,list+"&visibility="+filter)).body.points.some(p => p.id===pointId);
    assert.equal(await includesPoint(a,"public"),false);
    assert.equal(await includesPoint(a,"my-private"),true);
    assert.equal(await includesPoint(b,"my-private"),false);
    assert.equal(await includesPoint(b,"with-private"),true);
    assert.equal(await includesPoint(c,"with-private"),false);
    assert.ok(JSON.stringify((await call(b,list)).body).includes('\"id\":'+JSON.stringify(pointId)));
    assert.ok(!JSON.stringify((await call(c,list)).body).includes('\"id\":'+JSON.stringify(pointId)));
    const routes = sharing+"routes";
    for (const [actor,expected] of [[a,true],[b,true],[c,false]]) {
      const sources = await call(actor,road+"?routeSources=1");
      assert.equal(sources.status,200,JSON.stringify(sources.body));
      const source = sources.body.points.find(p=>String(p.id)===String(pointId));
      assert.equal(Boolean(source),expected);
      if (source) assert.ok(source.createdAt && Array.isArray(source.tags));
    }
    const route = await call(a,routes,{action:"create",name:prefix,items:[{pointId}]});
    assert.equal(route.status,200,JSON.stringify(route.body));
    const routeId = route.body.id;
    const newerRoute = await call(a,routes,{action:"create",name:prefix+" newer",items:[{pointId}]});
    assert.equal(newerRoute.status,200,JSON.stringify(newerRoute.body));
    const owned = (await call(a,routes)).body.routes;
    assert.equal(owned[0].id,newerRoute.body.id,"latest creation first");
    assert.equal((await call(a,routes,{action:"delete",routeId:newerRoute.body.id})).status,200);
    const original = owned.find(r=>r.id===routeId);
    assert.equal(original.ownerName,prefix+"a");
    assert.ok(Number.isFinite(Date.parse(original.createdAt)));
    assert.equal(original.hasHiddenItems,false);
    assert.equal(original.canManage,true);
    assert.deepEqual(original.items[0].geometry,{type:"Point",coordinates:[0,0]});
    assert.deepEqual(original.recipients,[]);
    assert.equal((await call(a,routes,{action:"update",routeId,name:prefix+" edited",items:[{pointId}]})).body.id,routeId);
    assert.equal((await call(c,routes)).body.routes.some(r=>r.id===routeId),false);
    assert.equal((await call(a,routes,{action:"update",routeId,name:prefix+" edited",items:[{pointId}],recipientIds:[c]})).status,200);
    const received = (await call(c,routes)).body.routes.find(r => r.id === routeId);
    assert.deepEqual(received.items,[],"sharing a route must not disclose private points");
    assert.equal(received.createdAt,original.createdAt,"edits must preserve original creation time");
    assert.equal(received.hasHiddenItems,true);
    assert.equal(received.canManage,false);
    assert.deepEqual(received.recipients,[{id:String(c),username:prefix+"c"}]);
    assert.equal((await call(c,routes,{action:"update",routeId,name:"Shared route"})).status,200);
    assert.equal((await call(c,routes,{action:"update",routeId,replaceRecipientIds:[]})).status,404);
    assert.equal((await call(c,routes,{action:"update",routeId,items:[]})).status,409);
    assert.deepEqual((await call(a,routes)).body.routes.find(r=>r.id===routeId).recipients.map(r=>r.id),[String(c)]);
    assert.equal((await call(a,routes,{action:"update",routeId,replaceRecipientIds:[b,c]})).status,200);
    assert.deepEqual((await call(b,routes)).body.routes.find(r=>r.id===routeId).recipients.map(r=>r.id),[String(b),String(c)]);
    assert.equal((await call(a,routes,{action:"update",routeId,replaceRecipientIds:[b]})).status,200);
    assert.ok(!(await call(c,routes)).body.routes.some(r => r.id === routeId));
    const sharedWithB=(await call(b,routes)).body.routes.find(r=>r.id===routeId);
    assert.equal(sharedWithB.items[0].pointId,String(pointId));
    assert.equal(sharedWithB.hasHiddenItems,false);
    const sharedEdit=await call(b,routes,{action:"update",routeId,name:prefix+"共同編集",items:[{pointId},{pointId:after.body.pointId}]});
    assert.equal(sharedEdit.status,200,JSON.stringify(sharedEdit.body));
    assert.deepEqual((await call(a,routes)).body.routes.find(r=>r.id===routeId).items.map(i=>i.pointId),[String(pointId),String(after.body.pointId)]);
    const privateByB=await call(b,road,{lat:0,lng:0,tagIds:[],images:[],detail:"private source",publicationLevel:0,clientSubmissionId:prefix+"-b-private"});
    assert.equal(privateByB.status,201,JSON.stringify(privateByB.body));
    assert.equal((await call(b,routes,{action:"update",routeId,items:[{pointId},{pointId:privateByB.body.pointId}]})).body.error,"route_item_not_visible_to_owner");
    const copy=await call(b,routes,{action:"create",name:prefix+"コピー",items:[{pointId},{pointId:privateByB.body.pointId}]});
    assert.equal(copy.status,200,JSON.stringify(copy.body));
    assert.notEqual(copy.body.id,routeId);
    assert.equal((await call(a,routes)).body.routes.some(r=>r.id===copy.body.id),false);
    const copied=(await call(b,routes)).body.routes.find(r=>r.id===copy.body.id);
    assert.equal(copied.canManage,true);
    assert.deepEqual(copied.recipients,[]);
    assert.equal((await call(c,sharing+"contact",{kind:"blocked",peerId:a,enabled:true})).status,200);
    assert.equal((await call(a,routes,{action:"update",routeId,replaceRecipientIds:[c]})).status,409);
    assert.ok((await call(b,routes)).body.routes.some(r => r.id === routeId),"failed replacement preserves existing grant");
    assert.equal((await call(c,sharing+"contact",{kind:"blocked",peerId:a,enabled:false})).status,200);
    assert.equal((await call(a,routes,{action:"update",routeId,replaceRecipientIds:[]})).status,200);
    assert.ok(!(await call(b,routes)).body.routes.some(r => r.id === routeId));
    assert.equal((await call(a,routes,{action:"delete",routeId})).status,200);
    assert.equal((await call(a,detail)).status,200);
    assert.equal((await call(b,sharing+"ungrant",{pointId,peerId:c})).body.removed,false);
    assert.equal((await call(a,sharing+"ungrant",{pointId,peerId:b})).body.removed,true);
    assert.deepEqual((await call(a,recipients)).body.users,[]);
    assert.equal((await call(b,detail)).status,404);
  } finally {
    for (const actor of users) {
      await pool.query("DELETE FROM roadinfo.submission_keys WHERE user_id=?",[actor]);
      await pool.query("DELETE FROM roadinfo.road_info_point WHERE created_by=?",[actor]);
      await pool.query("DELETE FROM login.users WHERE user_id=? AND strpos(username,?)=1",[actor,prefix]);
    }
    const [rows] = await pool.query("SELECT count(*)::int AS n FROM login.users WHERE strpos(username,?)=1",[prefix]);
    assert.equal(rows[0].n,0,"fixture accounts must be physically removed");
  }
  console.log("alpha location ACL passed; fixtures removed");
}
main().then(() => process.exit(0), error => {console.error(error.stack);process.exit(1);});
