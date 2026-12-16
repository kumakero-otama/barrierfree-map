"use strict";

// Run only the initial share inside a savepoint. A failed share must never
// undo the record itself; the caller still has to commit the outer transaction.
async function tryInitialRecordShare(conn, sender, recipient, sessionId, pointId, alreadySaved = false) {
  await conn.query("SAVEPOINT initial_record_share");
  let result;
  try {
    // A retry after an already-finished session must not grant access again:
    // it may have been blocked during the original save or revoked since then.
    const [rows] = alreadySaved
      ? await conn.query("SELECT true AS shared FROM sharing.grants WHERE session_id=?::uuid AND recipient_id=?",[sessionId,recipient])
      : await conn.query("SELECT sharing.grant_record(?,?,?::uuid,?::bigint) AS shared",[sender,recipient,sessionId,pointId]);
    if (rows[0]?.shared === true) result = {shared:true};
    else if (rows[0]?.shared === false) result = {shared:false,shareError:"recipient_unavailable"};
    else result = {shared:false,shareError:"sharing_failed"};
  } catch {
    // Do not expose database or recipient details to the sender.
    result = {shared:false,shareError:"sharing_failed"};
  }
  if (!result.shared) await conn.query("ROLLBACK TO SAVEPOINT initial_record_share");
  await conn.query("RELEASE SAVEPOINT initial_record_share");
  return result;
}

module.exports = {tryInitialRecordShare};
