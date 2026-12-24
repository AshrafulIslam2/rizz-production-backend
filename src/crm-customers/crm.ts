/**
 * Customers, built from what actually happened: website orders and shop (POS)
 * sales, joined by phone number. Nothing is copied into a second table, so the
 * numbers can never drift from the orders themselves.
 *
 * Pure and dependency-light so the rules are tested without a database.
 */

import { OPEN_STATUSES, PIPELINE_STATUSES, statusOf } from '../orders/order-status';
import { normalizeBdPhone } from '../order-payments/payment-rules';

export type OrderRow = {
  id: string;
  order_number: string;
  customer_name?: string | null;
  customer_phone?: string | null;
  customer_email?: string | null;
  address?: string | null;
  area?: string | null;
  district?: string | null;
  division?: string | null;
  status?: string | null;
  total?: number | null;
  refund_amount?: number | null;
  items?: unknown;
  created_at: Date | string;
};

export type PosRow = {
  id: string;
  tx_number: string;
  customer_name?: string | null;
  customer_phone?: string | null;
  total?: number | null;
  status?: string | null;
  items?: unknown;
  created_at: Date | string;
};

export type ReturnRow = {
  id: string;
  ref_number?: string | null;
  customer_phone?: string | null;
  refund_amount?: number | null;
  status?: string | null;
  type?: string | null;
  created_at: Date | string;
};

export type ManualRow = {
  id: string;
  name?: string | null;
  phone: string;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
  created_at: Date | string;
};

export type Channel = 'online' | 'shop' | 'both' | 'none';

export type CrmCustomer = {
  phone: string;
  name: string;
  email: string | null;
  address: string | null;
  notes: string | null;
  manual_id: string | null;
  channel: Channel;
  online: { orders: number; delivered: number; open: number; cancelled: number; fake: number; returned: number; spend: number };
  shop: { sales: number; spend: number; refunds: number };
  /** Delivered online orders + completed shop sales. */
  purchases: number;
  /** Money actually earned: delivered online (less refunds) + shop sales (less approved refunds). */
  total_spend: number;
  first_seen: string;
  last_seen: string;
  last_purchase: string | null;
  days_since_purchase: number | null;
  flags: { repeat: boolean; fake_history: boolean; high_cancel: boolean };
};

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const iso = (d: Date | string) => new Date(d).toISOString();

/** One key per person: the normalised BD mobile, else the bare digits. */
export function phoneKey(raw: unknown): string | null {
  const bd = normalizeBdPhone(raw);
  if (bd) return bd;
  const d = String(raw ?? '').replace(/\D/g, '');
  return d.length >= 6 ? d : null;
}

type Acc = CrmCustomer & { _nameAt: number; _addrAt: number };

function blank(phone: string, at: string): Acc {
  return {
    phone, name: phone, email: null, address: null, notes: null, manual_id: null, channel: 'none',
    online: { orders: 0, delivered: 0, open: 0, cancelled: 0, fake: 0, returned: 0, spend: 0 },
    shop: { sales: 0, spend: 0, refunds: 0 },
    purchases: 0, total_spend: 0,
    first_seen: at, last_seen: at, last_purchase: null, days_since_purchase: null,
    flags: { repeat: false, fake_history: false, high_cancel: false },
    _nameAt: -1, _addrAt: -1,
  };
}

function seen(c: Acc, at: string) {
  if (at < c.first_seen) c.first_seen = at;
  if (at > c.last_seen) c.last_seen = at;
}
function bought(c: Acc, at: string) {
  if (!c.last_purchase || at > c.last_purchase) c.last_purchase = at;
}

