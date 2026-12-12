BEGIN;
DO $$
DECLARE
  actor bigint;
  outsider bigint;
  public_tag bigint;
  private_tag bigint;
  normal_capture uuid := gen_random_uuid();
  private_capture uuid := gen_random_uuid();
  pro_capture uuid := gen_random_uuid();
BEGIN
  IF current_database() <> 'stepby_alpha_test' OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'disposable alpha test database required';
  END IF;
  INSERT INTO login.users(username,is_pro) VALUES('Tactile fixture',false) RETURNING user_id INTO actor;
  INSERT INTO login.users(username,is_pro) VALUES('Tactile outsider fixture',false) RETURNING user_id INTO outsider;
  INSERT INTO tactile.tags(code,label_ja,osm_exportable) VALUES('fixture_tactile','Fixture tactile',true)
    RETURNING id INTO public_tag;
  INSERT INTO tactile.tags(code,label_ja,osm_exportable) VALUES('fixture_fence','Fixture fence',false)
    RETURNING id INTO private_tag;
  INSERT INTO tactile.sessions(session_id,user_id,started_at,publication_level)
    SELECT s,actor,NOW() AT TIME ZONE 'UTC',0 FROM unnest(ARRAY[normal_capture,private_capture,pro_capture]) s;

  IF sharing.finish_tactile_session(normal_capture,actor,NOW(),NULL) <> -3 THEN
    RAISE EXCEPTION 'unmatched session closed';
  END IF;
  INSERT INTO tactile.session_paths(session_id,geom,source)
    SELECT s,ST_GeogFromText('SRID=4326;LINESTRING(0 0,0.001 0)'),'browser'
    FROM unnest(ARRAY[normal_capture,private_capture,pro_capture]) s;
  IF sharing.finish_tactile_session(normal_capture,actor,NOW(),NULL) <> -3 THEN
    RAISE EXCEPTION 'untagged session closed';
  END IF;
  INSERT INTO tactile.session_tags VALUES(normal_capture,public_tag),(private_capture,private_tag),(pro_capture,public_tag);

  IF sharing.finish_tactile_session(normal_capture,outsider,NOW(),NULL) <> -1 THEN
    RAISE EXCEPTION 'outsider finalized an owned session';
  END IF;
  IF sharing.finish_tactile_session(normal_capture,actor,NOW(),0::smallint) <> -2 THEN
    RAISE EXCEPTION 'normal user hid a tactile session';
  END IF;
  IF sharing.finish_tactile_session(private_capture,actor,NOW(),NULL) <> -2 THEN
    RAISE EXCEPTION 'normal user finalized PRO-only capture';
  END IF;
  IF sharing.finish_tactile_session(normal_capture,actor,NOW(),NULL) <> 2 THEN
    RAISE EXCEPTION 'normal tactile session did not receive level 2';
  END IF;
  UPDATE login.users SET is_pro=true WHERE user_id=actor;
  IF sharing.finish_tactile_session(private_capture,actor,NOW(),2::smallint) <> -2 THEN
    RAISE EXCEPTION 'PRO-only capture was published';
  END IF;
  IF sharing.finish_tactile_session(private_capture,actor,NOW(),NULL) <> 0 THEN
    RAISE EXCEPTION 'PRO-only capture did not remain private';
  END IF;
  INSERT INTO sharing.publication_defaults VALUES(actor,0,0);
  IF sharing.finish_tactile_session(pro_capture,actor,NOW(),NULL) <> 0 THEN
    RAISE EXCEPTION 'saved PRO preference was ignored';
  END IF;
  IF sharing.finish_tactile_session(pro_capture,actor,NOW(),2::smallint) <> 0
     OR sharing.finish_tactile_session(normal_capture,actor,NOW(),0::smallint) <> 2 THEN
    RAISE EXCEPTION 'replay changed a finalized publication level';
  END IF;
END $$;
ROLLBACK;
