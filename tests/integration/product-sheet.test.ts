import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { setupTestApp, type TestCtx, type Client } from './helpers';
import { applyProductSheet, exportProductSheet, readProductSheet, SHEET_NAME } from '../../scripts/product-sheet-lib';

let ctx: TestCtx;
let shop: Client;
let hiddenId: string;
beforeAll(async () => {
  ctx = await setupTestApp('sheet');
  shop = await ctx.login('03001000001');
  [{ id: hiddenId }] = await ctx.sql<any[]>`insert into products (sku, name_en, category_id, unit_type, unit_label_en, unit_label_ur, pieces_per_unit, price, stock_qty, is_active)
    values ('0013', 'Bakeri Khaas', ${ctx.categoryId}, 'box', 'Box', 'ڈبہ', 6, null, 0, false) returning id`;
  const [img] = await ctx.sql<any[]>`insert into product_images (product_id, content_type, data, byte_size) values (${hiddenId}, 'image/png', ${PNG}, ${PNG.length}) returning id`;
  await ctx.sql`update products set image_id = ${img.id} where id = ${hiddenId}`;
});
afterAll(async () => { await ctx.close(); });

// 1x1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function workbook(file: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(file as any);
  return wb;
}
const out = async (wb: ExcelJS.Workbook) => Buffer.from(await wb.xlsx.writeBuffer());
const product = async (sku: string) => (await ctx.sql<any[]>`select * from products where sku = ${sku}`)[0];

/** A sheet as the owner might send it back: header wherever, extra columns, values typed loosely. */
async function sheet(rows: unknown[][], headerAt = 1) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(SHEET_NAME);
  ws.getRow(headerAt).values = ['Notes', 'SKU', 'Product', 'Stock', 'Pieces Per Unit', 'Wholesale Price (Rs)', 'Active (Yes/No)'];
  rows.forEach((r, i) => { ws.getRow(headerAt + 1 + i).values = ['', ...r] as ExcelJS.CellValue[]; });
  return out(wb);
}

describe('exporting the sheet', () => {
  it('lists hidden products only, with photo, current values and only the four fields to fill unlocked', async () => {
    const { file, count } = await exportProductSheet(ctx.sql);
    const ws = (await workbook(file)).getWorksheet(SHEET_NAME)!;
    expect(ws.getRow(1).values).toEqual([, 'SKU', 'Photo', 'Product', 'Urdu name', 'Category', 'Unit', 'Stock', 'Pieces Per Unit', 'Wholesale Price (Rs)', 'Active (Yes/No)']);
    const skus = Array.from({ length: count }, (_, i) => ws.getRow(i + 2).getCell(1).value);
    expect(skus).toEqual(['0013', 'INACT']); // not active products, not deleted (archived) ones
    const r = ws.getRow(2);
    expect([r.getCell(3).value, r.getCell(6).value, r.getCell(7).value, r.getCell(8).value, r.getCell(9).value, r.getCell(10).value])
      .toEqual(['Bakeri Khaas', 'Box', 0, 6, null, 'No']);
    expect(ws.getRow(3).getCell(9).value).toBe(100);
    expect(ws.getImages()).toHaveLength(1);
    expect(r.getCell(1).protection?.locked).not.toBe(false);
    for (const c of [7, 8, 9, 10]) expect(r.getCell(c).protection.locked).toBe(false);
    expect(r.getCell(10).dataValidation).toMatchObject({ type: 'list', formulae: ['"Yes,No"'] });
  });

  it('with all, includes active products too', async () => {
    const { count } = await exportProductSheet(ctx.sql, { all: true });
    const [{ n }] = await ctx.sql<any[]>`select count(*)::int as n from products where archived_at is null`;
    expect(count).toBe(n);
  });
});

