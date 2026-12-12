BEGIN;
DO $$
DECLARE owner bigint; receiver bigint; outsider bigint; point bigint; rid bigint;
BEGIN
  IF current_database() <> 'stepby_alpha_test' OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'disposable alpha test database required';
  END IF;
  INSERT INTO login.users(username,is_pro) VALUES('Route owner fixture',true) RETURNING user_id INTO owner;
  INSERT INTO login.users(username,is_pro) VALUES('Route receiver fixture',false) RETURNING user_id INTO receiver;
  INSERT INTO login.users(username,is_pro) VALUES('Route outsider fixture',false) RETURNING user_id INTO outsider;
  INSERT INTO roadinfo.road_info_point(geom,created_by,publication_level)
    VALUES(ST_SetSRID(ST_MakePoint(0,0),4326)::geography,owner,0) RETURNING id INTO point;
  INSERT INTO sharing.routes(owner_id,name) VALUES(owner,'Route fixture') RETURNING id INTO rid;
  INSERT INTO sharing.route_items(route_id,ordinal,point_id) VALUES(rid,1,point);
  IF NOT sharing.route_item_visible(owner,NULL,point) THEN RAISE EXCEPTION 'owner cannot see own point'; END IF;
  IF sharing.grant_route(outsider,receiver,rid) THEN RAISE EXCEPTION 'outsider can grant route'; END IF;
  IF NOT sharing.grant_route(owner,receiver,rid) THEN RAISE EXCEPTION 'owner cannot grant route'; END IF;
  IF sharing.route_item_visible(receiver,NULL,point) THEN RAISE EXCEPTION 'route leaked private source'; END IF;
  IF NOT sharing.grant_record(owner,receiver,NULL,point) THEN RAISE EXCEPTION 'source grant failed'; END IF;
  IF NOT sharing.route_item_visible(receiver,NULL,point) THEN RAISE EXCEPTION 'explicit grant not honored'; END IF;
  PERFORM sharing.set_block(receiver,owner,true);
  IF sharing.grant_route(owner,receiver,rid) THEN RAISE EXCEPTION 'block ignored'; END IF;
  IF NOT EXISTS (SELECT FROM sharing.route_grants WHERE route_id=rid AND recipient_id=receiver)
    THEN RAISE EXCEPTION 'block removed existing grant'; END IF;
  DELETE FROM sharing.grants WHERE recipient_id=receiver AND point_id=point;
  IF sharing.route_item_visible(receiver,NULL,point) THEN RAISE EXCEPTION 'revoked source still visible'; END IF;
  UPDATE roadinfo.road_info_point SET status='deleted' WHERE id=point;
  IF sharing.route_item_visible(owner,NULL,point) THEN RAISE EXCEPTION 'deleted source still visible'; END IF;
  DELETE FROM sharing.routes WHERE id=rid;
  IF EXISTS (SELECT FROM sharing.route_grants WHERE route_id=rid) OR EXISTS (SELECT FROM sharing.route_items WHERE route_id=rid)
    THEN RAISE EXCEPTION 'route delete did not cascade'; END IF;
END $$;
ROLLBACK;
