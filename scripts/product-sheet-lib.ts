/**
 * The owner's product sheet: an Excel file of products (hidden ones by default) with
 * Stock, Pieces Per Unit, Wholesale Price and Active (Yes/No) to fill in, and the way
 * back in. Applying is all-or-nothing: any wrong row means nothing changes, and the
 * errors name the Excel row so the owner can fix it. Each changed product gets an
 * audit entry, and a stock change an inventory movement, as the admin screen does.
 */
import ExcelJS from 'exceljs';
import type { Sql } from '../server/lib/db.js';
import { log } from '../server/lib/log.js';

export const SHEET_NAME = 'Products';
const HEADERS = ['SKU', 'Photo', 'Product', 'Urdu name', 'Category', 'Unit', 'Stock', 'Pieces Per Unit', 'Wholesale Price (Rs)', 'Active (Yes/No)'];
const EDITABLE_FROM = 7; // Stock … Active
const PHOTO_PX = 70;

export interface SheetRow { row: number; sku: string; stock?: number; pieces_per_unit?: number; price?: number; active?: boolean }
export interface RowError { row: number; sku: string; error: string }
export interface ProductChange { row: number; sku: string; name_en: string; changes: Record<string, { from: unknown; to: unknown }> }

// ------------------------------------------------------------------ export

export async function exportProductSheet(sql: Sql, opts: { all?: boolean } = {}): Promise<{ file: Buffer; count: number }> {
  const rows = await sql<any[]>`
    select p.sku, p.name_en, p.name_ur, c.name_en as category, p.unit_label_en, p.stock_qty, p.pieces_per_unit,
           p.price, p.is_active, i.content_type, i.data
    from products p left join categories c on c.id = p.category_id left join product_images i on i.id = p.image_id
    where p.archived_at is null and (${!!opts.all} or not p.is_active)
    order by p.sku`;

  const wb = new ExcelJS.Workbook();
  wb.creator = 'KHAN G';
  const ws = wb.addWorksheet(SHEET_NAME, { views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }] });
  ws.columns = HEADERS.map((h, i) => ({ header: h, width: [10, 12, 42, 24, 16, 10, 12, 16, 20, 16][i] }));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  head.height = 32;
  head.eachCell((cell, col) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: col >= EDITABLE_FROM ? 'FFB45309' : 'FF1F2937' } };
  });

  rows.forEach((p, i) => {
    const r = ws.addRow([p.sku, null, p.name_en, p.name_ur, p.category, p.unit_label_en, p.stock_qty, p.pieces_per_unit,
      p.price == null ? null : Number(p.price), p.is_active ? 'Yes' : 'No']);
    r.height = PHOTO_PX * 0.78;
    r.alignment = { vertical: 'middle', wrapText: true };
    r.getCell(1).numFmt = '@';
    r.getCell(9).numFmt = '#,##0.##';
    for (let col = EDITABLE_FROM; col <= HEADERS.length; col++) {
      const cell = r.getCell(col);
      cell.protection = { locked: false };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    }
    r.getCell(7).dataValidation = { type: 'whole', operator: 'between', formulae: [0, 1000000], allowBlank: true, showErrorMessage: true, error: 'Stock: a whole number, 0 or more' };
    r.getCell(8).dataValidation = { type: 'whole', operator: 'between', formulae: [1, 100000], allowBlank: true, showErrorMessage: true, error: 'Pieces per unit: a whole number, 1 or more' };
    r.getCell(9).dataValidation = { type: 'decimal', operator: 'between', formulae: [0, 99999999], allowBlank: true, showErrorMessage: true, error: 'Wholesale price: a number in rupees' };
    r.getCell(10).dataValidation = { type: 'list', formulae: ['"Yes,No"'], allowBlank: true, showErrorMessage: true, error: 'Choose Yes or No' };
    const ext = p.content_type === 'image/png' ? 'png' : p.content_type === 'image/jpeg' ? 'jpeg' : null;
    if (ext && p.data) {
      const id = wb.addImage({ buffer: p.data, extension: ext });
      ws.addImage(id, { tl: { col: 1.08, row: i + 1.06 }, ext: { width: PHOTO_PX, height: PHOTO_PX }, editAs: 'oneCell' });
    }
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: HEADERS.length } };
  await ws.protect('', { autoFilter: true, sort: true, formatColumns: true, formatRows: true });

  const help = wb.addWorksheet('How to fill');
  help.getColumn(1).width = 100;
  [
    'Fill in the four yellow columns on the Products sheet, then send the file back.',
    '',
    'Stock: how many units you have now (whole number). It replaces the stock in the app.',
    'Pieces Per Unit: how many pieces are in one box / pack / carton.',
    'Wholesale Price (Rs): the price of one unit, in rupees.',
    'Active (Yes/No): Yes shows the product to shops; No keeps it hidden. A product needs a price to be Yes.',
    '',
    'Leave a cell empty to keep what the app has now. Do not change the SKU column: it is how each row is matched.',
    'The other columns are locked so they are not changed by mistake (Review > Unprotect Sheet unlocks them; there is no password).',
  ].forEach((t, i) => { help.getCell(i + 1, 1).value = t; help.getRow(i + 1).font = i === 0 ? { bold: true, size: 13 } : {}; });

  return { file: Buffer.from(await wb.xlsx.writeBuffer()), count: rows.length };
}

