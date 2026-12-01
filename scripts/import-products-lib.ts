/**
 * Bulk product import (owner's photo batches). Adds every item in one transaction:
 * the product row, its photo and an audit entry, exactly as the admin screen would.
 * Re-running is safe: an item whose English name already exists is skipped.
 * New products are hidden from shops unless `activate` is set, so nothing without
 * a price reaches the catalogue until the owner has priced it.
 */
import type { Sql } from '../server/lib/db.js';
import { log } from '../server/lib/log.js';

export type ImportUnit = 'box' | 'jar' | 'pack' | 'carton';

export interface ImportItem {
  name_en: string;
  name_ur?: string | null;
  description_en?: string | null;
  description_ur?: string | null;
  category_en: string;
  unit: ImportUnit;
  pieces_per_unit?: number | null;
  image: Buffer;
}

const UNITS: Record<ImportUnit, { unit_type: string; unit_label_en: string; unit_label_ur: string }> = {
  box: { unit_type: 'box', unit_label_en: 'Box', unit_label_ur: 'ڈبہ' },
  jar: { unit_type: 'pack', unit_label_en: 'Jar', unit_label_ur: 'جار' },
  pack: { unit_type: 'pack', unit_label_en: 'Pack', unit_label_ur: 'پیکٹ' },
  carton: { unit_type: 'carton', unit_label_en: 'Carton', unit_label_ur: 'کارٹن' },
};

const MAX_IMAGE_BYTES = 2_000_000;

export function imageType(buf: Buffer): string | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

/** Next free 4-digit SKUs after the highest one below 1000 (the owner's 0001, 0002… series). */
export function nextSkus(taken: string[], count: number): string[] {
  const used = new Set(taken.map((s) => s.toUpperCase()));
  let n = Math.max(0, ...taken.filter((s) => /^\d{4}$/.test(s)).map(Number).filter((v) => v < 1000)) + 1;
  const out: string[] = [];
  while (out.length < count) {
    const sku = String(n++).padStart(4, '0');
    if (!used.has(sku)) out.push(sku);
  }
  return out;
}

export async function importProducts(sql: Sql, items: ImportItem[], opts: { activate?: boolean } = {}) {
  items.forEach((it, i) => {
    if (!UNITS[it.unit]) throw new Error(`item ${i} (${it.name_en}): unknown unit ${it.unit}`);
    if (!imageType(it.image)) throw new Error(`item ${i} (${it.name_en}): photo is not JPEG, PNG or WebP`);
    if (it.image.length > MAX_IMAGE_BYTES) throw new Error(`item ${i} (${it.name_en}): photo larger than 2 MB`);
  });
  const names = items.map((it) => it.name_en.trim().toLowerCase());
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error(`the batch names "${dup}" twice`);

  log('info', 'product_import_start', { items: items.length, activate: !!opts.activate });
  try {
    const result = await sql.begin(async (tx) => {
      const cats = await tx<any[]>`select id, lower(name_en) as k from categories`;
      const catId = new Map(cats.map((c) => [c.k, c.id]));
      const missing = [...new Set(items.map((it) => it.category_en))].filter((c) => !catId.has(c.toLowerCase()));
      if (missing.length) throw new Error(`categories not found: ${missing.join(', ')}`);

      const existing = await tx<any[]>`select sku, lower(name_en) as k from products`;
      const existingNames = new Set(existing.map((p) => p.k));
      const todo = items.filter((it) => !existingNames.has(it.name_en.trim().toLowerCase()));
      const skipped = items.filter((it) => !todo.includes(it)).map((it) => it.name_en);
      const skus = nextSkus(existing.map((p) => p.sku), todo.length);
      const [s] = await tx<any[]>`select low_stock_default from app_settings where id = 1`;

      const added: { sku: string; name_en: string; id: string }[] = [];
      for (const [i, it] of todo.entries()) {
        const values = {
          sku: skus[i], name_en: it.name_en.trim(), name_ur: it.name_ur ?? null,
          description_en: it.description_en ?? null, description_ur: it.description_ur ?? null,
          category_id: catId.get(it.category_en.toLowerCase()), ...UNITS[it.unit],
          pieces_per_unit: it.pieces_per_unit ?? null, price: null, show_price: true,
          stock_qty: 0, low_stock_threshold: s?.low_stock_default ?? 5, is_active: !!opts.activate,
        };
        const [p] = await tx<any[]>`insert into products ${tx(values as any)} returning id, sku, name_en`;
        const [img] = await tx<any[]>`insert into product_images (product_id, content_type, data, byte_size)
          values (${p.id}, ${imageType(it.image)}, ${it.image}, ${it.image.length}) returning id`;
        await tx`update products set image_id = ${img.id} where id = ${p.id}`;
        await tx`insert into audit_log (action, entity, entity_id, details)
          values ('product_create', 'product', ${p.id}, ${tx.json({ sku: p.sku, source: 'bulk_import' })})`;
        added.push(p);
      }
      return { added, skipped };
    });
    log('info', 'product_import_done', { added: result.added.length, skipped: result.skipped.length });
    return result;
  } catch (e) {
    log('error', 'product_import_failed', { error: (e as Error).message });
    throw e;
  }
}
