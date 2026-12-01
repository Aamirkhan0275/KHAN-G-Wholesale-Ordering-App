/**
 * Adds a batch of products from a manifest: npm run products:import -- <manifest.json> [--activate]
 * The manifest is a JSON array of ImportItem fields, with `image` as a photo path
 * relative to the manifest. Connects with DATABASE_URL, or PGHOST/PGUSER/PGPASSWORD.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createDb } from '../server/lib/db.js';
import { databaseUrlFrom } from '../server/lib/env.js';
import { importProducts, type ImportItem } from './import-products-lib.js';

const args = process.argv.slice(2);
const manifest = args.find((a) => !a.startsWith('--'));
if (!manifest) {
  console.error('usage: npm run products:import -- <manifest.json> [--activate]');
  process.exit(2);
}
const url = databaseUrlFrom(process.env);
if (!url) {
  console.error('Set DATABASE_URL (or PGHOST/PGUSER/PGPASSWORD).');
  process.exit(2);
}
const base = dirname(resolve(manifest));
const raw: any[] = JSON.parse(readFileSync(manifest, 'utf8'));
const items: ImportItem[] = raw.map((r) => ({ ...r, image: readFileSync(resolve(base, r.image)) }));

const sql = createDb(url, 1);
try {
  const r = await importProducts(sql, items, { activate: args.includes('--activate') });
  for (const p of r.added) console.log(`added ${p.sku}  ${p.name_en}`);
  for (const n of r.skipped) console.log(`skipped (already in the app)  ${n}`);
  console.log(`${r.added.length} added, ${r.skipped.length} skipped`);
} finally {
  await sql.end();
}
