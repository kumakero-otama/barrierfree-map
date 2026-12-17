"use strict";
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {createDbPool} = require("../server/db");
const {createAccessToken} = require("../server/auth_token");

// αループバック専用。架空座標を使い、OSM送信・メール送信は行わない。
async function main() {
  if (process.env.STEPBY_ALPHA_AUTH !== "true") throw Error("alpha only");
  const base = new URL(process.env.TEST_API_URL);
  if (base.hostname !== "127.0.0.1" || base.port !== "55531") throw Error("alpha loopback only");
  const {pool} = createDbPool();
  const [db] = await pool.query("SELECT current_database() db, current_setting('port') port");
  assert.deepEqual(db[0], {db:"stepby_alpha", port:"55432"});
  const prefix = "alpha-tactile-" + randomUUID().replaceAll("-", "");
  const users = [];
  const sessions = [];
  async function call(actor, path, body) {
    const response = await fetch(new URL(path, base), {
      method: body ? "POST" : "GET",
      headers: {"Authorization": "Bearer " + createAccessToken(actor, {expiresInSeconds:120}),
        "Content-Type":"application/json"},
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    return {status: response.status, body: await response.json()};
  }
  async function expect(actor, path, body, status) {
    let result = await call(actor, path, body);
    const retryAfter=Number(result.body?.retryAfterSeconds);
    if(result.status===429&&result.body?.error==="rate_limited"&&retryAfter>0&&retryAfter<=60){
      await new Promise(resolve=>setTimeout(resolve,(retryAfter+1)*1000));
      result=await call(actor,path,body);
    }
    assert.equal(result.status, status, path + ": " + JSON.stringify(result.body));
    return result.body;
  }
  try {
    for (const [suffix, pro] of [["a",true],["b",false],["c",false]]) {
      const [rows] = await pool.query("WITH fixture AS (INSERT INTO login.users(username,is_pro,is_guest) VALUES(?,?,false) RETURNING user_id) SELECT user_id FROM fixture",[prefix+suffix,pro]);
      users.push(rows[0].user_id);
    }
    const [a,b,c] = users;
    const tags = await expect(a,"/api/tactile-tags",null,200);
    const tagId = tags.tags.find(tag => tag.code === "tactile_paving").id;
    const paths = "/api/records?centerLat=0&centerLng=0&radiusKm=2";
    async function makeProvisional(actor, from=0, to=.4) {
      const sessionId = randomUUID();
      await expect(actor,"/api/session/start",{sessionId},200);
      sessions.push({sessionId,actor});
      // ここではフィッティングの外部依存を隔離し、経路保存後の公開制御を検証する。
      await pool.query("INSERT INTO tactile.session_paths(session_id,geom,source) VALUES(?,ST_GeogFromText('SRID=4326;LINESTRING(0 0,0.001 0)'),'browser') RETURNING session_id",[sessionId]);
      await pool.query(`INSERT INTO tactile.way_snapshots(snapshot_id,record_id,segment_order,way_id,way_version,node_ids,
        full_coordinates,segment_from,segment_to,original_tags,tactile_side)
        VALUES(?,?,0,9223372036854775805,1,'[1,2]'::jsonb,'[[0,0],[0.001,0]]'::jsonb,?::jsonb,?::jsonb,'{}'::jsonb,'left') RETURNING snapshot_id`,
        [randomUUID(),sessionId,...[from,to].map(fraction => JSON.stringify({kind:"projection",segmentIndex:0,fraction}))]);
      await expect(actor,"/api/session-tags",{sessionId,tagId},201);
      return sessionId;
    }
    const privateId = await makeProvisional(a,.6,.9);
    const detail = "/api/tactile-session-info?sessionId=" + privateId;
    assert.ok(!(await expect(c,paths,null,200)).paths.some(row => row.session_id === privateId));
    await expect(c,detail,null,404);
    await expect(a,"/api/session/memo",{sessionId:privateId,memo:"owner content"},200);
    const saved = await expect(a,"/api/session/end",{sessionId:privateId,publicationLevel:0,sharePeerId:b},200);
    assert.equal(saved.publicationLevel,0);
    assert.equal(saved.shared,true);
    assert.equal((await expect(a,"/api/session/end",{sessionId:privateId,publicationLevel:0,sharePeerId:b},200)).shared,true);
    const notices="/api/alpha-sharing/notices";
    const first=(await expect(b,notices,null,200)).notices;
    assert.deepEqual(first.map(({kind,sender})=>({kind,sender})),[{kind:"path",sender:prefix+"a"}]);
    assert.equal(first[0].sessionId,privateId);
    assert.equal(first[0].pointId,null);
    await expect(b,notices,{ids:first.map(n=>n.id)},200);
    await expect(a,"/api/alpha-sharing/grant",{sessionId:privateId,peerId:b},200);
    assert.deepEqual((await expect(b,notices,null,200)).notices,[],"duplicate grant must not re-notify");
    await expect(a,"/api/osm/split-plan",{recordId:privateId},409);
    assert.equal((await expect(a,"/api/alpha-sharing/grant",{sessionId:privateId,peerId:b},200)).shared,true);
    assert.equal((await expect(b,detail,null,200)).session.memo,"owner content");
    assert.equal((await expect(b,detail,null,200)).session.sharedFromUsername,prefix+"a");
    assert.equal((await expect(a,detail,null,200)).session.sharedFromUsername,null);
    const recipients = "/api/alpha-sharing/session-recipients?sessionId="+privateId;
    assert.deepEqual((await expect(a,recipients,null,200)).users.map(u=>u.id),[String(b)]);
    assert.deepEqual((await expect(b,recipients,null,200)).owner,{id:String(a),username:prefix+"a"});
    assert.deepEqual((await expect(b,recipients,null,200)).users.map(u=>u.id),[String(b)]);
    await expect(c,recipients,null,404);
    assert.equal((await expect(b,"/api/alpha-sharing/grant",{sessionId:privateId,peerId:c},200)).shared,false);
    const replace="/api/alpha-sharing/replace-recipients";
    const block="/api/alpha-sharing/contact";
    await expect(b,replace,{sessionId:privateId,recipientIds:[]},404);
    await expect(c,block,{kind:"blocked",peerId:a,enabled:true},200);
    assert.deepEqual(await expect(a,replace,{sessionId:privateId,recipientIds:[c]},409),{error:"recipient_unavailable"});
    assert.deepEqual((await expect(a,recipients,null,200)).users.map(u=>u.id),[String(b)]);
    await expect(c,block,{kind:"blocked",peerId:a,enabled:false},200);
    await expect(a,replace,{sessionId:privateId,recipientIds:[c]},200);
    await expect(b,detail,null,404);
    await expect(c,detail,null,200);
    await expect(a,replace,{sessionId:privateId,recipientIds:[]},200);
    await expect(c,detail,null,404);
    await expect(a,replace,{sessionId:privateId,recipientIds:[b]},200);
    const pub="/api/alpha-sharing/session-publication";
    await expect(b,pub,{sessionId:privateId,publicationLevel:2},403);
    await expect(a,pub,{sessionId:privateId,publicationLevel:2},200);
    await expect(c,recipients,null,404);
    assert.equal((await expect(c,detail,null,200)).session.isPublic,true);
    await expect(a,pub,{sessionId:privateId,publicationLevel:0},200);
    await expect(c,detail,null,404);
    await expect(b,"/api/session/memo",{sessionId:privateId,memo:"shared content"},200);
    await expect(c,"/api/session/memo",{sessionId:privateId,memo:"outsider content"},404);
    assert.equal((await expect(a,detail,null,200)).session.memo,"shared content");
    assert.ok((await expect(b,paths+"&mine=1",null,200)).paths.some(row => row.session_id === privateId));
    assert.ok(!(await expect(c,paths,null,200)).paths.some(row => row.session_id === privateId));
    await expect(c,detail,null,404);

    const publicId = await makeProvisional(b);
    await expect(b,"/api/session/end",{sessionId:publicId,publicationLevel:0},403);
    assert.equal((await expect(b,"/api/session/end",{sessionId:publicId},200)).publicationLevel,2);
    assert.ok((await expect(c,paths,null,200)).paths.some(row => row.session_id === publicId));
    const has = async (actor,filter,sessionId) => (await expect(actor,paths+"&visibility="+filter,null,200)).paths.some(row=>row.session_id===sessionId);
    assert.equal(await has(a,"public",privateId),false);
    assert.equal(await has(a,"my-private",privateId),true);
    assert.equal(await has(b,"my-private",privateId),false);
    assert.equal(await has(b,"my-private",publicId),false);
    assert.equal(await has(c,"public",publicId),true);
    assert.equal(await has(a,"with-private",privateId),true);
    assert.equal(await has(b,"with-private",privateId),true);
    assert.equal(await has(b,"with-private",publicId),true);
    assert.equal(await has(c,"with-private",privateId),false);
    const overlapId = await makeProvisional(b,.2,.7);
    await expect(b,"/api/session/end",{sessionId:overlapId},200);
    const overlay = (await expect(c,paths,null,200)).publicOverlay;
    assert.ok(overlay.coveredSessionIds.includes(publicId) && overlay.coveredSessionIds.includes(overlapId));
    assert.ok(!overlay.coveredSessionIds.includes(privateId));
    assert.ok(overlay.lines.some(line => line.length === 2 && line[0][0] === 0 &&
      Math.abs(line[1][0] - 0.0007) < 1e-12));
    const ranking = await expect(c,"/api/public/tactile-ranking",null,200);
    assert.ok(!ranking.ranking.some(row => row.username === prefix+"a"));

    await pool.query("UPDATE login.users SET is_pro=true WHERE user_id=?",[b]);
    const bPrivate = await makeProvisional(b);
    const bCopyOnly = await makeProvisional(b);
    for (const sessionId of [bPrivate,bCopyOnly]) {
      await expect(b,"/api/session/end",{sessionId,publicationLevel:0},200);
    }
    const routes = "/api/alpha-sharing/routes";
    const original = await expect(a,routes,{action:"create",name:prefix,items:[{sessionId:privateId}],recipientIds:[b]},200);
    const originalItems = async () => (await expect(a,routes,null,200)).routes.find(route=>route.id===original.id).items.map(item=>item.sessionId);
    const bDetail = "/api/tactile-session-info?sessionId="+bPrivate;
    const copyOnlyDetail = "/api/tactile-session-info?sessionId="+bCopyOnly;
    await expect(a,bDetail,null,404);
    await expect(a,block,{kind:"blocked",peerId:b,enabled:true},200);
    const editedItems = [{sessionId:privateId},{sessionId:bPrivate}];
    assert.equal((await expect(b,routes,{action:"update",routeId:original.id,items:editedItems},409)).error,"route_item_not_visible_to_owner");
    assert.deepEqual(await originalItems(),[privateId]);
    await expect(a,bDetail,null,404);
    await expect(a,block,{kind:"blocked",peerId:b,enabled:false},200);
    await expect(b,routes,{action:"update",routeId:original.id,items:editedItems},200);
    assert.deepEqual(await originalItems(),[privateId,bPrivate]);
    assert.equal((await expect(a,bDetail,null,200)).session.sharedFromUsername,prefix+"b");
    assert.equal(await has(a,"with-private",bPrivate),true);
    assert.equal(await has(c,"public",bPrivate),false);
    await expect(c,bDetail,null,404);
    const copy = await expect(b,routes,{action:"create",name:prefix+" copy",items:[...editedItems,{sessionId:bCopyOnly}]},200);
    assert.notEqual(copy.id,original.id);
    assert.ok(!(await expect(a,routes,null,200)).routes.some(route=>route.id===copy.id));
    await expect(a,copyOnlyDetail,null,404);
  } finally {
    for (const {sessionId,actor} of sessions) {
      await pool.query("DELETE FROM tactile.way_snapshots w USING tactile.sessions s WHERE w.record_id=s.session_id AND s.session_id=? AND s.user_id=?",[sessionId,actor]);
      await pool.query("DELETE FROM tactile.session_paths p USING tactile.sessions s WHERE p.session_id=s.session_id AND s.session_id=? AND s.user_id=?",[sessionId,actor]);
      await pool.query("DELETE FROM tactile.sessions WHERE session_id=? AND user_id=?",[sessionId,actor]);
    }
    for (const actor of users) await pool.query("DELETE FROM login.users WHERE user_id=? AND strpos(username,?)=1",[actor,prefix]);
    const [rows] = await pool.query("SELECT count(*)::int AS n FROM login.users WHERE strpos(username,?)=1",[prefix]);
    assert.equal(rows[0].n,0,"fixture accounts must be physically removed");
  }
  console.log("alpha tactile ACL passed; fixtures removed");
}
main().then(() => process.exit(0), error => {console.error(error.stack);process.exit(1);});
