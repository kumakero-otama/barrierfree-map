BEGIN;
DO $$
DECLARE actor bigint; defaults record; saved bigint;
BEGIN
  IF current_database() <> 'stepby_alpha_test' OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'disposable alpha test database required';
  END IF;
  INSERT INTO login.users(username,is_pro) VALUES('Publication fixture',false) RETURNING user_id INTO actor;
  SELECT * INTO defaults FROM sharing.record_defaults(actor);
  IF defaults.tactile_level <> 2 OR defaults.location_level <> 1 THEN RAISE EXCEPTION 'normal defaults'; END IF;
  UPDATE login.users SET is_pro=true WHERE user_id=actor;
  SELECT * INTO defaults FROM sharing.record_defaults(actor);
  IF defaults.tactile_level <> 2 OR defaults.location_level <> 0 THEN RAISE EXCEPTION 'PRO defaults'; END IF;
  INSERT INTO sharing.publication_defaults VALUES(actor,0,1);
  INSERT INTO roadinfo.road_info_point(geom,created_by,publication_level)
    VALUES(ST_SetSRID(ST_MakePoint(0,0),4326)::geography,actor,1) RETURNING id INTO saved;
  SELECT * INTO defaults FROM sharing.record_defaults(actor);
  IF defaults.tactile_level <> 0 OR defaults.location_level <> 1 THEN RAISE EXCEPTION 'manual defaults'; END IF;
  UPDATE login.users SET is_pro=false WHERE user_id=actor;
  UPDATE login.users SET is_pro=true WHERE user_id=actor;
  SELECT * INTO defaults FROM sharing.record_defaults(actor);
  IF defaults.tactile_level <> 2 OR defaults.location_level <> 0 THEN RAISE EXCEPTION 'reset defaults'; END IF;
  IF (SELECT publication_level FROM roadinfo.road_info_point WHERE id=saved) <> 1 THEN RAISE EXCEPTION 'existing record changed'; END IF;
END $$;
ROLLBACK;
