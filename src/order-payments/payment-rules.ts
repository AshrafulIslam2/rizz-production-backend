/**
 * Order tracking and advance-payment rules.
 *
 * Pure and dependency-free so every rule can be tested without a database.
 * The internal order/payment statuses (src/orders/order-status.ts) are NOT
 * changed by anything here — this file only decides what a customer is shown
 * and what a partial-payment order owes.
 */

import { OrderStatus, PaymentStatus, paymentStatusOf, statusOf } from '../orders/order-status';

// ── Shop setting ────────────────────────────────────────────────────────────

export type PaymentMode = 'cod' | 'partial';

export type PaymentSettings = {
  /** What new online orders use. Saved on each order at checkout. */
  mode: PaymentMode;
  /** Share of the product price paid in advance for a partial order. */
  advance_percent: number;
  /** Where customers send the advance. */
  bkash_number: string;
  /** "Personal", "Agent" or "Merchant" — shown so customers pick Send Money vs Payment. */
  bkash_account_type: string;
  /** Hours a partial order has to pay before it is cancelled. */
  deadline_hours: number;
  /** Extra hours after a rejection, so a customer can fix a typo. */
  reject_grace_hours: number;
};

export const DEFAULT_PAYMENT_SETTINGS: PaymentSettings = {
  mode: 'cod',
  advance_percent: 50,
  bkash_number: '',
  bkash_account_type: 'Personal',
  deadline_hours: 24,
  reject_grace_hours: 6,
};

export const BKASH_ACCOUNT_TYPES = ['Personal', 'Agent', 'Merchant'] as const;

export function paymentModeOf(raw: unknown): PaymentMode {
  return String(raw ?? '').trim().toLowerCase() === 'partial' ? 'partial' : 'cod';
}

/**
 * Validate and clean a settings update. Returns the merged settings or an
 * error a person can act on.
 */
export function cleanPaymentSettings(
  current: PaymentSettings,
  patch: Partial<Record<keyof PaymentSettings, unknown>>,
): { ok: true; value: PaymentSettings } | { ok: false; error: string } {
  const next: PaymentSettings = { ...current };

  if (patch.mode !== undefined) next.mode = paymentModeOf(patch.mode);
  if (patch.advance_percent !== undefined) {
    const p = Number(patch.advance_percent);
    if (!Number.isFinite(p) || p < 1 || p > 100) return { ok: false, error: 'Advance must be between 1% and 100%.' };
    next.advance_percent = Math.round(p * 100) / 100;
  }
  if (patch.bkash_number !== undefined) {
    const raw = String(patch.bkash_number ?? '').trim();
    if (raw && !normalizeBdPhone(raw)) return { ok: false, error: 'bKash number must be a Bangladesh mobile number, e.g. 01XXXXXXXXX.' };
    next.bkash_number = raw ? (normalizeBdPhone(raw) as string) : '';
  }
  if (patch.bkash_account_type !== undefined) {
    const t = String(patch.bkash_account_type ?? '').trim();
    const match = BKASH_ACCOUNT_TYPES.find((x) => x.toLowerCase() === t.toLowerCase());
    if (!match) return { ok: false, error: `Account type must be one of: ${BKASH_ACCOUNT_TYPES.join(', ')}.` };
    next.bkash_account_type = match;
  }
  if (patch.deadline_hours !== undefined) {
    const h = Number(patch.deadline_hours);
    if (!Number.isFinite(h) || h < 1 || h > 24 * 14) return { ok: false, error: 'Deadline must be between 1 hour and 14 days.' };
    next.deadline_hours = Math.round(h * 100) / 100;
  }
  if (patch.reject_grace_hours !== undefined) {
    const h = Number(patch.reject_grace_hours);
    if (!Number.isFinite(h) || h < 0 || h > 24 * 7) return { ok: false, error: 'Grace after rejection must be between 0 and 168 hours.' };
    next.reject_grace_hours = Math.round(h * 100) / 100;
  }

  // Partial payment with nowhere to send it would strand every new order.
  if (next.mode === 'partial' && !next.bkash_number) {
    return { ok: false, error: 'Set a bKash number before turning on partial payment.' };
  }
  return { ok: true, value: next };
}

// ── Money ───────────────────────────────────────────────────────────────────

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const num = (v: unknown) => {
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) ? x : 0;
};

/**
 * The advance a partial order owes.
 *
 * The shop's rule: a percentage of the PRODUCT price after any discount —
 * the regular price when there is no discount. The delivery charge is not
 * part of it; it is collected with the rest on delivery. Rounded UP to whole
 * taka so the customer never sends 1,199.50.
 */
export function advanceAmount(subtotal: unknown, discount: unknown, percent: unknown): number {
  const base = Math.max(0, num(subtotal) - Math.max(0, num(discount)));
  const pct = Math.min(100, Math.max(0, num(percent)));
  return Math.ceil((base * pct) / 100);
}