// ------------------------------------------------------------------ reading the sheet back

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');

function plain(v: ExcelJS.CellValue): unknown {
  if (v && typeof v === 'object') {
    if ('result' in v) return (v as any).result;
    if ('richText' in v) return (v as any).richText.map((t: any) => t.text).join('');
    if ('text' in v) return (v as any).text;
  }
  return v;
}

function blank(v: unknown) { return v == null || String(v).trim() === ''; }

function toNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  const s = String(v).trim().toLowerCase().replace(/^rs\.?/, '').replace(/\/-$/, '').replace(/[,\s]/g, '');
  return s === '' ? NaN : Number(s);
}

const YES = new Set(['yes', 'y', 'true', '1', 'haan', 'han', 'ہاں']);
const NO = new Set(['no', 'n', 'false', '0', 'nahi', 'nahin', 'نہیں']);

/** Reads the Products sheet by its header names, so moved or extra columns do not matter. */
export async function readProductSheet(file: Buffer): Promise<{ rows: SheetRow[]; errors: RowError[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(file as any);
  const ws = wb.getWorksheet(SHEET_NAME) ?? wb.worksheets[0];
  if (!ws) throw new Error('the file has no sheets');

  let headerRow = 0;
  const col: Record<string, number> = {};
  for (let r = 1; r <= Math.min(10, ws.rowCount) && !headerRow; r++) {
    ws.getRow(r).eachCell((cell, c) => {
      const h = norm(plain(cell.value));
      if (h === 'sku') col.sku = c;
      else if (h === 'stock') col.stock = c;
      else if (h === 'piecesperunit') col.pieces = c;
      else if (h.startsWith('wholesaleprice')) col.price = c;
      else if (h.startsWith('active')) col.active = c;
    });
    if (col.sku) headerRow = r;
  }
  if (!headerRow) throw new Error('no SKU column found in the first 10 rows');
  const missing = ['stock', 'pieces', 'price', 'active'].filter((k) => !col[k]);
  if (missing.length) throw new Error(`columns not found: ${missing.join(', ')}`);

  const rows: SheetRow[] = [];
  const errors: RowError[] = [];
  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const get = (k: string) => plain(ws.getRow(r).getCell(col[k]).value);
    const rawSku = get('sku');
    if (blank(rawSku)) continue;
    const sku = typeof rawSku === 'number' && Number.isInteger(rawSku) && rawSku < 1000 ? String(rawSku).padStart(4, '0') : String(rawSku).trim();
    const out: SheetRow = { row: r, sku };
    const fail = (error: string) => errors.push({ row: r, sku, error });

    const whole = (k: 'stock' | 'pieces', field: 'stock' | 'pieces_per_unit', min: number, max: number, label: string) => {
      const v = get(k);
      if (blank(v)) return;
      const n = toNumber(v);
      if (!Number.isInteger(n) || n < min || n > max) fail(`${label} "${v}" is not a whole number from ${min} to ${max.toLocaleString('en')}`);
      else out[field] = n;
    };
    whole('stock', 'stock', 0, 1_000_000, 'Stock');
    whole('pieces', 'pieces_per_unit', 1, 100_000, 'Pieces Per Unit');

    const price = get('price');
    if (!blank(price)) {
      const n = toNumber(price);
      if (!Number.isFinite(n) || n < 0 || n > 99_999_999) fail(`Wholesale Price "${price}" is not a price in rupees`);
      else out.price = Math.round(n * 100) / 100;
    }
    const active = get('active');
    if (!blank(active)) {
      const a = String(active).trim().toLowerCase();
      if (YES.has(a)) out.active = true;
      else if (NO.has(a)) out.active = false;
      else fail(`Active "${active}" should be Yes or No`);
    }
    rows.push(out);
  }
  return { rows, errors };
}

