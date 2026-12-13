BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('stepby_alpha','stepby_alpha_test') OR current_setting('port') <> '55432' THEN
    RAISE EXCEPTION 'alpha cluster required';
  END IF;
END $$;
-- 既存共有を新着として通知しない。再共有は新しいIDで別の通知にする。
ALTER TABLE sharing.grants ADD COLUMN IF NOT EXISTS notice_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE sharing.grants ADD COLUMN IF NOT EXISTS notice_pending boolean NOT NULL DEFAULT false;
ALTER TABLE sharing.grants ADD COLUMN IF NOT EXISTS notice_created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE sharing.grants ALTER COLUMN notice_pending SET DEFAULT true;
CREATE INDEX IF NOT EXISTS sharing_grants_pending_notice_idx
  ON sharing.grants(recipient_id,notice_created_at,notice_id) WHERE notice_pending;
COMMIT;
