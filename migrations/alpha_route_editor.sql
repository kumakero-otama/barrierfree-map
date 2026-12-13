BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('stepby_alpha','stepby_alpha_test') OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'alpha cluster required';
  END IF;
END $$;
-- 過去の作成日時は追跡していなかったため、既存行に架空の日時を入れない。
ALTER TABLE sharing.routes ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE sharing.routes ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP;
COMMIT;
