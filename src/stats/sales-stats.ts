/**
 * Sales and profit — website orders and shop (POS) sales — worked out one way.
 *
 * The rules this file enforces:
 *   - A sale is a DELIVERED website order or a completed POS sale, dated when
 *     the money was earned (delivery date / sale date), in Dhaka time.
 *   - Revenue is what the customer paid for the goods: after discounts, after
 *     refunds, WITHOUT the delivery charge (that goes to the courier).
 *   - Profit is only counted where the production cost is known. Sales with
 *     no cost are shown separately instead of being counted as pure profit.
 *   - The cost recorded on the order wins; older orders use today's cost.
 *
 * Pure, so every rule is tested without a database.
 */

import { OPEN_STATUSES, PIPELINE_STATUSES, statusOf } from '../orders/order-status';

export type Channel = 'all' | 'online' | 'shop';

const DHAKA_MS = 6 * 3600_000;
const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

/** "2026-12-18" for a moment, in Dhaka. */
export function dhakaDay(d: Date | string): string {
  return new Date(new Date(d).getTime() + DHAKA_MS).toISOString().slice(0, 10);
}

/** A Dhaka date range "YYYY-MM-DD" → exact instants, both ends inclusive. */
export function rangeBounds(from?: string, to?: string): { start: Date | null; end: Date | null } {
  const ok = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
  return {
    start: ok(from) ? new Date(`${from}T00:00:00.000+06:00`) : null,
    end: ok(to) ? new Date(`${to}T23:59:59.999+06:00`) : null,
  };
}

const inRange = (d: Date, r: { start: Date | null; end: Date | null }) =>
  (!r.start || d >= r.start) && (!r.end || d <= r.end);

export type OrderIn = {
  id: string;
  status?: string | null;
  items?: unknown;
  discount_amount?: number | null;
  shipping_fee?: number | null;
  refund_amount?: number | null;
  created_at: Date | string;
  delivered_at?: Date | string | null;
  updated_at?: Date | string | null;
};

export type PosIn = {
  id: string;
  status?: string | null;
  items?: unknown;
  total?: number | null;
  created_at: Date | string;
};

export type ReturnIn = { refund_amount?: number | null; status?: string | null; created_at: Date | string };

export type ProductInfo = { id: string; name: string; slug: string; sku: string | null; image: string | null };
export type VariantInfo = { id: string; product_id: string; production_price: number | null; size: string; color: string };

type Line = { productId: string | null; units: number; revenue: number; cost: number | null; channel: 'online' | 'shop'; at: Date };

export type ProductRow = ProductInfo & {
  units: number; online_units: number; shop_units: number;
  revenue: number; profit: number; revenue_without_cost: number;
};

type Money = { revenue: number; cost: number; profit: number; revenue_without_cost: number; units: number };
const blank = (): Money => ({ revenue: 0, cost: 0, profit: 0, revenue_without_cost: 0, units: 0 });
function add(m: Money, l: Line) {
  m.revenue += l.revenue;
  m.units += l.units;
  if (l.cost === null) m.revenue_without_cost += l.revenue;
  else { m.cost += l.cost; m.profit += l.revenue - l.cost; }
}
const done = (m: Money) => ({
  revenue: round2(m.revenue), cost: round2(m.cost), profit: round2(m.profit),
  revenue_without_cost: round2(m.revenue_without_cost), units: m.units,
  /** Margin on the sales whose cost is known. */
  margin: m.revenue - m.revenue_without_cost > 0 ? round2((m.profit / (m.revenue - m.revenue_without_cost)) * 100) : 0,
});

