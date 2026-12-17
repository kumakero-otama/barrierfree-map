BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('stepby_alpha','stepby_alpha_test') OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'alpha cluster required';
  END IF;
END $$;

-- チェック済みの経路だけを、閲覧者のアカウントにひも付ける。
CREATE TABLE IF NOT EXISTS sharing.route_display_preferences (
  user_id bigint NOT NULL REFERENCES login.users(user_id) ON DELETE CASCADE,
  route_id bigint NOT NULL REFERENCES sharing.routes(id) ON DELETE CASCADE,
  PRIMARY KEY(user_id,route_id)
);
CREATE INDEX IF NOT EXISTS route_display_preferences_route_idx ON sharing.route_display_preferences(route_id);
COMMIT;
