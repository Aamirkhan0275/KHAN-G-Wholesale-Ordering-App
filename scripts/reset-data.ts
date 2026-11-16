/**
 * Wipes ALL business data (users, shops, products, orders, invoices, ledger...) and
 * optionally loads the demo data. Schema and settings row are kept.
 *   CONFIRM_RESET=yes DATABASE_URL=... npx tsx scripts/reset-data.ts [--demo]
 * Used to clean a deployment after test runs before real use.
 */
import { createDb } from '../server/lib/db.js';
import { seedDemo } from './seed-demo-lib.js';

if (process.env.CONFIRM_RESET !== 'yes') { console.error('Refusing: set CONFIRM_RESET=yes'); process.exit(2); }
const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL missing'); process.exit(2); }
const sql = createDb(url, 2);
await sql`truncate table audit_log, reminder_log, notifications, ledger_entries, inventory_movements, invoice_items, invoices,
  order_internal_notes, order_status_history, order_items, orders, favourites, shop_admin_details, shops, auth_credentials,
  app_users, product_images, products, categories restart identity cascade`;
await sql`alter sequence order_ref_seq restart with 1`;
await sql`alter sequence invoice_no_seq restart with 1`;
await sql`delete from app_settings`;
await sql`insert into app_settings (id) values (1)`;
console.log('data wiped');
if (process.argv.includes('--demo')) console.log(await seedDemo(sql));
await sql.end();
