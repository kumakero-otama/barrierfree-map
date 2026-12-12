BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('stepby_alpha','stepby_alpha_test') OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'alpha cluster required';
  END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS sharing;
CREATE TABLE IF NOT EXISTS sharing.contacts (
  owner_id bigint NOT NULL REFERENCES login.users(user_id) ON DELETE CASCADE,
  peer_id bigint NOT NULL REFERENCES login.users(user_id) ON DELETE CASCADE,
  bookmarked boolean NOT NULL DEFAULT false,
  blocked boolean NOT NULL DEFAULT false,
  PRIMARY KEY(owner_id,peer_id),
  CHECK(owner_id <> peer_id)
);
CREATE TABLE IF NOT EXISTS sharing.grants (
  recipient_id bigint NOT NULL REFERENCES login.users(user_id) ON DELETE CASCADE,
  session_id uuid REFERENCES tactile.sessions(session_id) ON DELETE CASCADE,
  point_id bigint REFERENCES roadinfo.road_info_point(id) ON DELETE CASCADE,
  CHECK(num_nonnulls(session_id,point_id) = 1),
  UNIQUE NULLS NOT DISTINCT (recipient_id,session_id,point_id)
);
-- ブロックと新規共有は、同じ受信者・送信者の組に対して順番に判定する。
CREATE OR REPLACE FUNCTION sharing.set_block(recipient bigint, sender bigint, enabled boolean)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sharing.contacts(owner_id,peer_id,blocked) VALUES(recipient,sender,enabled)
  ON CONFLICT(owner_id,peer_id) DO UPDATE SET blocked=EXCLUDED.blocked;
END $$;
CREATE OR REPLACE FUNCTION sharing.grant_record(sender bigint, recipient bigint, session uuid, point bigint)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE denied boolean;
BEGIN
  IF sender=recipient OR num_nonnulls(session,point) <> 1 OR
     NOT EXISTS (SELECT FROM login.users WHERE user_id=recipient AND is_active AND NOT COALESCE(is_guest,false)) OR
     (session IS NOT NULL AND NOT EXISTS (SELECT FROM tactile.sessions WHERE session_id=session AND user_id=sender AND is_active)) OR
     (point IS NOT NULL AND NOT EXISTS (SELECT FROM roadinfo.road_info_point WHERE id=point AND created_by=sender AND status <> 'deleted'))
  THEN RETURN false;
  END IF;
  INSERT INTO sharing.contacts(owner_id,peer_id) VALUES(recipient,sender)
    ON CONFLICT(owner_id,peer_id) DO NOTHING;
  SELECT blocked INTO denied FROM sharing.contacts WHERE owner_id=recipient AND peer_id=sender FOR UPDATE;
  IF denied THEN RETURN false; END IF;
  INSERT INTO sharing.grants(recipient_id,session_id,point_id) VALUES(recipient,session,point)
    ON CONFLICT DO NOTHING;
  RETURN true;
END $$;
COMMIT;
