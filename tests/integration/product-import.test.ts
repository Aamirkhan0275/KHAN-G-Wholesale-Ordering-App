import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestApp, type TestCtx, type Client } from './helpers';
import { importProducts, nextSkus, type ImportItem } from '../../scripts/import-products-lib';

let ctx: TestCtx;
let shop: Client, admin: Client;
beforeAll(async () => {
  ctx = await setupTestApp('import');
  shop = await ctx.login('03001000001');
  admin = await ctx.login('03000000009');
});
afterAll(async () => { await ctx.close(); });

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const item = (name_en: string, extra: Partial<ImportItem> = {}): ImportItem => ({
  name_en, name_ur: 'کیفے', description_en: `${name_en} box`, description_ur: 'ڈبہ', category_en: 'biscuits',
  unit: 'box', pieces_per_unit: 12, image: JPEG, ...extra,
});

describe('nextSkus', () => {
  it('continues the 4-digit series below 1000 and skips taken codes', () => {
    expect(nextSkus(['0001', '0012', '1111', '1112', 'P1'], 3)).toEqual(['0013', '0014', '0015']);
    expect(nextSkus(['0001', '0003'], 2)).toEqual(['0004', '0005']);
    expect(nextSkus([], 1)).toEqual(['0001']);
  });
});

describe('bulk product import', () => {
  it('adds products hidden, unpriced, with photo, units and an audit entry', async () => {
    const r = await importProducts(ctx.sql, [item('Cafe Rs 20'), item('Gold Coins Jar', { unit: 'jar', pieces_per_unit: 60 })]);
    expect(r.added.map((p) => p.name_en)).toEqual(['Cafe Rs 20', 'Gold Coins Jar']);
    expect(r.skipped).toEqual([]);
    const rows = await ctx.sql<any[]>`select p.*, i.content_type, i.byte_size from products p join product_images i on i.id = p.image_id
      where p.id in ${ctx.sql(r.added.map((p) => p.id))} order by p.sku`;
    expect(rows[0]).toMatchObject({ category_id: ctx.categoryId, unit_type: 'box', unit_label_en: 'Box', unit_label_ur: 'ڈبہ',
      pieces_per_unit: 12, price: null, stock_qty: 0, is_active: false, content_type: 'image/jpeg', byte_size: JPEG.length });
    expect(rows[1]).toMatchObject({ unit_type: 'pack', unit_label_en: 'Jar', pieces_per_unit: 60 });
    const audits = await ctx.sql`select details from audit_log where action = 'product_create' and entity_id in ${ctx.sql(r.added.map((p) => p.id))}`;
    expect(audits).toHaveLength(2);
    expect(audits[0].details.source).toBe('bulk_import');
  });

  it('keeps hidden products out of the shop catalogue but shows them to the admin with their photo', async () => {
    const [p] = await ctx.sql<any[]>`select id, image_id from products where name_en = 'Cafe Rs 20'`;
    const cat = (await shop.get('/api/shop/catalogue')).body.products;
    expect(cat.find((x: any) => x.id === p.id)).toBeUndefined();
    const list = (await admin.get('/api/admin/products')).body.products;
    expect(list.find((x: any) => x.id === p.id)).toMatchObject({ is_active: false, image_id: p.image_id });
  });

  it('is safe to run again: products already in the app are skipped', async () => {
    const r = await importProducts(ctx.sql, [item('cafe rs 20'), item('Wobbly Jelly')]);
    expect(r.skipped).toEqual(['cafe rs 20']);
    expect(r.added.map((p) => p.name_en)).toEqual(['Wobbly Jelly']);
    const [{ n }] = await ctx.sql<any[]>`select count(*)::int as n from products where lower(name_en) = 'cafe rs 20'`;
    expect(n).toBe(1);
  });

  it('with activate, products are visible to shops straight away', async () => {
    const r = await importProducts(ctx.sql, [item('Kake Chocolate')], { activate: true });
    const cat = (await shop.get('/api/shop/catalogue')).body.products;
    expect(cat.find((x: any) => x.id === r.added[0].id)).toMatchObject({ name_en: 'Kake Chocolate', price: null });
  });

  it('adds nothing when any item is wrong (unknown category, bad photo, duplicate name)', async () => {
    const before = (await ctx.sql<any[]>`select count(*)::int as n from products`)[0].n;
    await expect(importProducts(ctx.sql, [item('Good One'), item('Bad Cat', { category_en: 'Toys' })])).rejects.toThrow(/categories not found: Toys/);
    await expect(importProducts(ctx.sql, [item('Bad Photo', { image: Buffer.from('not an image') })])).rejects.toThrow(/not JPEG/);
    await expect(importProducts(ctx.sql, [item('Twice'), item('twice')])).rejects.toThrow(/twice/);
    const after = (await ctx.sql<any[]>`select count(*)::int as n from products`)[0].n;
    expect(after).toBe(before);
  });
});
