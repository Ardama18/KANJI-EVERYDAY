#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
	baseline|upgrade|fresh|ui) mode=$1 ;;
	*) echo "Usage: $0 baseline|upgrade|fresh|ui" >&2; exit 2 ;;
esac
root=$(cd "$(dirname "$0")/.." && pwd)
guardian_dir=$(mktemp -d)
project="guardian-test-$(basename "$guardian_dir" | tr -dc 'a-zA-Z0-9' | tr 'A-Z' 'a-z')"
cleanup() {
	supabase stop --no-backup --workdir "$guardian_dir" >/dev/null 2>&1 || true
	rm -r "$guardian_dir"
}
trap cleanup EXIT
mkdir "$guardian_dir/supabase"
cp -R "$root/supabase/migrations" "$guardian_dir/supabase/"

if [ "$mode" = baseline ]; then
	find "$guardian_dir/supabase/migrations" -name '*_guardian_study_limit_*.sql' -delete
elif [ "$mode" = upgrade ]; then
	for migration in "$guardian_dir"/supabase/migrations/*_guardian_study_limit_cutover.sql; do
		if [ -f "$migration" ]; then mv "$migration" "$guardian_dir/"; fi
	done
fi

python3 - "$guardian_dir/supabase/config.toml" "$project" <<'PY'
import pathlib, socket, sys
sockets = [socket.socket() for _ in range(6)]
for sock in sockets:
    sock.bind(('127.0.0.1', 0))
api, db, shadow, mail, web, callback = [sock.getsockname()[1] for sock in sockets]
pathlib.Path(sys.argv[1]).write_text(f'''project_id = "{sys.argv[2]}"
[api]
port = {api}
[db]
port = {db}
shadow_port = {shadow}
major_version = 17
[db.seed]
enabled = false
[studio]
enabled = false
[inbucket]
port = {mail}
[analytics]
enabled = false
[realtime]
enabled = false
[edge_runtime]
enabled = false
[auth]
site_url = "http://127.0.0.1:{web}"
additional_redirect_urls = ["http://127.0.0.1:{callback}/callback"]
signing_keys_path = "./signing_keys.json"
[auth.hook.custom_access_token]
enabled = true
uri = "pg-functions://postgres/public/s14_phase0_access_token_hook"
[auth.oauth_server]
enabled = true
authorization_url_path = "/oauth/consent"
''')
pathlib.Path(sys.argv[1]).with_name('ports').write_text(f'{api} {db} {web} {callback}\n')
PY
read -r api_port db_port web_port callback_port < "$guardian_dir/supabase/ports"
# The CLI generates the JWK before enabling the configured key path.
sed '/^signing_keys_path =/d' "$guardian_dir/supabase/config.toml" > "$guardian_dir/config-without-key.toml"
mv "$guardian_dir/supabase/config.toml" "$guardian_dir/config-with-key.toml"
cp "$guardian_dir/config-without-key.toml" "$guardian_dir/supabase/config.toml"
(umask 077; supabase gen signing-key --algorithm ES256 --workdir "$guardian_dir" \
	>"$guardian_dir/jwk.json" 2>"$guardian_dir/key.log")
(umask 077; python3 -c 'import json,sys; json.dump([json.load(open(sys.argv[1]))], sys.stdout)' \
	"$guardian_dir/jwk.json" > "$guardian_dir/supabase/signing_keys.json")
cp "$guardian_dir/config-with-key.toml" "$guardian_dir/supabase/config.toml"
supabase start --workdir "$guardian_dir" --exclude imgproxy >"$guardian_dir/start.log" 2>&1 || {
	cat "$guardian_dir/start.log" >&2
	exit 1
}

supabase status --output json --workdir "$guardian_dir" >"$guardian_dir/status.json"
get_setting() {
	python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' \
		"$guardian_dir/status.json" "$1"
}
export GUARDIAN_API_URL="http://127.0.0.1:$api_port"
export GUARDIAN_DB_URL="postgresql://postgres:postgres@127.0.0.1:$db_port/postgres"
export GUARDIAN_ANON_KEY="$(get_setting ANON_KEY)"
export GUARDIAN_SERVICE_KEY="$(get_setting SERVICE_ROLE_KEY)"
export GUARDIAN_CALLBACK="http://127.0.0.1:$callback_port/callback"
export GUARDIAN_FIXTURE_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')"
python3 - "$guardian_dir/status.json" "$api_port" "$db_port" <<'PY'
import json, sys, urllib.parse
status = json.load(open(sys.argv[1]))
for key, port in zip(('API_URL', 'DB_URL'), sys.argv[2:]):
    addr = urllib.parse.urlsplit(status[key])
    assert addr.hostname in ('localhost', '127.0.0.1') and addr.port == int(port)
PY

gate() {
	(cd "$root/frontend" && npm exec -- vite-node -c vitest.config.ts src/lib/guardian/local-db-gate.ts "$1")
}
case "$mode" in
	baseline)
		gate baseline
		if [ "${GUARDIAN_COMPARE_LEGACY:-0}" = 1 ]; then
			psql "$GUARDIAN_DB_URL" -X -v ON_ERROR_STOP=1 -f "$root/supabase/seed.sql"
			(cd "$root/frontend" && env -u S11_LOCAL_CORE_ONLY S10_TEST_DATABASE_URL="$GUARDIAN_DB_URL" \
				npm test -- ../specs/stories/S-16D-approval-ui/tests/mnemonic-approval.int.test.ts src/lib/ai-card-management/real-db.int.test.ts)
		fi
		;;
	upgrade)
		supabase db reset --local --version 20260802000000 --no-seed --workdir "$guardian_dir"
		gate baseline
		supabase migration up --local --workdir "$guardian_dir"
		gate expand
		for migration in "$guardian_dir"/*_guardian_study_limit_cutover.sql; do
			if [ -f "$migration" ]; then mv "$migration" "$guardian_dir/supabase/migrations/"; fi
		done
		supabase migration up --local --workdir "$guardian_dir"
		gate cutover
		;;
	fresh)
		gate fresh
		if [ "${GUARDIAN_FULL_CHECK:-0}" = 1 ]; then
			psql "$GUARDIAN_DB_URL" -X -v ON_ERROR_STOP=1 -f "$root/supabase/seed.sql"
			check_status=0
			(cd "$root/frontend" && env -u S11_FRESH_DATABASE_URL -u S11_LOCAL_CORE_ONLY \
				S02_TEST_DATABASE_URL="$GUARDIAN_DB_URL" S10_TEST_DATABASE_URL="$GUARDIAN_DB_URL" \
				S14_TEST_DATABASE_URL= npm run check) || check_status=$?
			(cd "$root/frontend" && NEXT_PUBLIC_SUPABASE_URL="$GUARDIAN_API_URL" \
				NEXT_PUBLIC_SUPABASE_ANON_KEY="$GUARDIAN_ANON_KEY" \
				SUPABASE_SERVICE_ROLE_KEY="$GUARDIAN_SERVICE_KEY" npm run build)
			exit "$check_status"
		fi
		;;
	ui)
		read -r -s -p "Password for the synthetic guardian accounts: " GUARDIAN_FIXTURE_PASSWORD
		printf '\n'
		gate ui
		mkdir "$guardian_dir/frontend"
		cp -R "$root/frontend/app" "$root/frontend/src" "$guardian_dir/frontend/"
		cp "$root/frontend/"{middleware.ts,package.json,tsconfig.json,next.config.mjs,postcss.config.mjs,tailwind.config.ts} "$guardian_dir/frontend/"
		ln -s "$root/frontend/node_modules" "$guardian_dir/frontend/node_modules"
		cd "$guardian_dir/frontend"
		NEXT_PUBLIC_SUPABASE_URL="$GUARDIAN_API_URL" NEXT_PUBLIC_SUPABASE_ANON_KEY="$GUARDIAN_ANON_KEY" \
			SUPABASE_SERVICE_ROLE_KEY="$GUARDIAN_SERVICE_KEY" npm exec -- next dev --hostname 127.0.0.1 --port "$web_port"
		;;
esac
