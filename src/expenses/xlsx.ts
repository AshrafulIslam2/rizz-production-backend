/**
 * Writes report tables as an Excel workbook (.xlsx) or CSV, without any package.
 * Every table gets a header row, filter buttons, a frozen header, ৳ formats and a
 * total row of live formulas that follow the filter.
 */
import { deflateRawSync } from 'zlib';
import type { Col, Table } from './report-types';

export type Sheet = {
  name: string;
  /** Lines above the table: company, title, period … The first is the big one. */
  heading: string[];
  tables: Table[];
};

const esc = (v: unknown) => String(v ?? '')
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function colName(i: number): string {
  let n = i + 1; let out = '';
  while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
  return out;
}
/** Excel counts days from 30 Dec 1899. */
const serial = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000) + 25569;

// Cell styles, in the order of <cellXfs> below.
const S = {
  text: 1, money: 2, qty: 3, int: 4, date: 5, percent: 6, head: 7, title: 8, sub: 9, tableTitle: 10,
  tText: 11, tMoney: 12, tQty: 13, tInt: 14, bText: 15, bMoney: 16, headRight: 17,
};
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="4"><numFmt numFmtId="164" formatCode="&quot;৳&quot;#,##0.00;[Red]\\-&quot;৳&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="#,##0.###"/><numFmt numFmtId="166" formatCode="dd\\ mmm\\ yyyy"/><numFmt numFmtId="167" formatCode="0.0#&quot;%&quot;;[Red]\\-0.0#&quot;%&quot;"/></numFmts>
<fonts count="6"><font><sz val="10"/><name val="Calibri"/></font><font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="15"/><name val="Calibri"/></font><font><sz val="9"/><color rgb="FF64748B"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="10"/><name val="Calibri"/></font></fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="hair"><color rgb="FFCBD5E1"/></bottom><diagonal/></border><border><left/><right/><top style="thin"><color rgb="FF0F172A"/></top><bottom style="double"><color rgb="FF0F172A"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="18">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="3" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>
<xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="5" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="164" fontId="5" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="165" fontId="5" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="3" fontId="5" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="0" fontId="5" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="164" fontId="5" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

const NUMERIC = ['money', 'qty', 'int', 'percent'];
const isNum = (c: Col) => NUMERIC.includes(c.type ?? 'text');

