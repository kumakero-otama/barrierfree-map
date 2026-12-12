BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('stepby_alpha','stepby_alpha_test') OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'alpha cluster required';
  END IF;
END $$;

-- 保存経路とタグを確認してから初めて公開範囲を確定する。
CREATE OR REPLACE FUNCTION sharing.finish_tactile_session(target_session uuid, actor bigint,
    ended timestamptz, requested smallint)
RETURNS smallint LANGUAGE plpgsql AS $$
DECLARE
  existing tactile.sessions%ROWTYPE;
  defaults_row record;
  tactile boolean;
  has_tags boolean;
  chosen smallint;
BEGIN
  -- モードと既定値の変更処理に合わせ、最初にアカウント行をロックする。
  PERFORM 1 FROM login.users WHERE user_id=actor AND is_active FOR UPDATE;
  IF NOT FOUND THEN RETURN -1; END IF;
  SELECT * INTO existing FROM tactile.sessions
    WHERE session_id=target_session AND user_id=actor AND is_active FOR UPDATE;
  IF NOT FOUND THEN RETURN -1; END IF;
  -- 送信再試行や、後のモード変更によって確定済み記録を再分類しない。
  IF existing.ended_at IS NOT NULL THEN RETURN COALESCE(existing.publication_level, 0); END IF;
  IF NOT EXISTS (SELECT FROM tactile.session_paths WHERE session_id=target_session) THEN RETURN -3; END IF;
  SELECT COUNT(*)>0, COALESCE(BOOL_OR(t.osm_exportable),false)
    INTO has_tags, tactile
    FROM tactile.session_tags st JOIN tactile.tags t ON t.id=st.tag_id
    WHERE st.session_id=target_session;
  SELECT * INTO defaults_row FROM sharing.record_defaults(actor);
  IF NOT has_tags THEN RETURN -3; END IF;
  IF NOT defaults_row.is_pro AND (NOT tactile OR requested=0) THEN RETURN -2; END IF;
  IF NOT tactile AND requested=2 THEN RETURN -2; END IF;
  IF requested IS NOT NULL AND requested NOT IN (0,2) THEN RETURN -2; END IF;

  chosen := CASE WHEN tactile THEN COALESCE(requested,defaults_row.tactile_level) ELSE 0 END;
  UPDATE tactile.sessions
    SET ended_at=ended AT TIME ZONE 'UTC', publication_level=chosen
    WHERE session_id=target_session AND user_id=actor;
  RETURN chosen;
END $$;
COMMIT;
