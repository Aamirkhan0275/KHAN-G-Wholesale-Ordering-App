import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sql } from './db.js';
import { applyMigrations } from './migrations-core.js';

/** Node: apply supabase/migrations/*.sql in filename order, each exactly once. */
export async function migrate(sql: Sql, dir: string): Promise<string[]> {
  const files = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).map((name) => ({ name, body: readFileSync(join(dir, name), 'utf8') }));
  return applyMigrations(sql, files);
}