describe('applying the filled sheet', () => {
  it('reads the exported sheet back after the owner fills it in, checks it, then saves it', async () => {
    const wb = await workbook((await exportProductSheet(ctx.sql)).file);
    const r = wb.getWorksheet(SHEET_NAME)!.getRow(2);
    r.getCell(7).value = 40; r.getCell(8).value = 12; r.getCell(9).value = 360; r.getCell(10).value = 'Yes';
    const read = await readProductSheet(await out(wb));
    expect(read.errors).toEqual([]);
    expect(read.rows).toEqual([
      { row: 2, sku: '0013', stock: 40, pieces_per_unit: 12, price: 360, active: true },
      { row: 3, sku: 'INACT', stock: 50, price: 100, active: false },
    ]);

    const check = await applyProductSheet(ctx.sql, read.rows);
    expect(check).toMatchObject({ errors: [], unchanged: 1, written: false });
    expect(check.changed).toEqual([{ row: 2, sku: '0013', name_en: 'Bakeri Khaas', changes: {
      price: { from: null, to: 360 }, pieces_per_unit: { from: 6, to: 12 }, is_active: { from: false, to: true }, stock_qty: { from: 0, to: 40 } } }]);
    expect(await product('0013')).toMatchObject({ is_active: false, stock_qty: 0 }); // a check saves nothing

    const saved = await applyProductSheet(ctx.sql, read.rows, { write: true });
    expect(saved.written).toBe(true);
    expect(await product('0013')).toMatchObject({ price: 360, pieces_per_unit: 12, stock_qty: 40, is_active: true });
    const [m] = await ctx.sql<any[]>`select change, stock_after, reason from inventory_movements where product_id = ${hiddenId}`;
    expect(m).toEqual({ change: 40, stock_after: 40, reason: 'adjustment' });
    const [a] = await ctx.sql<any[]>`select details from audit_log where action = 'product_update' and entity_id = ${hiddenId}`;
    expect(a.details).toMatchObject({ source: 'owner_sheet', price: { from: null, to: 360 } });
    const cat = (await shop.get('/api/shop/catalogue')).body.products;
    expect(cat.find((x: any) => x.id === hiddenId)).toMatchObject({ name_en: 'Bakeri Khaas' });

    const again = await applyProductSheet(ctx.sql, read.rows, { write: true });
    expect(again).toMatchObject({ changed: [], unchanged: 2 }); // sending the same sheet twice changes nothing
  });

  it('accepts prices and numbers as people type them; an empty cell keeps what the app has', async () => {
    const file = await sheet([[13, 'x', '', '', 'Rs 1,200', 'yes'], ['INACT', 'x', '75', ' 24 ', '220/-', '']], 3);
    const read = await readProductSheet(file);
    expect(read.errors).toEqual([]);
    expect(read.rows).toEqual([
      { row: 4, sku: '0013', price: 1200, active: true },
      { row: 5, sku: 'INACT', stock: 75, pieces_per_unit: 24, price: 220 },
    ]);
  });

  it('saves nothing when any row is wrong, and names each wrong row', async () => {
    await ctx.sql`insert into products (sku, name_en, category_id, price, stock_qty, is_active) values ('0014', 'No Price Yet', ${ctx.categoryId}, null, 0, false)`;
    const file = await sheet([
      ['INACT', 'x', 10, 6, 150, 'Yes'],      // fine on its own
      ['0014', 'x', 5, 6, '', 'Yes'],         // Yes without a price
      ['NOPE', 'x', 1, 1, 1, 'No'],           // unknown SKU
      ['ARCH', 'x', 1, 1, 1, 'No'],           // deleted in the app
      ['INACT', 'x', 1, 1, 1, 'No'],          // same SKU twice
      ['P1', 'x', -1, 2.5, 'cheap', 'Maybe'], // bad values
    ]);
    const read = await readProductSheet(file);
    expect(read.errors.map((e) => [e.row, e.error.split(' ')[0]])).toEqual([[7, 'Stock'], [7, 'Pieces'], [7, 'Wholesale'], [7, 'Active']]);
    const r = await applyProductSheet(ctx.sql, read.rows, { write: true });
    expect(r.written).toBe(false);
    expect(r.errors.map((e) => [e.row, e.sku, e.error])).toEqual([
      [3, '0014', 'No Price Yet: Active is Yes but there is no Wholesale Price'],
      [4, 'NOPE', 'no product with this SKU in the app'],
      [5, 'ARCH', 'Product ARCH was deleted in the app'],
      [6, 'INACT', 'SKU is also on row 2'],
    ]);
    expect(await product('INACT')).toMatchObject({ stock_qty: 50, price: 100, is_active: false });
  });

  it('refuses a file without the columns to fill', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Sheet1').getRow(1).values = ['SKU', 'Stock'];
    await expect(readProductSheet(await out(wb))).rejects.toThrow(/columns not found: pieces, price, active/);
  });
});
