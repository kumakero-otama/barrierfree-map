BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('stepby_alpha','stepby_alpha_test') OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'alpha cluster required';
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS sharing.routes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id bigint NOT NULL REFERENCES login.users(user_id) ON DELETE CASCADE,
  name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 100),
  publication_level smallint NOT NULL DEFAULT 0 CHECK(publication_level=0)
);
CREATE TABLE IF NOT EXISTS sharing.route_grants (
  route_id bigint NOT NULL REFERENCES sharing.routes(id) ON DELETE CASCADE,
  recipient_id bigint NOT NULL REFERENCES login.users(user_id) ON DELETE CASCADE,
  PRIMARY KEY(route_id,recipient_id)
);
CREATE INDEX IF NOT EXISTS route_grants_recipient_idx ON sharing.route_grants(recipient_id,route_id);
CREATE TABLE IF NOT EXISTS sharing.route_items (
  route_id bigint NOT NULL REFERENCES sharing.routes(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal BETWEEN 1 AND 100),
  session_id uuid REFERENCES tactile.sessions(session_id) ON DELETE CASCADE,
  point_id bigint REFERENCES roadinfo.road_info_point(id) ON DELETE CASCADE,
  CHECK(num_nonnulls(session_id,point_id)=1),
  UNIQUE NULLS NOT DISTINCT(route_id,session_id,point_id),
  PRIMARY KEY(route_id,ordinal)
);
-- 経路の共有は元記録の共有ではない。元記録の閲覧可否を利用者ごとに再判定する。
CREATE OR REPLACE FUNCTION sharing.route_item_visible(actor bigint, sid uuid, pid bigint)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN sid IS NOT NULL THEN EXISTS (
    SELECT FROM tactile.sessions s WHERE s.session_id=sid AND s.is_active
    AND (s.user_id=actor OR (s.ended_at IS NOT NULL AND (s.publication_level=2 OR EXISTS(
      SELECT FROM sharing.grants g WHERE g.recipient_id=actor AND g.session_id=sid)))
      OR (s.publication_level IS NULL AND (
        EXISTS(SELECT FROM tactile.session_tags st JOIN tactile.tags t ON t.id=st.tag_id
          WHERE st.session_id=sid AND t.osm_exportable)
        OR (EXISTS(SELECT FROM migration.legacy_record_sources m WHERE m.record_id=sid)
          AND NOT EXISTS(SELECT FROM tactile.session_tags st JOIN tactile.tags t ON t.id=st.tag_id
            WHERE st.session_id=sid AND NOT t.osm_exportable)))))
  ) WHEN pid IS NOT NULL THEN EXISTS (
    SELECT FROM roadinfo.road_info_point p WHERE p.id=pid AND p.status <> 'deleted'
    AND (p.created_by=actor OR (p.status='active' AND COALESCE(p.publication_level,1)=1) OR EXISTS(
      SELECT FROM sharing.grants g WHERE g.recipient_id=actor AND g.point_id=pid))
  ) ELSE false END
$$;
CREATE OR REPLACE FUNCTION sharing.grant_route(sender bigint, recipient bigint, rid bigint)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE denied boolean;
BEGIN
  IF sender=recipient OR NOT EXISTS (SELECT FROM sharing.routes WHERE id=rid AND owner_id=sender)
    OR NOT EXISTS (SELECT FROM login.users WHERE user_id=recipient AND is_active AND NOT COALESCE(is_guest,false))
  THEN RETURN false; END IF;
  INSERT INTO sharing.contacts(owner_id,peer_id) VALUES(recipient,sender) ON CONFLICT DO NOTHING;
  SELECT blocked INTO denied FROM sharing.contacts WHERE owner_id=recipient AND peer_id=sender FOR UPDATE;
  IF denied THEN RETURN false; END IF;
  INSERT INTO sharing.route_grants(route_id,recipient_id) VALUES(rid,recipient) ON CONFLICT DO NOTHING;
  RETURN true;
END $$;
COMMIT;
