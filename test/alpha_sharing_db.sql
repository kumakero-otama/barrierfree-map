-- ダミーデータはトランザクション内のみ。異常終了時も接続終了でロールバック。
BEGIN;
DO $$
DECLARE a bigint; b bigint; c bigint;
  before_block uuid := gen_random_uuid();
  during_block uuid := gen_random_uuid();
BEGIN
  IF current_database() <> 'stepby_alpha_test' OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'disposable alpha test database required';
  END IF;
  INSERT INTO login.users(username) VALUES('Fixture A') RETURNING user_id INTO a;
  INSERT INTO login.users(username) VALUES('Fixture B') RETURNING user_id INTO b;
  INSERT INTO login.users(username) VALUES('Fixture C') RETURNING user_id INTO c;
  INSERT INTO tactile.sessions(session_id,user_id,started_at)
    VALUES(before_block,a,now()),(during_block,a,now());
  IF NOT sharing.grant_record(a,b,before_block,NULL) THEN RAISE EXCEPTION 'initial grant failed'; END IF;
  PERFORM sharing.set_block(b,a,true);
  IF sharing.grant_record(a,b,during_block,NULL) THEN RAISE EXCEPTION 'blocked grant succeeded'; END IF;
  IF sharing.grant_record(c,b,before_block,NULL) THEN RAISE EXCEPTION 'non-owner grant succeeded'; END IF;
  PERFORM sharing.set_block(b,a,false);
  IF NOT EXISTS(SELECT FROM sharing.grants WHERE recipient_id=b AND session_id=before_block) OR
     EXISTS(SELECT FROM sharing.grants WHERE session_id=during_block OR recipient_id=c)
  THEN RAISE EXCEPTION 'incorrect grants after unblock'; END IF;
  IF NOT sharing.grant_record(a,b,during_block,NULL) THEN RAISE EXCEPTION 'new grant after unblock failed'; END IF;
END $$;
ROLLBACK;
