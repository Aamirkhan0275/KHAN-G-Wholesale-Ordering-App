#!/usr/bin/env bash
# Runs the browser E2E suite against the "no-card" hosting shape, locally:
#   Chromium -> wrangler pages dev (Cloudflare Pages runtime: dist + /api proxy)
#            -> Deno running the Supabase Edge Function bundle -> fresh PostgreSQL
# Needs: deno on PATH (or DENO=...), npm run build, npx tsx scripts/build-edge.ts.
set -euo pipefail
cd "$(dirname "$0")/.."
DENO="${DENO:-deno}"
TMP="$(mktemp -d)"
cleanup() { kill ${WR:-} ${DN:-} ${PG:-} 2>/dev/null || true; sleep 1; rm -rf "$TMP"; }
trap cleanup EXIT
node -e "
import('embedded-postgres').then(async ({ default: EP }) => {
  const pg = new EP({ databaseDir: '$TMP/pg', user: 'postgres', password: 'postgres', port: 54481, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C.UTF-8'], onLog() {}, onError() {} });
  await pg.initialise(); await pg.start(); console.log('DBREADY');
  process.on('SIGTERM', async () => { await pg.stop(); process.exit(0); });
  setInterval(() => {}, 1e9);
});" > "$TMP/pg.log" 2>&1 & PG=$!
until grep -q DBREADY "$TMP/pg.log"; do sleep 1; done
( cd supabase/functions/api && env SUPABASE_DB_URL=postgres://postgres:postgres@127.0.0.1:54481/postgres \
    SESSION_SECRET=e2e-edge-secret-0123456789abcdefghijklmnopq SEED_DEMO=true BUSINESS_WHATSAPP=03001234567 \
    CRON_SECRET=e2e-cron KG_EDGE_PORT=8711 LOG_QUIET=1 "$DENO" run -A --no-lock index.ts ) > "$TMP/deno.log" 2>&1 & DN=$!
for i in $(seq 1 180); do curl -s localhost:8711/api/public/settings | grep -q 'خان' && break; kill -0 $DN 2>/dev/null || { cat "$TMP/deno.log"; exit 1; }; sleep 1; done
( cd cloudflare && npx wrangler pages dev ../dist --port 8788 --binding API_BASE=http://127.0.0.1:8711 --log-level warn ) > "$TMP/wrangler.log" 2>&1 & WR=$!
for i in $(seq 1 120); do curl -sf localhost:8788/api/health >/dev/null && break; kill -0 $WR 2>/dev/null || { cat "$TMP/wrangler.log"; exit 1; }; sleep 1; done
mkdir -p test-results
E2E_BASE=http://localhost:8788 E2E_RESULTS=test-results/e2e-edge-results.json npx tsx tests/e2e/run-e2e.ts