export function buildSalesStats(input: {
  orders: OrderIn[];
  pos: PosIn[];
  returns: ReturnIn[];
  products: ProductInfo[];
  variants: VariantInfo[];
  from?: string;
  to?: string;
  channel?: Channel;
}) {
  const range = rangeBounds(input.from, input.to);
  const channel: Channel = input.channel === 'online' || input.channel === 'shop' ? input.channel : 'all';
  const productBySlug = new Map(input.products.map((p) => [p.slug, p]));
  const productById = new Map(input.products.map((p) => [p.id, p]));
  const variantById = new Map(input.variants.map((v) => [v.id, v]));
  const slugOf = new Map(input.products.map((p) => [p.id, p.slug]));
  const variantByKey = new Map(input.variants.map((v) => [`${slugOf.get(v.product_id)}|${v.size}|${v.color}`, v]));

  const lines: Line[] = [];
  const online = { delivered: 0, delivery_fees: 0, refunds: 0 };
  const shop = { sales: 0, refunds: 0 };

  // ── Website: delivered orders, dated by delivery ──
  if (channel !== 'shop') {
    for (const o of input.orders) {
      if (statusOf(o.status) !== 'delivered') continue;
      const at = new Date((o.delivered_at ?? o.updated_at ?? o.created_at) as string);
      if (!inRange(at, range)) continue;
      const items: any[] = Array.isArray(o.items) ? o.items : [];
      const gross = items.reduce((t, i) => t + n(i?.price) * (n(i?.quantity) || 1), 0);
      // Promo discount and any refund are spread over the lines by value.
      const afterDiscount = Math.max(0, gross - n(o.discount_amount));
      const refund = Math.min(afterDiscount, n(o.refund_amount));
      const factor = gross > 0 ? (afterDiscount - refund) / gross : 0;
      online.delivered++;
      online.delivery_fees += n(o.shipping_fee);
      online.refunds += refund;

      for (const i of items) {
        const units = n(i?.quantity) || 1;
        const revenue = n(i?.price) * units * factor;
        const product = productBySlug.get(String(i?.slug ?? '')) ?? null;
        const snap = i?.production_price;
        const unitCost = snap !== null && snap !== undefined && Number.isFinite(Number(snap))
          ? Number(snap)
          : variantByKey.get(`${i?.slug}|${String(i?.size ?? '')}|${String(i?.color ?? '')}`)?.production_price ?? null;
        lines.push({ productId: product?.id ?? null, units, revenue, cost: unitCost === null ? null : unitCost * units, channel: 'online', at });
      }
    }
  }

  // ── Shop: completed POS sales ──
  if (channel !== 'online') {
    for (const t of input.pos) {
      if (String(t.status ?? 'completed') !== 'completed') continue;
      const at = new Date(t.created_at as string);
      if (!inRange(at, range)) continue;
      const items: any[] = Array.isArray(t.items) ? t.items : [];
      const gross = items.reduce((s, i) => s + n(i?.price) * (n(i?.qty ?? i?.quantity) || 1), 0);
      const factor = gross > 0 ? Math.max(0, n(t.total)) / gross : 0;
      shop.sales++;
      for (const i of items) {
        const units = n(i?.qty ?? i?.quantity) || 1;
        const v = variantById.get(String(i?.variant_id ?? ''));
        const unitCost = v?.production_price ?? null;
        lines.push({
          productId: v?.product_id ?? null, units, revenue: n(i?.price) * units * factor,
          cost: unitCost === null ? null : unitCost * units, channel: 'shop', at,
        });
      }
    }
    for (const r of input.returns) {
      if (String(r.status ?? '') !== 'approved') continue;
      if (!inRange(new Date(r.created_at as string), range)) continue;
      shop.refunds += n(r.refund_amount);
    }
  }

  // ── Totals ──
  const all = blank(), on = blank(), sh = blank();
  for (const l of lines) { add(all, l); add(l.channel === 'online' ? on : sh, l); }
  // Shop refunds aren't tied to a product line: they come off revenue and profit.
  for (const m of [all, sh]) { m.revenue -= shop.refunds; m.profit -= shop.refunds; }

  // ── Products ──
  const prod = new Map<string, ProductRow>();
  for (const l of lines) {
    if (!l.productId) continue;
    const info = productById.get(l.productId);
    if (!info) continue;
    const row = prod.get(l.productId) ?? { ...info, units: 0, online_units: 0, shop_units: 0, revenue: 0, profit: 0, revenue_without_cost: 0 };
    row.units += l.units;
    if (l.channel === 'online') row.online_units += l.units; else row.shop_units += l.units;
    row.revenue += l.revenue;
    if (l.cost === null) row.revenue_without_cost += l.revenue; else row.profit += l.revenue - l.cost;
    prod.set(l.productId, row);
  }
  const products = Array.from(prod.values())
    .map((p) => ({ ...p, revenue: round2(p.revenue), profit: round2(p.profit), revenue_without_cost: round2(p.revenue_without_cost) }))
    .sort((a, b) => b.units - a.units || b.revenue - a.revenue);

  // ── Website orders by the day they were PLACED (a different question) ──
  const orders = { placed: 0, open: 0, cancelled: 0, fake: 0, returned: 0 };
  if (channel !== 'shop') {
    for (const o of input.orders) {
      const s = statusOf(o.status);
      if (s === 'test' || !inRange(new Date(o.created_at as string), range)) continue;
      if (s === 'fake' || s === 'duplicate' || s === 'failed') { orders.fake++; continue; }
      orders.placed++;
      if (OPEN_STATUSES.includes(s) || PIPELINE_STATUSES.includes(s)) orders.open++;
      else if (s === 'cancelled') orders.cancelled++;
      else if (s === 'returned' || s === 'refunded') orders.returned++;
    }
  }

  // ── By month / year, in Dhaka time ──
  const months = new Map<string, Money & { online_revenue: number; shop_revenue: number; orders_placed: number }>();
  const month = (key: string) => {
    let m = months.get(key);
    if (!m) { m = { ...blank(), online_revenue: 0, shop_revenue: 0, orders_placed: 0 }; months.set(key, m); }
    return m;
  };
  for (const l of lines) {
    const m = month(dhakaDay(l.at).slice(0, 7));
    add(m, l);
    if (l.channel === 'online') m.online_revenue += l.revenue; else m.shop_revenue += l.revenue;
  }
  if (channel !== 'online') {
    for (const r of input.returns) {
      if (String(r.status ?? '') !== 'approved' || !inRange(new Date(r.created_at as string), range)) continue;
      const m = month(dhakaDay(r.created_at).slice(0, 7));
      m.revenue -= n(r.refund_amount); m.profit -= n(r.refund_amount); m.shop_revenue -= n(r.refund_amount);
    }
  }
  if (channel !== 'shop') {
    for (const o of input.orders) {
      const s = statusOf(o.status);
      if (s === 'test' || s === 'fake' || s === 'duplicate' || s === 'failed') continue;
      if (!inRange(new Date(o.created_at as string), range)) continue;
      month(dhakaDay(o.created_at).slice(0, 7)).orders_placed++;
    }
  }
  const monthly = Array.from(months.entries())
    .map(([key, m]) => ({ month: key, ...done(m), online_revenue: round2(m.online_revenue), shop_revenue: round2(m.shop_revenue), orders_placed: m.orders_placed }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const years = new Map<string, Money & { orders_placed: number }>();
  for (const m of monthly) {
    const y = years.get(m.month.slice(0, 4)) ?? { ...blank(), orders_placed: 0 };
    y.revenue += m.revenue; y.cost += m.cost; y.profit += m.profit;
    y.revenue_without_cost += m.revenue_without_cost; y.units += m.units; y.orders_placed += m.orders_placed;
    years.set(m.month.slice(0, 4), y);
  }
  const yearly = Array.from(years.entries())
    .map(([year, y]) => ({ year, ...done(y), orders_placed: y.orders_placed }))
    .sort((a, b) => a.year.localeCompare(b.year));

  const total = done(all);
  return {
    channel,
    range: { from: input.from ?? null, to: input.to ?? null },
    summary: {
      ...total,
      sales_count: online.delivered + shop.sales,
      online: { ...done(on), delivered: online.delivered, delivery_fees: round2(online.delivery_fees), refunds: round2(online.refunds) },
      shop: { ...done(sh), sales: shop.sales, refunds: round2(shop.refunds) },
      orders,
    },
    products,
    monthly,
    yearly,
  };
}