/** When an unpaid partial order runs out of time. */
export function paymentDeadline(from: Date, hours: unknown): Date {
  return new Date(from.getTime() + Math.max(0, num(hours)) * 3600_000);
}

// ── Identifiers ─────────────────────────────────────────────────────────────

/** No 0/O or 1/I, so a code read out over the phone cannot be misheard. */
export const TRACKING_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const TRACKING_PREFIX = 'RZ-';
export const TRACKING_LENGTH = 8;

/**
 * A new tracking code. 32^8 ≈ 10^12 possibilities, so guessing one that
 * exists is not a realistic attack even before rate limiting.
 *
 * `randomInt` is injected so tests can be deterministic; production passes
 * crypto.randomInt.
 */
export function generateTrackingCode(randomInt: (max: number) => number): string {
  let out = '';
  for (let i = 0; i < TRACKING_LENGTH; i++) out += TRACKING_ALPHABET[randomInt(TRACKING_ALPHABET.length)];
  return TRACKING_PREFIX + out;
}

/**
 * Whatever the customer typed, in stored form — or null if it cannot be one.
 * Accepts "rz-7k3q x9ab", "RZ7K3QX9AB" and "7K3QX9AB".
 */
export function normalizeTrackingCode(raw: unknown): string | null {
  let s = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.startsWith('RZ') && s.length === TRACKING_LENGTH + 2) s = s.slice(2);
  if (s.length !== TRACKING_LENGTH) return null;
  for (const ch of s) if (!TRACKING_ALPHABET.includes(ch)) return null;
  return TRACKING_PREFIX + s;
}

/** "01712345678" for any Bangladesh mobile spelling, or null. */
export function normalizeBdPhone(raw: unknown): string | null {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('880')) d = d.slice(2);
  if (d.length === 10 && d.startsWith('1')) d = '0' + d;
  return /^01[3-9]\d{8}$/.test(d) ? d : null;
}

/** Two stored phone strings are the same customer. */
export function samePhone(a: unknown, b: unknown): boolean {
  const x = normalizeBdPhone(a);
  return !!x && x === normalizeBdPhone(b);
}

/** bKash transaction IDs are 10 letters/digits; allow 8–12 for safety. */
export function normalizeTrxId(raw: unknown): string | null {
  const s = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z0-9]{8,12}$/.test(s) ? s : null;
}

/** "ORZ-012" from "orz 12", "ORZ-012", "12". */
export function normalizeOrderNumber(raw: unknown): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits || digits.length > 9) return null;
  return `ORZ-${String(Number(digits)).padStart(3, '0')}`;
}

/** 01712345678 → 017•••••678 */
export function maskPhone(raw: unknown): string {
  const d = String(raw ?? '').replace(/\D/g, '');
  if (d.length < 6) return '•••';
  return `${d.slice(0, 3)}${'•'.repeat(Math.max(3, d.length - 6))}${d.slice(-3)}`;
}

