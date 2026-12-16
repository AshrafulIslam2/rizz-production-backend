import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CampaignLike, Channel, Offer, bestOffer, modeOf } from './pricing';

const MIGRATION_KEY = 'pricing_v1';
const CACHE_MS = 30_000;

export type HistoryRow = {
  product_id?: string | null;
  variant_id?: string | null;
  campaign_id?: string | null;
  field: string;
  from_value?: unknown;
  to_value?: unknown;
  note?: string | null;
  changed_by?: string;
};

const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const db = (c: unknown) => c as any;

@Injectable()
export class PricingService implements OnModuleInit {
  private readonly logger = new Logger(PricingService.name);
  private cache: { at: number; rows: CampaignLike[] } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    try {
      await this.migrate();
    } catch (e) {
      this.logger.error(`Pricing migration failed — nothing was marked done, it will retry on next start: ${(e as Error).message}`);
    }
  }

  // ── Campaigns ─────────────────────────────────────────────────────────────

  /** Automatic campaigns that could set a price. Cached briefly; writes call invalidate(). */
  async autoCampaigns(): Promise<CampaignLike[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.rows;
    const rows = await this.prisma.campaign.findMany({ where: { is_active: true, requires_code: false } });
    this.cache = { at: Date.now(), rows: rows as unknown as CampaignLike[] };
    return this.cache.rows;
  }

  invalidate() {
    this.cache = null;
  }

  /** The offer for one variant right now, or null. */
  async offerFor(
    t: { productId: string; categoryId?: string | null; variantId?: string | null },
    regular: number,
    channel: Channel,
  ): Promise<Offer | null> {
    return bestOffer(await this.autoCampaigns(), t, regular, channel, new Date());
  }

  /**
   * Add the live price to each variant of each product:
   *   regular_price, offer_price (null when no campaign), offer_campaign.
   * Nothing is written to the database.
   */
  async decorate<T extends Record<string, any>>(products: T[], channel: Channel): Promise<T[]> {
    const campaigns = await this.autoCampaigns();
    const now = new Date();
    return products.map((p) => {
      if (!p || !Array.isArray(p.variants)) return p;
      const variants = p.variants.map((v: any) => {
        const regular = Number(v.price) || 0;
        const offer = bestOffer(campaigns, { productId: p.id, categoryId: p.category_id, variantId: v.id }, regular, channel, now);
        return { ...v, regular_price: regular, offer_price: offer?.price ?? null, offer_campaign: offer?.campaign ?? null };
      });
      return { ...p, variants };
    });
  }

  async decorateOne<T extends Record<string, any>>(product: T, channel: Channel): Promise<T> {
    return (await this.decorate([product], channel))[0];
  }

  // ── History ───────────────────────────────────────────────────────────────

  async record(rows: HistoryRow[], tx: unknown = this.prisma) {
    const data = rows
      .filter((r) => str(r.from_value) !== str(r.to_value) || r.field === 'campaign')
      .map((r) => ({
        product_id: r.product_id ?? null,
        variant_id: r.variant_id ?? null,
        campaign_id: r.campaign_id ?? null,
        field: r.field,
        from_value: str(r.from_value),
        to_value: str(r.to_value),
        note: r.note ?? null,
        changed_by: r.changed_by ?? 'admin',
      }));
    if (data.length) await db(tx).priceHistory.createMany({ data });
  }

  async history(productId: string, take = 100) {
    return db(this.prisma).priceHistory.findMany({
      where: { product_id: productId },
      orderBy: { created_at: 'desc' },
      take,
    });
  }

  async campaignHistory(campaignId: string, take = 100) {
    return db(this.prisma).priceHistory.findMany({
      where: { campaign_id: campaignId },
      orderBy: { created_at: 'desc' },
      take,
    });
  }

  // ── One-time move to the new pricing ──────────────────────────────────────

  /**
   * Runs once (marker in Setting):
   *  1. Each product's Regular / Production Price becomes the price most of
   *     its variants already have. Variants with a different price keep it
   *     as their own (override) — no customer-facing price changes.
   *  2. A variant missing its production cost takes the product's.
   *  3. Every variant Sale Price moves into one campaign, "Old sale prices",
   *     with exactly the same price per variant, on website and POS — so
   *     customers see the same prices the day after deploy. Then the
   *     variant sale_price is cleared so it is not applied twice.
   */
  async migrate(): Promise<{ products: number; saleVariants: number } | null> {
    const done = await this.prisma.setting.findUnique({ where: { key: MIGRATION_KEY } });
    if (done) return null;

    const products = await db(this.prisma).product.findMany({
      select: { id: true, price: true, production_price: true, variants: true },
    });

    let touched = 0;
    const sale: Array<{ id: string; product_id: string; price: number }> = [];

    for (const p of products) {
      if (!p.variants?.length) continue;
      const price = modeOf(p.variants.map((v: any) => v.price));
      const cost = modeOf(p.variants.map((v: any) => v.production_price)) ?? p.production_price ?? null;

      await this.prisma.$transaction(async (tx) => {
        await db(tx).product.update({ where: { id: p.id }, data: { price, production_price: cost } });
        const rows: HistoryRow[] = [
          { product_id: p.id, field: 'price', from_value: p.price, to_value: price, note: 'Regular price set from its variants (new pricing)', changed_by: 'system' },
          { product_id: p.id, field: 'production_price', from_value: p.production_price, to_value: cost, note: 'Production price set from its variants (new pricing)', changed_by: 'system' },
        ];
        for (const v of p.variants) {
          const data: any = {
            price_override: v.price !== price,
            cost_override: v.production_price !== null && v.production_price !== undefined && v.production_price !== cost,
          };
          if ((v.production_price === null || v.production_price === undefined) && cost !== null) {
            data.production_price = cost;
            rows.push({ product_id: p.id, variant_id: v.id, field: 'production_price', from_value: null, to_value: cost, note: 'Missing cost filled from product', changed_by: 'system' });
          }
          await db(tx).productVariant.update({ where: { id: v.id }, data });
        }
        await this.record(rows, tx);
      });
      touched++;

      for (const v of p.variants) {
        const s = Number(v.sale_price);
        if (v.sale_price !== null && v.sale_price !== undefined && Number.isFinite(s) && s > 0 && s < Number(v.price)) {
          sale.push({ id: v.id, product_id: p.id, price: s });
        }
      }
    }

    await this.prisma.$transaction(async (tx) => {
      if (sale.length) {
        const fixed: Record<string, number> = {};
        for (const s of sale) fixed[s.id] = s.price;
        const campaign = await db(tx).campaign.create({
          data: {
            name: 'Old sale prices (moved from variants)',
            type: 'promotion',
            scope: 'variants',
            variant_ids: sale.map((s) => s.id),
            product_ids: Array.from(new Set(sale.map((s) => s.product_id))),
            fixed_prices: fixed,
            discount_type: 'PRICE',
            channels: ['online', 'shop'],
            requires_code: false,
            is_active: true,
            allow_loss: true,
            headline: 'Sale',
          },
        });
        await this.record([{ campaign_id: campaign.id, field: 'campaign', to_value: 'created', note: `${sale.length} variant sale price(s) moved here unchanged`, changed_by: 'system' }], tx);
      }
      // Cleared only now that the same prices live in the campaign.
      await db(tx).productVariant.updateMany({ where: { sale_price: { not: null } }, data: { sale_price: null } });
      await tx.setting.create({
        data: { key: MIGRATION_KEY, value: { at: new Date().toISOString(), products: touched, sale_variants: sale.length } as any },
      });
    });

    this.invalidate();
    this.logger.log(`New pricing: ${touched} product(s) set up, ${sale.length} sale price(s) moved into a campaign.`);
    return { products: touched, saleVariants: sale.length };
  }
}