/** Everyone who has ordered online, bought in the shop, or been added by hand. */
export function buildCustomers(
  orders: OrderRow[],
  pos: PosRow[],
  returns: ReturnRow[],
  manual: ManualRow[],
  now: Date = new Date(),
): CrmCustomer[] {
  const map = new Map<string, Acc>();
  const get = (key: string, at: string) => {
    let c = map.get(key);
    if (!c) { c = blank(key, at); map.set(key, c); }
    seen(c, at);
    return c;
  };

  for (const o of orders) {
    const key = phoneKey(o.customer_phone);
    if (!key) continue;
    const s = statusOf(o.status);
    if (s === 'test') continue; // never a real customer
    const at = iso(o.created_at);
    const c = get(key, at);
    const t = new Date(at).getTime();

    // The most recent order's details are the freshest.
    if (o.customer_name && t > c._nameAt) { c.name = o.customer_name; c._nameAt = t; }
    if (t > c._addrAt) {
      const addr = [o.address, o.area, o.district, o.division].filter(Boolean).join(', ');
      if (addr) { c.address = addr; c._addrAt = t; }
      if (o.customer_email) c.email = o.customer_email;
    }

    c.online.orders++;
    if (s === 'delivered') {
      c.online.delivered++;
      c.online.spend += n(o.total) - n(o.refund_amount);
      bought(c, at);
    } else if (s === 'fake' || s === 'duplicate') c.online.fake++;
    else if (s === 'cancelled' || s === 'failed') c.online.cancelled++;
    else if (s === 'returned' || s === 'refunded') c.online.returned++;
    else if (OPEN_STATUSES.includes(s) || PIPELINE_STATUSES.includes(s)) c.online.open++;
  }

  for (const p of pos) {
    if (String(p.status ?? 'completed') !== 'completed') continue;
    const key = phoneKey(p.customer_phone);
    if (!key) continue; // walk-in sale with no phone
    const at = iso(p.created_at);
    const c = get(key, at);
    const t = new Date(at).getTime();
    if (p.customer_name && t > c._nameAt) { c.name = p.customer_name; c._nameAt = t; }
    c.shop.sales++;
    c.shop.spend += n(p.total);
    bought(c, at);
  }

  for (const r of returns) {
    if (String(r.status ?? '') !== 'approved') continue;
    const key = phoneKey(r.customer_phone);
    const c = key ? map.get(key) : undefined;
    if (!c) continue;
    c.shop.refunds += n(r.refund_amount);
  }

  // Hand-entered details win, and a hand-entered person exists even with no orders.
  for (const m of manual) {
    const key = phoneKey(m.phone);
    if (!key) continue;
    const c = map.get(key) ?? get(key, iso(m.created_at));
    c.manual_id = m.id;
    if (m.name?.trim()) c.name = m.name.trim();
    if (m.email?.trim()) c.email = m.email.trim();
    if (m.address?.trim()) c.address = m.address.trim();
    c.notes = m.notes?.trim() || null;
  }

  return Array.from(map.values()).map((c) => {
    const { _nameAt, _addrAt, ...out } = c;
    out.online.spend = round2(out.online.spend);
    out.shop.spend = round2(out.shop.spend);
    out.shop.refunds = round2(out.shop.refunds);
    out.purchases = out.online.delivered + out.shop.sales;
    out.total_spend = round2(out.online.spend + out.shop.spend - out.shop.refunds);
    out.channel = out.online.orders && out.shop.sales ? 'both' : out.online.orders ? 'online' : out.shop.sales ? 'shop' : 'none';
    out.days_since_purchase = out.last_purchase
      ? Math.floor((now.getTime() - new Date(out.last_purchase).getTime()) / 86_400_000)
      : null;
    const closed = out.online.delivered + out.online.cancelled + out.online.fake;
    out.flags = {
      repeat: out.purchases >= 2,
      fake_history: out.online.fake > 0,
      high_cancel: closed >= 2 && (out.online.cancelled + out.online.fake) / closed >= 0.5,
    };
    return out;
  });
}

export type ListQuery = {
  search?: string;
  channel?: string;
  flag?: string;
  sort?: string;
  inactive_days?: number;
};

/** Filter and sort for the list screen. */
export function filterCustomers(rows: CrmCustomer[], q: ListQuery): CrmCustomer[] {
  const term = String(q.search ?? '').trim().toLowerCase();
  const digits = term.replace(/\D/g, '');
  const inactive = Number(q.inactive_days) > 0 ? Number(q.inactive_days) : 90;

  let out = rows.filter((c) => {
    if (term) {
      const hit = c.name.toLowerCase().includes(term)
        || (c.email ?? '').toLowerCase().includes(term)
        || (digits.length >= 3 && c.phone.includes(digits));
      if (!hit) return false;
    }
    if (q.channel === 'online' && c.channel !== 'online') return false;
    if (q.channel === 'shop' && c.channel !== 'shop') return false;
    if (q.channel === 'both' && c.channel !== 'both') return false;
    if (q.flag === 'repeat' && !c.flags.repeat) return false;
    if (q.flag === 'fake' && !c.flags.fake_history) return false;
    if (q.flag === 'high_cancel' && !c.flags.high_cancel) return false;
    if (q.flag === 'inactive' && !(c.days_since_purchase !== null && c.days_since_purchase >= inactive)) return false;
    if (q.flag === 'never_bought' && c.purchases > 0) return false;
    return true;
  });

  const by = q.sort ?? 'spend';
  const time = (s: string | null) => (s ? new Date(s).getTime() : 0);
  out = [...out].sort((a, b) => {
    switch (by) {
      case 'recent': return time(b.last_seen) - time(a.last_seen);
      case 'orders': return b.purchases - a.purchases || b.total_spend - a.total_spend;
      case 'inactive': return (b.days_since_purchase ?? -1) - (a.days_since_purchase ?? -1);
      case 'name': return a.name.localeCompare(b.name);
      case 'newest': return time(b.first_seen) - time(a.first_seen);
      default: return b.total_spend - a.total_spend || b.purchases - a.purchases;
    }
  });
  return out;
}

export function summarise(rows: CrmCustomer[], now: Date = new Date()) {
  const month = now.getTime() - 30 * 86_400_000;
  return {
    customers: rows.length,
    buyers: rows.filter((c) => c.purchases > 0).length,
    repeat: rows.filter((c) => c.flags.repeat).length,
    online_only: rows.filter((c) => c.channel === 'online').length,
    shop_only: rows.filter((c) => c.channel === 'shop').length,
    both: rows.filter((c) => c.channel === 'both').length,
    fake_history: rows.filter((c) => c.flags.fake_history).length,
    new_30_days: rows.filter((c) => new Date(c.first_seen).getTime() >= month).length,
    total_spend: round2(rows.reduce((t, c) => t + c.total_spend, 0)),
  };
}
