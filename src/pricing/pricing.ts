/**
 * Prices — one set of rules for the website, the cart, orders and the POS.
 *
 *   Product  → Regular Price + Production Price
 *   Variant  → follows the product, unless given its own price (override)
 *   Campaign → every discount and offer price
 *
 * Final price = the lowest live campaign price for that variant on that
 * channel, else the variant's regular price. Campaigns never stack, and a
 * campaign never changes a regular or production price.
 *
 * Pure and dependency-free so every rule is tested without a database.
 */

export type Channel = 'online' | 'shop';
export const CHANNELS: Channel[] = ['online', 'shop'];

export type CampaignScope = 'all' | 'categories' | 'products' | 'variants';
export const CAMPAIGN_SCOPES: CampaignScope[] = ['all', 'categories', 'products', 'variants'];

/** Discount types that set a per-unit price (BOGO is a cart deal, not a price). */
export const PRICE_TYPES = ['PERCENT', 'FIXED', 'PRICE'] as const;
export type PriceType = (typeof PRICE_TYPES)[number];

export type CampaignLike = {
  id: string;
  name: string;
  is_active?: boolean | null;
  requires_code?: boolean | null;
  start_date?: Date | string | null;
  end_date?: Date | string | null;
  discount_type?: string | null;
  discount_value?: number | null;
  scope?: string | null;
  product_ids?: string[] | null;
  category_ids?: string[] | null;
  variant_ids?: string[] | null;
  fixed_prices?: unknown;
  channels?: string[] | null;
};

export type Target = { productId: string; categoryId?: string | null; variantId?: string | null };

export const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

const toTime = (d: unknown) => (d ? new Date(d as string).getTime() : NaN);

export function isLive(c: CampaignLike, now: Date): boolean {
  if (!c.is_active) return false;
  const s = toTime(c.start_date);
  const e = toTime(c.end_date);
  if (Number.isFinite(s) && s > now.getTime()) return false;
  if (Number.isFinite(e) && e < now.getTime()) return false;
  return true;
}

export function scopeOf(c: CampaignLike): CampaignScope {
  const s = String(c.scope ?? '').toLowerCase();
  return (CAMPAIGN_SCOPES as string[]).includes(s) ? (s as CampaignScope) : 'products';
}

/** Campaigns saved before channels existed applied to the website only. */
export function channelsOf(c: CampaignLike): Channel[] {
  const list = (c.channels ?? []).map((x) => String(x).toLowerCase()).filter((x): x is Channel => (CHANNELS as string[]).includes(x));
  return list.length ? list : ['online'];
}

/** Does this campaign cover this product / variant at all? */
export function covers(c: CampaignLike, t: Target): boolean {
  switch (scopeOf(c)) {
    case 'all':
      return true;
    case 'categories':
      return !!t.categoryId && (c.category_ids ?? []).includes(t.categoryId);
    case 'variants':
      return !!t.variantId && (c.variant_ids ?? []).includes(t.variantId);
    case 'products':
    default: {
      // Older campaigns: an empty product list meant "every product".
      const ids = c.product_ids ?? [];
      return ids.length === 0 || ids.includes(t.productId);
    }
  }
}

export function isPriceType(c: CampaignLike): boolean {
  return (PRICE_TYPES as readonly string[]).includes(String(c.discount_type ?? '').toUpperCase());
}

function fixedPriceFor(c: CampaignLike, variantId?: string | null): number | null {
  const map = c.fixed_prices;
  if (variantId && map && typeof map === 'object' && !Array.isArray(map)) {
    const v = Number((map as Record<string, unknown>)[variantId]);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  const flat = Number(c.discount_value);
  return Number.isFinite(flat) && flat >= 0 ? flat : null;
}

/**
 * The unit price this campaign gives on a regular price, or null when it does
 * not set a price. Never above the regular price, never below zero.
 */
export function campaignUnitPrice(c: CampaignLike, regular: number, variantId?: string | null): number | null {
  const type = String(c.discount_type ?? '').toUpperCase();
  const v = Number(c.discount_value);
  let price: number | null = null;
  if (type === 'PERCENT' && Number.isFinite(v)) price = regular * (1 - Math.min(100, Math.max(0, v)) / 100);
  else if (type === 'FIXED' && Number.isFinite(v)) price = regular - Math.max(0, v);
  else if (type === 'PRICE') price = fixedPriceFor(c, variantId);
  if (price === null) return null;
  return round2(Math.min(regular, Math.max(0, price)));
}

export type Offer = { price: number; campaign: { id: string; name: string; end_date: string | null } };

/**
 * The best automatic offer for one variant on one channel, or null.
 * Promo-code campaigns are not offers — they apply in the cart.
 * Several matching campaigns: the lowest price wins; they never stack.
 */
export function bestOffer(
  campaigns: CampaignLike[],
  t: Target,
  regular: number,
  channel: Channel,
  now: Date,
): Offer | null {
  let best: Offer | null = null;
  for (const c of campaigns) {
    if (c.requires_code || !isPriceType(c) || !isLive(c, now)) continue;
    if (!channelsOf(c).includes(channel) || !covers(c, t)) continue;
    const p = campaignUnitPrice(c, regular, t.variantId);
    if (p === null || p >= regular) continue;
    if (!best || p < best.price) {
      best = {
        price: p,
        campaign: { id: c.id, name: c.name, end_date: c.end_date ? new Date(c.end_date as string).toISOString() : null },
      };
    }
  }
  return best;
}

// ── Inheritance ─────────────────────────────────────────────────────────────

/** Most common value; a tie goes to the lowest. Used once to pick a product's price from its variants. */
export function modeOf(values: Array<number | null | undefined>): number | null {
  const counts = new Map<number, number>();
  for (const v of values) if (typeof v === 'number' && Number.isFinite(v)) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: number | null = null;
  let bestN = 0;
  for (const [v, n] of counts) if (n > bestN || (n === bestN && best !== null && v < best)) { best = v; bestN = n; }
  return best;
}

// ── Loss guard ──────────────────────────────────────────────────────────────

export type VariantForCheck = {
  id: string;
  productId: string;
  categoryId?: string | null;
  label: string;
  price: number;
  production_price: number | null;
};

export type LossRow = { variant_id: string; label: string; regular: number; campaign_price: number; production_price: number };

/** Variants this campaign would sell below their production cost. */
export function lossRows(c: CampaignLike, variants: VariantForCheck[]): LossRow[] {
  if (!isPriceType(c)) return [];
  const out: LossRow[] = [];
  for (const v of variants) {
    if (v.production_price === null || v.production_price === undefined) continue;
    if (!covers(c, { productId: v.productId, categoryId: v.categoryId, variantId: v.id })) continue;
    const p = campaignUnitPrice(c, v.price, v.id);
    if (p !== null && p < v.production_price) {
      out.push({ variant_id: v.id, label: v.label, regular: v.price, campaign_price: p, production_price: v.production_price });
    }
  }
  return out;
}
