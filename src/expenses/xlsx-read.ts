/** Reads the cells of an Excel workbook (.xlsx) without any package. Values only: no styles, no formulas. */
import { inflateRawSync } from 'zlib';

export type Cell = string | number | boolean | null;
/** `n` is the row number Excel shows. Rows with nothing in them are left out. */
export type SheetRow = { n: number; cells: Cell[] };
export type SheetData = { name: string; rows: SheetRow[] };
export type Workbook = { sheets: SheetData[]; date1904: boolean };

/** Said to the person who chose the file. */
export class NotExcel extends Error {}

const LIMIT = 80 * 1024 * 1024;
const DAMAGED = 'This Excel file is damaged and could not be read. Open it in Excel, save it again and try once more.';

// ── ZIP ──────────────────────────────────────────────────────────────────────

function unzip(b: Buffer): (name: string) => string | null {
  if (b.length > 8 && b.readUInt32BE(0) === 0xd0cf11e0) {
    throw new NotExcel('This is an old .xls file or has a password. Open it in Excel, choose File → Save As → "Excel Workbook (.xlsx)" and use that file.');
  }
  if (b.length < 22 || b.readUInt16BE(0) !== 0x504b) throw new NotExcel('This is not an Excel workbook. Choose a file that ends with .xlsx (not .csv or .pdf).');
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) if (b.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new NotExcel(DAMAGED);

  const parts = new Map<string, { at: number; size: number; method: number }>();
  let p = b.readUInt32LE(end + 16);
  for (let left = b.readUInt16LE(end + 10); left > 0 && p + 46 <= b.length && b.readUInt32LE(p) === 0x02014b50; left--) {
    const name = b.readUInt16LE(p + 28);
    parts.set(key(b.toString('utf8', p + 46, p + 46 + name)), { method: b.readUInt16LE(p + 10), size: b.readUInt32LE(p + 20), at: b.readUInt32LE(p + 42) });
    p += 46 + name + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return (name) => {
    const f = parts.get(key(name));
    if (!f) return null;
    if (f.at + 30 > b.length || b.readUInt32LE(f.at) !== 0x04034b50) throw new NotExcel(DAMAGED);
    const from = f.at + 30 + b.readUInt16LE(f.at + 26) + b.readUInt16LE(f.at + 28);
    const raw = b.subarray(from, from + f.size);
    if (f.method === 0) return raw.toString('utf8');
    if (f.method !== 8) throw new NotExcel(DAMAGED);
    try { return inflateRawSync(raw, { maxOutputLength: LIMIT }).toString('utf8'); } catch { throw new NotExcel(DAMAGED); }
  };
}
const key = (name: string) => name.replace(/\\/g, '/').replace(/^\//, '').toLowerCase();

// ── XML ──────────────────────────────────────────────────────────────────────

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (t: string) => t
  .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|amp|quot|apos));/gi, (_, hex, dec, name) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : NAMED[name.toLowerCase()]))
  // Excel writes characters XML cannot hold as _x000D_
  .replace(/_x([0-9A-F]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)')`));
  return m ? decode(m[1] ?? m[2] ?? '') : null;
};
/** Every <name …>…</name> in order, with or without a namespace prefix. */
const each = (name: string) => new RegExp(`<(?:\\w+:)?${name}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</(?:\\w+:)?${name}>)`, 'g');
const TEXT = each('t'); const ROW = each('row'); const CELL = each('c'); const SHARED = each('si');
/** The text of a cell; a cell with several fonts keeps it in pieces. Reading aids for Japanese (rPh) are not text. */
const textOf = (xml: string) => [...xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '').matchAll(TEXT)].map((m) => decode(m[2] ?? '')).join('');

/** "AB12" → 27 */
function column(ref: string): number {
  let n = 0;
  for (const c of ref) { const k = c.charCodeAt(0) & 0xdf; if (k < 65 || k > 90) break; n = n * 26 + k - 64; }
  return n - 1;
}

function rowsOf(xml: string, shared: string[]): SheetRow[] {
  const out: SheetRow[] = [];
  const from = xml.search(/<(?:\w+:)?sheetData\b/);
  if (from < 0) return out;
  let n = 0;
  for (const row of xml.slice(from).matchAll(ROW)) {
    n = Number(attr(row[1], 'r')) || n + 1;
    if (!row[2]) continue;
    const cells: Cell[] = [];
    let at = -1; let some = false;
    for (const c of row[2].matchAll(CELL)) {
      const ref = attr(c[1], 'r');
      at = ref ? column(ref) : at + 1;
      if (at < 0 || at > 200 || c[2] === undefined) continue;
      const type = attr(c[1], 't') ?? 'n';
      const raw = c[2].match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1];
      let v: Cell = null;
      if (type === 'inlineStr') v = textOf(c[2]);
      else if (raw === undefined) v = null;
      else if (type === 's') v = shared[Number(raw)] ?? null;
      else if (type === 'b') v = raw.trim() === '1';
      else if (type === 'n') { const x = Number(raw); v = Number.isFinite(x) ? x : null; }
      else v = decode(raw); // str, e (#N/A), d
      if (typeof v === 'string' && !v.trim()) v = null;
      if (v === null) continue;
      while (cells.length < at) cells.push(null);
      cells[at] = v; some = true;
    }
    if (some) out.push({ n, cells });
    if (out.length > 20_000) throw new NotExcel('This sheet has more than 20,000 rows. Split it into smaller files.');
  }
  return out;
}

export function readWorkbook(file: Buffer): Workbook {
  const open = unzip(file);
  const book = open('xl/workbook.xml');
  if (!book) throw new NotExcel('This is not an Excel workbook. Choose a file that ends with .xlsx.');
  const targets = new Map([...(open('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<(?:\w+:)?Relationship\b([^>]*)>/g)].map((m) => [attr(m[1], 'Id'), attr(m[1], 'Target') ?? '']));
  const shared = [...(open('xl/sharedStrings.xml') ?? '').matchAll(SHARED)].map((m) => textOf(m[2] ?? ''));
  const sheets: SheetData[] = [];
  for (const m of book.matchAll(/<(?:\w+:)?sheet\b([^>]*)>/g)) {
    const target = targets.get(attr(m[1], '(?:\\w+:)?id'));
    if (!target) continue;
    const xml = open(target.startsWith('/') ? target : `xl/${target}`);
    if (xml) sheets.push({ name: attr(m[1], 'name') ?? '', rows: rowsOf(xml, shared) });
  }
  if (!sheets.length) throw new NotExcel(DAMAGED);
  return { sheets, date1904: /<(?:\w+:)?workbookPr\b[^>]*date1904="(?:1|true)"/.test(book) };
}
