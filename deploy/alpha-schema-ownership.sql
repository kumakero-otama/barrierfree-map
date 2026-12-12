-- α専用クラスタで初期化したスキーマにだけ適用する。
DO $$
DECLARE item record;
BEGIN
  IF current_database() <> 'stepby_alpha' OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'not the alpha database';
  END IF;
  FOR item IN SELECT nspname FROM pg_namespace
    WHERE nspname IN ('tactile','roadinfo','osmcache','osmchange','experiment','migration')
  LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO stepby', item.nspname);
  END LOOP;
  FOR item IN SELECT schemaname, tablename FROM pg_tables
    WHERE schemaname IN ('tactile','roadinfo','osmcache','osmchange','experiment','migration')
  LOOP
    EXECUTE format('ALTER TABLE %I.%I OWNER TO stepby', item.schemaname,item.tablename);
  END LOOP;
END $$;
