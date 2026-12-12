BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('stepby_alpha','stepby_alpha_test') OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'alpha cluster required';
  END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS sharing;
CREATE TABLE IF NOT EXISTS sharing.publication_defaults (
  user_id bigint PRIMARY KEY REFERENCES login.users(user_id) ON DELETE CASCADE,
  tactile_level smallint NOT NULL CHECK(tactile_level IN (0,2)),
  location_level smallint NOT NULL CHECK(location_level IN (0,1))
);
ALTER TABLE tactile.sessions ADD COLUMN IF NOT EXISTS publication_level smallint CHECK(publication_level IN (0,2));
ALTER TABLE roadinfo.road_info_point ADD COLUMN IF NOT EXISTS publication_level smallint CHECK(publication_level IN (0,1));

-- 既定値の変更は、既存の記録ではなく次の保存にだけ適用する。
CREATE OR REPLACE FUNCTION sharing.reset_defaults_on_mode_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(OLD.is_pro,false) IS DISTINCT FROM COALESCE(NEW.is_pro,false) THEN
    DELETE FROM sharing.publication_defaults WHERE user_id=NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS alpha_reset_publication_defaults ON login.users;
CREATE TRIGGER alpha_reset_publication_defaults AFTER UPDATE OF is_pro ON login.users
FOR EACH ROW EXECUTE FUNCTION sharing.reset_defaults_on_mode_change();

CREATE OR REPLACE FUNCTION sharing.record_defaults(actor bigint)
RETURNS TABLE(is_pro boolean,tactile_level smallint,location_level smallint)
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(u.is_pro,false),
         CASE WHEN u.is_pro THEN COALESCE(d.tactile_level,2::smallint) ELSE 2::smallint END,
         COALESCE(d.location_level,CASE WHEN u.is_pro THEN 0 ELSE 1 END::smallint)
  FROM login.users u LEFT JOIN sharing.publication_defaults d ON d.user_id=u.user_id
  WHERE u.user_id=actor AND u.is_active
$$;
COMMIT;