function cell(ref: string, v: unknown, col: Col, strong: boolean): string {
  if (v === null || v === undefined || v === '') return `<c r="${ref}" s="${strong ? S.bText : S.text}"/>`;
  if (col.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(String(v))) return `<c r="${ref}" s="${S.date}"><v>${serial(String(v))}</v></c>`;
  if (isNum(col) && typeof v === 'number' && Number.isFinite(v)) {
    const style = strong && col.type === 'money' ? S.bMoney : col.type === 'money' ? S.money : col.type === 'qty' ? S.qty : col.type === 'int' ? S.int : S.percent;
    return `<c r="${ref}" s="${style}"><v>${v}</v></c>`;
  }
  return str(ref, v, strong ? S.bText : S.text);
}
const str = (ref: string, v: unknown, style: number) => `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;

function sheetXml(sheet: Sheet, first: boolean): string {
  const rows: string[] = [];
  let r = 0;
  const push = (cells: string, height?: number) => { r += 1; rows.push(`<row r="${r}"${height ? ` ht="${height}" customHeight="1"` : ''}>${cells}</row>`); };
  sheet.heading.forEach((line, i) => push(str(`A${r + 1}`, line, i === 0 ? S.title : S.sub), i === 0 ? 22 : undefined));
  push('');
  const single = sheet.tables.length === 1;
  let freeze = 0; let filter = '';
  // Excel allows one filter per sheet: it goes on the longest list.
  const longest = sheet.tables.filter((t) => !t.noTotal || single).sort((a, b) => b.rows.length - a.rows.length)[0];
  const widths: number[] = [];

  for (const t of sheet.tables) {
    if (!single) push(str(`A${r + 1}`, t.title, S.tableTitle), 18);
    t.cols.forEach((c, i) => { widths[i] = Math.max(widths[i] ?? 0, c.width ?? 14); });
    push(t.cols.map((c, i) => str(`${colName(i)}${r + 1}`, c.label, isNum(c) ? S.headRight : S.head)).join(''), 30);
    const headRow = r;
    if (single) freeze = r;
    for (const row of t.rows) {
      const n = r + 1;
      push(t.cols.map((c, i) => {
        const ref = `${colName(i)}${n}`;
        const v = row[c.key];
        // "{-3}-{-2}+{-1}": a live formula on the cells above, in the same column.
        if (row._f && isNum(c) && typeof v === 'number') {
          const f = String(row._f).replace(/\{(-\d+)\}/g, (_, o) => `${colName(i)}${n + Number(o)}`);
          return `<c r="${ref}" s="${S.bMoney}"><f>${esc(f)}</f><v>${v}</v></c>`;
        }
        return cell(ref, v, c, !!row._strong);
      }).join(''));
    }
    const last = r;
    if (t === longest && t.rows.length) filter = `A${headRow}:${colName(t.cols.length - 1)}${last}`;
    if (!t.rows.length) push(str(`A${r + 1}`, t.empty ?? 'Nothing here.', S.sub));
    else if (!t.noTotal && t.cols.some((c) => c.total)) {
      const n = r + 1;
      const firstText = t.cols.findIndex((c) => !c.total);
      push(t.cols.map((c, i) => {
        const ref = `${colName(i)}${n}`;
        if (c.total) {
          const value = Math.round((t.rows.reduce((s, row) => s + (typeof row[c.key] === 'number' ? row[c.key] : 0), 0) + Number.EPSILON) * 1000) / 1000;
          return `<c r="${ref}" s="${c.type === 'money' ? S.tMoney : c.type === 'int' ? S.tInt : S.tQty}"><f>SUBTOTAL(109,${colName(i)}${headRow + 1}:${colName(i)}${last})</f><v>${value}</v></c>`;
        }
        return i === firstText ? str(ref, 'Total', S.tText) : `<c r="${ref}" s="${S.tText}"/>`;
      }).join(''));
    }
    if (t.note) push(str(`A${r + 1}`, t.note, S.sub));
    if (!single) push('');
  }
  const pane = freeze ? `<pane ySplit="${freeze}" topLeftCell="A${freeze + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${freeze + 1}" sqref="A${freeze + 1}"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView showGridLines="0"${first ? ' tabSelected="1"' : ''} workbookViewId="0">${pane}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="14"/><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w + 1}" customWidth="1"/>`).join('')}</cols><sheetData>${rows.join('')}</sheetData>${filter ? `<autoFilter ref="${filter}"/>` : ''}<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.6" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="${widths.length > 6 ? 'landscape' : 'portrait'}" fitToWidth="1" fitToHeight="${r <= 70 && widths.length <= 6 ? 1 : 0}"/><headerFooter><oddFooter>&amp;LRIZZ — Pure Leather. Pure Prestige.&amp;RPage &amp;P of &amp;N</oddFooter></headerFooter></worksheet>`;
}

export function workbook(sheets: Sheet[], creator = 'RIZZ'): Buffer {
  const names: string[] = [];
  for (const s of sheets) {
    const base = s.name.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Sheet';
    let name = base;
    for (let n = 2; names.some((x) => x.toLowerCase() === name.toLowerCase()); n++) name = `${base.slice(0, 28)} ${n}`;
    names.push(name);
  }
  const now = new Date().toISOString();
  const files: [string, string][] = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>'],
    ['docProps/core.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>${esc(creator)}</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', STYLES],
    ...sheets.map((s, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s, i === 0)]),
  ];
  return zip(files.map(([name, data]) => ({ name, data: Buffer.from(data, 'utf8') })));
}

// ── ZIP ──────────────────────────────────────────────────────────────────────

const TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = TABLE[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = []; const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const body = deflateRawSync(f.data, { level: 6 });
    const crc = crc32(f.data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0, 10); head.writeUInt16LE(0x21, 12); head.writeUInt32LE(crc, 14); head.writeUInt32LE(body.length, 18); head.writeUInt32LE(f.data.length, 22); head.writeUInt16LE(name.length, 26);
    parts.push(head, name, body);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(0x0800, 8); dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(0, 12); dir.writeUInt16LE(0x21, 14); dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(body.length, 20); dir.writeUInt32LE(f.data.length, 24); dir.writeUInt16LE(name.length, 28); dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += head.length + name.length + body.length;
  }
  const dirs = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dirs.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dirs, end]);
}

// ── CSV ──────────────────────────────────────────────────────────────────────

/** Opens straight in Excel with Bangla text intact. Text that looks like a formula is kept as text. */
export function csv(heading: string[], tables: Table[]): Buffer {
  const q = (v: unknown) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return String(v);
    let t = String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const lines: string[] = heading.map((h) => q(h));
  for (const t of tables) {
    lines.push('');
    if (tables.length > 1) lines.push(q(t.title));
    lines.push(t.cols.map((c) => q(c.label)).join(','));
    for (const r of t.rows) lines.push(t.cols.map((c) => q(r[c.key])).join(','));
    if (t.rows.length && !t.noTotal && t.cols.some((c) => c.total)) {
      const at = t.cols.findIndex((c) => !c.total);
      lines.push(t.cols.map((c, i) => (c.total ? String(Math.round(t.rows.reduce((s, r) => s + (typeof r[c.key] === 'number' ? r[c.key] : 0), 0) * 100) / 100) : i === at ? 'Total' : '')).join(','));
    }
  }
  return Buffer.from(`\ufeff${lines.join('\r\n')}\r\n`, 'utf8');
}
