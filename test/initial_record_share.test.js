"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {tryInitialRecordShare}=require("../server/initial_record_share");

function fake(outcome){
  const calls=[];
  const conn={async query(sql){
    calls.push(sql);
    if(!sql.startsWith("SELECT"))return;
    if(outcome instanceof Error)throw outcome;
    return [outcome===undefined?[]:[{shared:outcome}]];
  }};
  return {conn,calls};
}
test("optional share success releases its savepoint and leaves commit to the caller",async()=>{
  const {conn,calls}=fake(true);
  assert.deepEqual(await tryInitialRecordShare(conn,1,2,null,3),{shared:true});
  assert.deepEqual(calls,["SAVEPOINT initial_record_share","SELECT sharing.grant_record(?,?,?::uuid,?::bigint) AS shared","RELEASE SAVEPOINT initial_record_share"]);
});
test("technical failures and recipient refusal roll back only sharing and carry separate codes",async()=>{
  for(const [outcome,shareError] of [[false,"recipient_unavailable"],[new Error("internal"),"sharing_failed"]]){
    const {conn,calls}=fake(outcome);
    assert.deepEqual(await tryInitialRecordShare(conn,1,2,null,3),{shared:false,shareError});
    assert.deepEqual(calls.slice(2),["ROLLBACK TO SAVEPOINT initial_record_share","RELEASE SAVEPOINT initial_record_share"]);
  }
});
test("retrying a saved path only checks existing access and cannot grant it again",async()=>{
  const {conn,calls}=fake(undefined);
  assert.deepEqual(await tryInitialRecordShare(conn,1,2,"session",null,true),{shared:false,shareError:"sharing_failed"});
  assert.match(calls[1],/FROM sharing\.grants/);
  assert.ok(calls.every(sql=>!sql.includes("grant_record")));
});
