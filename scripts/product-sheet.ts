/**
 * The owner's product sheet (Stock, Pieces Per Unit, Wholesale Price, Active):
 *   npm run products:sheet -- export <out.xlsx> [--all]   hidden products (or every product)
 *   npm run products:sheet -- apply <in.xlsx> [--write]   check the filled sheet; --write saves it
 * Connects with DATABASE_URL, or PGHOST/PGUSER/PGPASSWORD.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createDb } from '../server/lib/db.js';
import { databaseUrlFrom } from '../server/lib/env.js';
import { applyProductSheet, exportProductSheet, readProductSheet } from './product-sheet-lib.js';

const [cmd, file, ...flags] = process.argv.slice(2);
if (!['export', 'apply'].includes(cmd) || !file) {
  console.error('usage: npm run products:sheet -- export <out.xlsx> [--all] | apply <in.xlsx> [--write]');
  process.exit(2);
}
const url = databaseUrlFrom(process.env);
if (!url) {
  console.error('Set DATABASE_URL (or PGHOST/PGUSER/PGPASSWORD).');
  process.exit(2);
}

const sql = createDb(url, 1);
try {
  if (cmd === 'export') {
    const { file: buf, count } = await exportProductSheet(sql, { all: flags.includes('--all') });
    writeFileSync(file, buf);
    console.log(`${count} products written to ${file}`);
  } else {
    const read = await readProductSheet(readFileSync(file));
    const r = await applyProductSheet(sql, read.rows, { write: flags.includes('--write') && !read.errors.length });
    for (const e of [...read.errors, ...r.errors].sort((a, b) => a.row - b.row)) console.log(`row ${e.row}  ${e.sku}  ${e.error}`);
    for (const c of r.changed) {
      const parts = Object.entries(c.changes).map(([k, v]) => `${k} ${v.from ?? '-'} -> ${v.to}`);
      console.log(`${c.sku}  ${c.name_en}: ${parts.join(', ')}`);
    }
    const errors = read.errors.length + r.errors.length;
    console.log(`${r.changed.length} to change, ${r.unchanged} unchanged, ${errors} errors; ${r.written ? 'SAVED' : 'nothing saved'}`);
    if (errors) process.exitCode = 1;
  }
} finally {
  await sql.end();
}
