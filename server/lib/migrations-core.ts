import type { Sql } from './db.js';
import { log } from './log.js';

export interface MigrationFile { name: string; body: string }

async function sha256(text: string): Promise<string> {
  const d = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Apply migrations in name order, each exactly once (runtime-independent: Node and Deno). */
export async function applyMigrations(sql: Sql, files: MigrationFile[]): Promise<string[]> {
  const sorted = [...files].filter((f) => /^\d{4}_.+\.sql$/.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
  const sums = new Map(await Promise.all(sorted.map(async (f) => [f.name, await sha256(f.body)] as const)));
  const applied: string[] = [];
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(724113)`;
    await tx`create table if not exists app_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())`;
    const done = new Map((await tx<{ name: string; checksum: string }[]>`select name, checksum from app_migrations`).map((r) => [r.name, r.checksum]));
    for (const f of sorted) {
      const sum = sums.get(f.name)!;
      if (done.has(f.name)) {
        if (done.get(f.name) !== sum) log('warning', 'migration_changed_after_apply', { file: f.name });
        continue;
      }
      await tx.unsafe(f.body);
      await tx`insert into app_migrations (name, checksum) values (${f.name}, ${sum})`;
      applied.push(f.name);
    }
  });
  if (applied.length) log('info', 'migrations_applied', { files: applied });
  return applied;
}
