/**
 * Wholesale invoice arithmetic and payment status — pure, so it is tested
 * without a database. Status is never typed by hand; it comes from payments.
 */

export type InvoiceLine = {
  product_id: string | null;
  name: string;
  code: string | null;
  color: string | null;
  image: string | null;
  qty: number;
  unit_price: number;
  total: number;
};

export type PayStatus = 'due' | 'partial' | 'cleared' | 'cancelled';

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const str = (v: unknown, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** Clean the lines the form sent. Returns an error a person can act on. */
export function cleanLines(input: unknown): { ok: true; lines: InvoiceLine[] } | { ok: false; error: string } {
  const list: any[] = Array.isArray(input) ? input : [];
  if (!list.length) return { ok: false, error: 'Add at least one product.' };
  const lines: InvoiceLine[] = [];
  for (const [i, l] of list.entries()) {
    const name = str(l?.name, 200);
    const qty = Math.floor(Number(l?.qty));
    const price = Number(l?.unit_price);
    if (!name) return { ok: false, error: `Line ${i + 1}: product name is required.` };
    if (!Number.isFinite(qty) || qty <= 0) return { ok: false, error: `${name}: quantity must be at least 1 pair.` };
    if (!Number.isFinite(price) || price < 0) return { ok: false, error: `${name}: price per pair cannot be negative.` };
    lines.push({
      product_id: str(l?.product_id, 60),
      name,
      code: str(l?.code, 80),
      color: str(l?.color, 80),
      image: str(l?.image, 1000),
      qty,
      unit_price: round2(price),
      total: round2(qty * price),
    });
  }
  return { ok: true, lines };
}

export function invoiceTotals(lines: InvoiceLine[], discount: unknown, delivery: unknown) {
  const subtotal = round2(lines.reduce((t, l) => t + l.total, 0));
  const d = Math.max(0, Number(discount) || 0);
  const c = Math.max(0, Number(delivery) || 0);
  const pairs = lines.reduce((t, l) => t + l.qty, 0);
  return {
    items: lines.length,
    pairs,
    dozens: Math.floor(pairs / 12),
    extra_pairs: pairs % 12,
    subtotal,
    discount: round2(d),
    delivery_charge: round2(c),
    grand_total: round2(subtotal - d + c),
  };
}

export type PaymentLike = { amount: number; voided_at?: Date | string | null };

export function paymentState(grandTotal: number, payments: PaymentLike[], cancelled = false) {
  const received = round2(payments.filter((p) => !p.voided_at).reduce((t, p) => t + (Number(p.amount) || 0), 0));
  const due = round2(Math.max(0, grandTotal - received));
  const status: PayStatus = cancelled ? 'cancelled' : received <= 0 ? 'due' : due <= 0.009 ? 'cleared' : 'partial';
  return { received, due, status };
}

/** WH-0001 style; the highest existing number + 1, so a gap never causes a clash. */
export function nextInvoiceNumber(existing: string[]): string {
  let max = 0;
  for (const s of existing) {
    const n = Number(String(s ?? '').replace(/\D/g, ''));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `WH-${String(max + 1).padStart(4, '0')}`;
}

/** Short human summary of what changed on an edit, for the history. */
export function diffSummary(before: Record<string, any>, after: Record<string, any>): string {
  const parts: string[] = [];
  const money = (v: unknown) => `৳${Number(v || 0).toLocaleString('en-US')}`;
  for (const [k, label] of [['grand_total', 'Grand total'], ['discount', 'Discount'], ['delivery_charge', 'Delivery']] as const) {
    if (round2(Number(before[k] || 0)) !== round2(Number(after[k] || 0))) parts.push(`${label} ${money(before[k])} → ${money(after[k])}`);
  }
  const lines = (x: any) => (Array.isArray(x.items) ? x.items : []).map((l: any) => `${l.name}|${l.color}|${l.qty}|${l.unit_price}`).join(';');
  if (lines(before) !== lines(after)) parts.push('Products changed');
  if ((before.client_id ?? '') !== (after.client_id ?? '')) parts.push('Client changed');
  if (String(before.invoice_date ?? '').slice(0, 10) !== String(after.invoice_date ?? '').slice(0, 10)) parts.push('Date changed');
  if ((before.note ?? '') !== (after.note ?? '')) parts.push('Note changed');
  return parts.join(' · ') || 'No changes';
}
