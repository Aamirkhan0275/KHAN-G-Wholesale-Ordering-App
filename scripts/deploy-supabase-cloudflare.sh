#!/usr/bin/env bash
# Deploys KHAN G with no card needed:
#   backend  -> Supabase Edge Function "api" (+ its Postgres, + pg_cron reminders)
#   screens  -> Cloudflare Pages project (static PWA + /api proxy to the function)
#
# Required env: SUPABASE_ACCESS_TOKEN SUPABASE_PROJECT_REF CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
# First deploy also: ADMIN_PHONE ADMIN_PASSWORD BUSINESS_WHATSAPP
# Optional: PAGES_PROJECT (default khan-g). Demo data: scripts/reset-data.ts --demo (not via the function).
set -euo pipefail
cd "$(dirname "$0")/.."
: "${SUPABASE_ACCESS_TOKEN:?}" "${SUPABASE_PROJECT_REF:?}" "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"
REF="$SUPABASE_PROJECT_REF"
PAGES_PROJECT="${PAGES_PROJECT:-khan-g}"
API_BASE="https://$REF.supabase.co/functions/v1"
# Run the function next to the database (see cloudflare/functions/api/[[path]].ts).
API_REGION=$(curl -sS -f "https://api.supabase.com/v1/projects/$REF" -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).region))')
echo "database region: $API_REGION"
SB="npx --yes supabase@2"

sql() { # run SQL through the Supabase Management API (no database password needed)
  curl -sS -f -X POST "https://api.supabase.com/v1/projects/$REF/database/query" \
    -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H 'content-type: application/json' \
    --data "$(node -e 'process.stdout.write(JSON.stringify({query: process.argv[1]}))' "$1")"
}
rand() { node -e "process.stdout.write(require('crypto').randomBytes($1).toString('base64url'))"; }

echo "== 1/5 build"
npm run build >/dev/null
npx tsx scripts/build-edge.ts

echo "== 2/5 Cloudflare Pages project (screens)"
(cd cloudflare && npx wrangler pages project create "$PAGES_PROJECT" --production-branch main >/dev/null 2>&1 || true)
SUBDOMAIN=$(curl -sS -f "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/$PAGES_PROJECT" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).result.subdomain))')
APP_URL="https://$SUBDOMAIN"
echo "   app address: $APP_URL"

echo "== 3/5 Supabase secrets + Edge Function"
EXISTING=$($SB secrets list --project-ref "$REF" 2>/dev/null || true)
ARGS=("APP_ORIGIN=$APP_URL" "AUTO_MIGRATE=true" "SEED_DEMO=false")
grep -q SESSION_SECRET <<<"$EXISTING" || ARGS+=("SESSION_SECRET=$(rand 36)")   # keep sessions across redeploys
CRON_SECRET="${CRON_SECRET:-$(rand 24)}"
ARGS+=("CRON_SECRET=$CRON_SECRET")
[ -n "${ADMIN_PHONE:-}" ] && ARGS+=("ADMIN_PHONE=$ADMIN_PHONE")
[ -n "${ADMIN_PASSWORD:-}" ] && ARGS+=("ADMIN_PASSWORD=$ADMIN_PASSWORD")
[ -n "${BUSINESS_WHATSAPP:-}" ] && ARGS+=("BUSINESS_WHATSAPP=$BUSINESS_WHATSAPP")
$SB secrets set --project-ref "$REF" "${ARGS[@]}" >/dev/null
$SB functions deploy api --project-ref "$REF" --no-verify-jwt --use-api
# The first request applies the database migrations and creates the owner account.
for _ in $(seq 1 30); do curl -sf -H "x-region: $API_REGION" "$API_BASE/api/health" >/dev/null && break; sleep 3; done
curl -sS -H "x-region: $API_REGION" "$API_BASE/api/health"; echo

echo "== 4/5 weekly reminders every 10 minutes (pg_cron -> function)"
sql "create extension if not exists pg_cron; create extension if not exists pg_net;
select cron.unschedule(jobid) from cron.job where jobname = 'khan-g-reminders';
select cron.schedule('khan-g-reminders', '*/10 * * * *', \$cron\$ select net.http_post(
  url := '$API_BASE/api/cron/reminders',
  headers := jsonb_build_object('Authorization', 'Bearer $CRON_SECRET', 'content-type', 'application/json', 'x-region', '$API_REGION'),
  body := '{}'::jsonb,
  timeout_milliseconds := 60000) \$cron\$);" >/dev/null

echo "== 5/5 deploy screens to Cloudflare Pages (API_BASE=$API_BASE)"
node -e '
const fs = require("fs");
const p = "cloudflare/wrangler.toml";
const orig = fs.readFileSync(p, "utf8");
fs.writeFileSync(p + ".orig", orig);
fs.writeFileSync(p, orig.replace(/^API_BASE = ".*"$/m, `API_BASE = "${process.argv[1]}"`).replace(/^API_REGION = ".*"$/m, `API_REGION = "${process.argv[2]}"`));
' "$API_BASE" "$API_REGION"
set +e
(cd cloudflare && npx wrangler pages deploy ../dist --project-name "$PAGES_PROJECT" --branch main --commit-dirty=true)
rc=$?
set -e
mv cloudflare/wrangler.toml.orig cloudflare/wrangler.toml
[ $rc -eq 0 ] || exit $rc
curl -sS "$APP_URL/api/health"; echo
echo "DONE: $APP_URL"