// ------------------------------------------------------------------ applying it

/**
 * Checks every row against the products in the app and, when `write` is set and there
 * are no errors, saves the changes in one transaction. Without `write` it only reports.
 */
export async function applyProductSheet(sql: Sql, rows: SheetRow[], opts: { write?: boolean } = {}) {
  log('info', 'product_sheet_apply_start', { rows: rows.length, write: !!opts.write });
  try {
    const result = await sql.begin(async (tx) => {
      const errors: RowError[] = [];
      const changed: ProductChange[] = [];
      let unchanged = 0;
      const skus = [...new Set(rows.map((r) => r.sku))];
      const found: any[] = skus.length
        ? await tx<any[]>`select id, sku, name_en, stock_qty, pieces_per_unit, price, is_active, archived_at
            from products where upper(sku) in ${tx(skus.map((s) => s.toUpperCase()))} for update`
        : [];
      const bySku = new Map(found.map((p) => [p.sku.toUpperCase(), p]));
      const seen = new Map<string, number>();

      const plans: { p: any; row: SheetRow; set: Record<string, unknown>; stockChange: number }[] = [];
      for (const row of rows) {
        const key = row.sku.toUpperCase();
        if (seen.has(key)) { errors.push({ row: row.row, sku: row.sku, error: `SKU is also on row ${seen.get(key)}` }); continue; }
        seen.set(key, row.row);
        const p = bySku.get(key);
        if (!p) { errors.push({ row: row.row, sku: row.sku, error: 'no product with this SKU in the app' }); continue; }
        if (p.archived_at) { errors.push({ row: row.row, sku: row.sku, error: `${p.name_en} was deleted in the app` }); continue; }
        const price = row.price ?? (p.price == null ? null : Number(p.price));
        if (row.active && price == null) { errors.push({ row: row.row, sku: row.sku, error: `${p.name_en}: Active is Yes but there is no Wholesale Price` }); continue; }

        const set: Record<string, unknown> = {};
        const changes: ProductChange['changes'] = {};
        if (row.price !== undefined && (p.price == null || Number(p.price) !== row.price)) {
          set.price = row.price; changes.price = { from: p.price == null ? null : Number(p.price), to: row.price };
        }
        if (row.pieces_per_unit !== undefined && p.pieces_per_unit !== row.pieces_per_unit) {
          set.pieces_per_unit = row.pieces_per_unit; changes.pieces_per_unit = { from: p.pieces_per_unit, to: row.pieces_per_unit };
        }
        if (row.active !== undefined && p.is_active !== row.active) {
          set.is_active = row.active; changes.is_active = { from: p.is_active, to: row.active };
        }
        const stockChange = row.stock !== undefined ? row.stock - p.stock_qty : 0;
        if (stockChange) changes.stock_qty = { from: p.stock_qty, to: row.stock };
        if (!Object.keys(changes).length) { unchanged++; continue; }
        changed.push({ row: row.row, sku: p.sku, name_en: p.name_en, changes });
        plans.push({ p, row, set, stockChange });
      }

      const write = !!opts.write && !errors.length;
      if (write) {
        for (const { p, row, set, stockChange } of plans) {
          if (Object.keys(set).length) await tx`update products set ${tx(set as any)} where id = ${p.id}`;
          if (stockChange) {
            await tx`update products set stock_qty = ${row.stock!} where id = ${p.id}`;
            await tx`insert into inventory_movements (product_id, change, stock_after, reason, note)
              values (${p.id}, ${stockChange}, ${row.stock!}, 'adjustment', 'Owner Excel sheet')`;
          }
          await tx`insert into audit_log (action, entity, entity_id, details)
            values ('product_update', 'product', ${p.id}, ${tx.json({ source: 'owner_sheet', ...changed.find((c) => c.sku === p.sku)!.changes } as any)})`;
        }
      }
      return { errors, changed, unchanged, written: write };
    });
    log(result.errors.length ? 'warning' : 'info', 'product_sheet_apply_done',
      { changed: result.changed.length, unchanged: result.unchanged, errors: result.errors.length, written: result.written });
    return result;
  } catch (e) {
    log('error', 'product_sheet_apply_failed', { error: (e as Error).message });
    throw e;
  }
}
