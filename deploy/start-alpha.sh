#!/usr/bin/env bash
set -euo pipefail
root=/srv/stepby-alpha
origin=https://otamamacbook-pro.tail5de5e1.ts.net:8443
client_id="$1"
allowed_email="$2"
[[ "$client_id" =~ ^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$ ]]
[[ "$allowed_email" =~ ^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+$ ]]
pg_ctlcluster 16 stepbyalpha status >/dev/null || pg_ctlcluster 16 stepbyalpha start
runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 -p 55432 -d stepby_alpha <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='stepby') THEN CREATE ROLE stepby LOGIN; END IF;
END $$;
ALTER DATABASE stepby_alpha OWNER TO stepby;
ALTER SCHEMA login OWNER TO stepby;
ALTER TABLE login.users OWNER TO stepby;
ALTER TABLE login.user_auth_providers OWNER TO stepby;
ALTER TABLE login.user_sessions OWNER TO stepby;
ALTER TABLE login.user_consents OWNER TO stepby;
ALTER FUNCTION login.prevent_consent_mutation() OWNER TO stepby;
SQL
runuser -u stepby -- psql -X -At -h /var/run/postgresql -p 55432 -d stepby_alpha -c 'SELECT current_database()'
install -d -m 0750 -o stepby -g stepby "$root/runtime"
umask 077
printf 'db:\n  host: /var/run/postgresql\n  port: 55432\n  user: stepby\n  database: stepby_alpha\n' > "$root/runtime/db.yaml"
chown stepby:stepby "$root/runtime/db.yaml"
printf 'NODE_ENV=development\nSTEPBY_ALPHA_AUTH=true\nSTEPBY_ALPHA_GOOGLE_EMAIL=%s\nGOOGLE_CLIENT_ID=%s\nOSM_WRITES_ENABLED=false\nHTTP_HOST=127.0.0.1\nHTTP_PORT=55531\nDB_CONFIG_PATH=%s/runtime/db.yaml\nCORS_ALLOWED_ORIGINS=%s\nACCESS_TOKEN_SECRET=%s\nDEV_ADMIN_KEY=%s\n' \
  "$allowed_email" "$client_id" "$root" "$origin" "$(openssl rand -hex 48)" "$(openssl rand -hex 48)" > "$root/runtime/api.env"
systemd-run --unit=stepby-alpha-api --property=User=stepby --property=Group=stepby \
  --property=MemoryMax=180M --property=WorkingDirectory="$root/app" \
  --property=EnvironmentFile="$root/runtime/api.env" /opt/node-v20/bin/node server.js