/** "Rafiqul Islam" → "R•••••• I••••" */
export function maskName(raw: unknown): string {
  const parts = String(raw ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '—';
  return parts.map((p) => p[0] + '•'.repeat(Math.min(6, Math.max(2, p.length - 1)))).join(' ');
}

// ── What the customer sees ──────────────────────────────────────────────────

export const CUSTOMER_ORDER_STATUSES = [
  'waiting_for_confirm',
  'waiting_for_payment',
  'approved',
  'shipped',
  'delivered',
  'return',
  'refund',
  'cancelled',
] as const;
export type CustomerOrderStatus = (typeof CUSTOMER_ORDER_STATUSES)[number];

export const CUSTOMER_ORDER_LABEL: Record<CustomerOrderStatus, string> = {
  waiting_for_confirm: 'Waiting for Confirm',
  waiting_for_payment: 'Waiting for Payment',
  approved: 'Approved',
  shipped: 'Shipped',
  delivered: 'Delivered',
  return: 'Return',
  refund: 'Refund',
  cancelled: 'Cancelled',
};

/**
 * The internal status in the customer's words. "Fake", "duplicate", "test"
 * and "failed" are never shown — to the customer they are all Cancelled.
 */
export function customerOrderStatus(raw: unknown): CustomerOrderStatus {
  const s: OrderStatus = statusOf(raw);
  switch (s) {
    case 'pending':
    case 'verification_required':
      return 'waiting_for_confirm';
    case 'awaiting_payment':
      return 'waiting_for_payment';
    case 'confirmed':
    case 'processing':
      return 'approved';
    case 'shipped':
      return 'shipped';
    case 'delivered':
      return 'delivered';
    case 'returned':
      return 'return';
    case 'refunded':
      return 'refund';
    default:
      return 'cancelled';
  }
}

export const CUSTOMER_PAYMENT_STATUSES = [
  'not_required',
  'unpaid',
  'verifying',
  'rejected',
  'partially_paid',
  'paid',
  'refunded',
] as const;
export type CustomerPaymentStatus = (typeof CUSTOMER_PAYMENT_STATUSES)[number];

export const CUSTOMER_PAYMENT_LABEL: Record<CustomerPaymentStatus, string> = {
  not_required: 'Not Required',
  unpaid: 'Unpaid',
  verifying: 'Verifying',
  rejected: 'Rejected',
  partially_paid: 'Partially Paid',
  paid: 'Paid',
  refunded: 'Refunded',
};

export type OrderForCustomer = {
  status?: unknown;
  payment_status?: unknown;
  payment_mode?: unknown;
};

/**
 * The payment status a customer is shown.
 *
 * Delivered reads as Paid to the customer — they handed over the cash. The
 * order's own payment_status is NOT changed by delivery: the shop still
 * records the courier's settlement separately, so "delivered but the courier
 * has not paid us yet" stays visible in the admin reports.
 */
export function customerPaymentStatus(order: OrderForCustomer): CustomerPaymentStatus {
  const status = statusOf(order?.status);
  const pay: PaymentStatus = paymentStatusOf(order?.payment_status);

  if (pay === 'refunded' || pay === 'partially_refunded') return 'refunded';
  if (status === 'delivered' || pay === 'paid') return 'paid';

  if (paymentModeOf(order?.payment_mode) === 'cod') {
    // Nothing is asked of a COD customer before delivery.
    return pay === 'partially_paid' ? 'partially_paid' : 'not_required';
  }

  switch (pay) {
    case 'verifying': return 'verifying';
    case 'rejected': return 'rejected';
    case 'partially_paid': return 'partially_paid';
    default: return 'unpaid';
  }
}

/** Whether the "Make Payment" button is shown. */
export function canMakePayment(order: OrderForCustomer): boolean {
  if (paymentModeOf(order?.payment_mode) !== 'partial') return false;
  if (statusOf(order?.status) !== 'awaiting_payment') return false;
  const pay = paymentStatusOf(order?.payment_status);
  return pay === 'unpaid' || pay === 'rejected';
}

/**
 * An unpaid partial order past its deadline, which the system cancels.
 * A payment being verified is never cancelled underneath the admin checking it.
 */
export function isPaymentExpired(
  order: OrderForCustomer & { payment_deadline?: unknown },
  now: Date,
): boolean {
  if (!canMakePayment(order)) return false;
  if (!order?.payment_deadline) return false;
  const t = new Date(order.payment_deadline as string).getTime();
  return Number.isFinite(t) && t <= now.getTime();
}

// ── Timeline ────────────────────────────────────────────────────────────────

export type HistoryLike = {
  field?: unknown;
  to_value?: unknown;
  created_at?: string | Date;
};

export type TimelineEntry = {
  kind: 'order' | 'payment';
  status: string;
  label: string;
  at: string;
};

/**
 * The order's history in the customer's words, oldest first.
 *
 * Built only from the status and payment rows — admin names, internal notes
 * and stock movements never leave the building. Consecutive entries that
 * read the same to the customer (Confirmed → Processing are both "Approved")
 * collapse into one.
 */
export function customerTimeline(
  history: HistoryLike[],
  order: OrderForCustomer & { created_at?: string | Date },
): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  let lastOrder: string | null = null;
  let lastPay: string | null = null;

  const rows = [...(history ?? [])].sort(
    (a, b) => new Date(a.created_at as string).getTime() - new Date(b.created_at as string).getTime(),
  );

  for (const h of rows) {
    const at = new Date(h.created_at as string);
    if (!Number.isFinite(at.getTime())) continue;

    if (h.field === 'status') {
      const s = customerOrderStatus(h.to_value);
      if (s === lastOrder) continue;
      lastOrder = s;
      out.push({ kind: 'order', status: s, label: CUSTOMER_ORDER_LABEL[s], at: at.toISOString() });
    } else if (h.field === 'payment_status') {
      const s = customerPaymentStatus({
        status: 'pending', payment_status: h.to_value, payment_mode: order?.payment_mode,
      });
      if (s === 'not_required' || s === lastPay) continue;
      lastPay = s;
      out.push({ kind: 'payment', status: s, label: `Payment ${CUSTOMER_PAYMENT_LABEL[s]}`, at: at.toISOString() });
    }
  }

  // An order placed before history was kept still has a start.
  if (!out.some((e) => e.kind === 'order') && order?.created_at) {
    const s = customerOrderStatus(order.status);
    out.unshift({ kind: 'order', status: s, label: CUSTOMER_ORDER_LABEL[s], at: new Date(order.created_at as string).toISOString() });
  }
  return out;
}
