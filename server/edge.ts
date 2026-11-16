/**
 * Supabase Edge Function entry (Deno). Bundled by scripts/build-edge.ts into
 * supabase/functions/api/khan-g-api.js and deployed as the function "api".
 *
 * Requests to https://<ref>.supabase.co/functions/v1/api/... arrive here with the
 * path /api/..., which is exactly what the Hono app routes on — so the same API
 * code runs on Node (server/node.ts) and on Supabase.
 *
 * Environment (supabase secrets): SESSION_SECRET, ADMIN_PHONE, ADMIN_PASSWORD,
 * BUSINESS_WHATSAPP, CRON_SECRET, APP_ORIGIN, optional DATABASE_URL (defaults to the
 * project's own SUPABASE_DB_URL).
 * Demo data is NOT loaded here (it takes minutes; Edge Functions stop after 150 s on the
 * free plan): use `CONFIRM_RESET=yes DATABASE_URL=... npx tsx scripts/reset-data.ts --demo`.
 * Migrations are embedded at build time and applied on first request (once per DB).
 * The weekly reminder job is triggered by pg_cron -> POST /api/cron/reminders.
 */
import { createApp } from './app.js';
import { createDb } from './lib/db.js';
import { loadEnv } from './lib/env.js';
import { applyMigrations } from './lib/migrations-core.js';
import { bootstrap } from './lib/bootstrap.js';
import { configureAlerts, log } from './lib/log.js';
import { MIGRATIONS } from './generated/migrations.js';

declare const Deno: { env: { toObject(): Record<string, string> }; serve(o: { port?: number }, h: (r: Request) => Response | Promise<Response>): unknown };

const raw = Deno.env.toObject();
const env = loadEnv({
  ...raw,
  DATABASE_URL: raw.DATABASE_URL || raw.SUPABASE_DB_URL,
  NODE_ENV: raw.NODE_ENV || 'production',
  REMINDER_INTERVAL_SECONDS: '0',
});
configureAlerts(env.notifyUrl, env.notifyToken);
const sql = createDb(env.databaseUrl, 3);
const app = createApp({ sql, env });

let ready: Promise<void> | null = null;
let initMs = -1;
const latest = MIGRATIONS.map((m) => m.name).sort().at(-1) ?? '';

/** Cheap check first: only run the migration runner when the database is behind this build. */
async function databaseIsCurrent(): Promise<boolean> {
  try {
    const [r] = await sql<{ name: string | null }[]>`select max(name) as name from app_migrations`;
    return (r?.name ?? '') >= latest;
  } catch {
    return false; // table missing: fresh database
  }
}

function init() {
  ready ??= (async () => {
    const t0 = Date.now();
    if (env.autoMigrate && !(await databaseIsCurrent())) await applyMigrations(sql, MIGRATIONS);
    await bootstrap(sql, env);
    initMs = Date.now() - t0;
    log('info', 'edge_ready', { init_ms: initMs });
  })().catch((e) => {
    ready = null; // retry on the next request
    console.error(JSON.stringify({ level: 'error', event: 'edge_init_failed', error: String((e as Error)?.stack ?? e).slice(0, 800) }));
    throw e;
  });
  return ready;
}

// KG_EDGE_PORT is only for local tests; on Supabase the runtime decides.
const port = Number(raw.KG_EDGE_PORT) || undefined;
let served = 0;
Deno.serve(port ? { port } : {}, async (req) => {
  const t0 = Date.now();
  const first = served++ === 0;
  try {
    await init();
  } catch {
    return new Response(JSON.stringify({ error: 'server_error' }), { status: 503, headers: { 'content-type': 'application/json' } });
  }
  const tApp = Date.now();
  const res = await app.fetch(req);
  // Server-Timing lets us measure cold starts from outside (no data in it).
  const timing = `${first ? `init;dur=${initMs}, ` : ''}app;dur=${Date.now() - tApp}, total;dur=${Date.now() - t0}`;
  try { res.headers.set('server-timing', timing); } catch { /* immutable headers */ }
  return res;
});
