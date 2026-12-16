import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DeliverySettingsService } from '../delivery-settings/delivery-settings.service';
import { PricingService } from '../pricing/pricing.service';
import {
  CAMPAIGN_SCOPES,
  CHANNELS,
  CampaignLike,
  Channel,
  bestOffer,
  campaignUnitPrice,
  channelsOf,
  covers,
  isLive,
  isPriceType,
  lossRows,
  round2,
} from '../pricing/pricing';
import { CreateCampaignDto } from './dto/create-campaign.dto';
import { CalculateCartDto } from './dto/calculate-cart.dto';
import { assertCampaignWindow, parseCampaignDate } from './campaign-dates';

const DATE_FIX_MARKER = 'campaign_dates_dhaka_fix_v1';
const HOUR = 60 * 60 * 1000;

@Injectable()
export class CampaignsService implements OnModuleInit {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly deliverySettings: DeliverySettingsService,
    private readonly pricing: PricingService,
  ) {}

  /**
   * One-time repair of campaigns saved before dates were read as Dhaka time.
   *
   * The old form sent a bare date, stored as midnight UTC (6 AM Dhaka) — so a
   * campaign "ending on the 13th" actually ended at 6 AM on the 13th. Those
   * exact-midnight-UTC values are moved to what the admin meant: start of day
   * and end of day in Dhaka. Runs once, guarded by a marker in Setting.
   */
  async onModuleInit() {
    try {
      const done = await this.prisma.setting.findUnique({ where: { key: DATE_FIX_MARKER } });
      if (done) return;
      const isUtcMidnight = (d: Date | null) =>
        !!d && d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;

      const rows = await this.prisma.campaign.findMany({ select: { id: true, start_date: true, end_date: true } });
      let fixed = 0;
      for (const c of rows) {
        const data: { start_date?: Date; end_date?: Date } = {};
        // 2026-11-13T00:00Z (meant: 13 Nov) -> 2026-11-13T00:00+06:00
        if (isUtcMidnight(c.start_date)) data.start_date = new Date(c.start_date!.getTime() - 6 * HOUR);
        // 2026-11-13T00:00Z (meant: 13 Nov) -> 2026-11-13T23:59:59.999+06:00
        if (isUtcMidnight(c.end_date)) data.end_date = new Date(c.end_date!.getTime() + 18 * HOUR - 1);
        if (data.start_date || data.end_date) {
          await this.prisma.campaign.update({ where: { id: c.id }, data });
          fixed++;
        }
      }
      await this.prisma.setting.create({
        data: { key: DATE_FIX_MARKER, value: { fixed, at: new Date().toISOString() } as any },
      });
      if (fixed) this.logger.log(`Moved ${fixed} campaign date(s) to Dhaka start/end of day.`);
    } catch (e) {
      this.logger.error(`Campaign date repair skipped: ${(e as Error).message}`);
    }
  }

  findAll() {
    return this.prisma.campaign.findMany({ orderBy: { created_at: 'desc' } });
  }

  async findActive() {
    const now = new Date();
    const campaigns = await this.prisma.campaign.findMany({
      where: {
        is_active: true,
        requires_code: false,
        AND: [
          { OR: [{ start_date: null }, { start_date: { lte: now } }] },
          { OR: [{ end_date: null }, { end_date: { gte: now } }] },
        ],
      },
      orderBy: { created_at: 'desc' },
    });
    return campaigns;
  }

  // ── Writing campaigns ─────────────────────────────────────────────────────

  private static readonly FIELDS = [
    'name', 'type', 'code', 'requires_code', 'discount_type', 'discount_value', 'buy_qty', 'get_qty',
    'free_shipping', 'free_gift_product_id', 'usage_limit', 'product_ids', 'is_active', 'image_url', 'headline', 'body',
    'scope', 'category_ids', 'variant_ids', 'fixed_prices', 'channels', 'allow_loss',
  ] as const;

  /**
   * Clean and check a campaign before it is saved. Returns the data to write.
   * Throws with a list of variants when the campaign would sell below
   * production cost and the admin has not ticked "allow loss".
   */
  private async prepare(input: Record<string, any>, existing: Record<string, any> | null) {
    const data: Record<string, any> = {};
    for (const k of CampaignsService.FIELDS) if (input[k] !== undefined) data[k] = input[k];
    if (input.code !== undefined) data.code = input.code ? String(input.code).trim() : null;
    if (input.free_gift_product_id !== undefined) data.free_gift_product_id = input.free_gift_product_id || null;

    if (input.discount_type !== undefined) {
      const t = input.discount_type ? String(input.discount_type).toUpperCase() : null;
      if (t && !['PERCENT', 'FIXED', 'PRICE', 'BOGO'].includes(t)) throw new BadRequestException(`Unknown discount type "${input.discount_type}".`);
      data.discount_type = t;
    }

    const merged: Record<string, any> = { ...(existing ?? {}), ...data };

    // Who it covers.
    let scope = String(merged.scope ?? 'products').toLowerCase();
    if (!(CAMPAIGN_SCOPES as string[]).includes(scope)) throw new BadRequestException(`Scope must be one of: ${CAMPAIGN_SCOPES.join(', ')}.`);
    // An empty product list always meant "every product" — say so explicitly.
    if (scope === 'products' && !(merged.product_ids ?? []).length) scope = 'all';
    if (scope === 'categories' && !(merged.category_ids ?? []).length) throw new BadRequestException('Pick at least one category.');
    if (scope === 'variants' && !(merged.variant_ids ?? []).length) throw new BadRequestException('Pick at least one variant.');
    data.scope = scope;
    merged.scope = scope;

    // Where it applies. Promo codes are typed on the website only.
    const channels = Array.from(new Set((merged.channels ?? ['online']).map((c: string) => String(c).toLowerCase())));
    if (!channels.length || channels.some((c) => !(CHANNELS as string[]).includes(c as string))) {
      throw new BadRequestException('Channel must be online, shop, or both.');
    }
    data.channels = merged.requires_code ? ['online'] : channels;
    merged.channels = data.channels;

    // How much.
    const t = merged.discount_type;
    const v = merged.discount_value === null || merged.discount_value === undefined ? null : Number(merged.discount_value);
    if (t === 'PERCENT' && !(v !== null && v > 0 && v <= 100)) throw new BadRequestException('Percentage must be between 1 and 100.');
    if (t === 'FIXED' && !(v !== null && v > 0)) throw new BadRequestException('Discount amount must be more than zero.');
    if (t === 'PRICE') {
      const hasMap = merged.fixed_prices && typeof merged.fixed_prices === 'object' && Object.keys(merged.fixed_prices).length > 0;
      if (!hasMap && !(v !== null && v > 0)) throw new BadRequestException('Promotional price must be more than zero.');
    }
    if (t === 'BOGO' && !(Number(merged.buy_qty) > 0 && Number(merged.get_qty) > 0)) throw new BadRequestException('Buy and get quantities are required.');

    // Never below production cost, unless the admin says so.
    if (isPriceType(merged as CampaignLike) && !merged.allow_loss) {
      const losses = await this.lossesFor(merged as CampaignLike);
      if (losses.length) {
        throw new BadRequestException({
          message: `This campaign sells ${losses.length} variant(s) below production cost. Change the discount, or tick "Allow selling at a loss".`,
          losses: losses.slice(0, 50),
          loss_count: losses.length,
        });
      }
    }
    return data;
  }

  /** Variants this campaign would sell below production cost. */
  async lossesFor(c: CampaignLike) {
    const products = await this.prisma.product.findMany({
      select: { id: true, name: true, category_id: true, variants: { select: { id: true, price: true, production_price: true, attributes: true } } },
    });
    const rows = products.flatMap((p) =>
      p.variants.map((v) => {
        const a = (v.attributes ?? {}) as Record<string, unknown>;
        return {
          id: v.id, productId: p.id, categoryId: p.category_id,
          label: [p.name, a.color, a.size].filter(Boolean).join(' / '),
          price: Number(v.price) || 0,
          production_price: v.production_price ?? null,
        };
      }),
    );
    return lossRows(c, rows);
  }

  /** What a campaign would do, before saving: how many variants, any losses. */
  async preview(input: Record<string, any>) {
    const c = { ...input, id: 'preview', name: input.name ?? 'Preview', is_active: true } as CampaignLike;
    if (String(c.scope ?? '') === 'products' && !(c.product_ids ?? []).length) c.scope = 'all';
    const products = await this.prisma.product.findMany({
      select: { id: true, category_id: true, variants: { select: { id: true } } },
    });
    let variants = 0;
    let productsHit = 0;
    for (const p of products) {
      const n = p.variants.filter((v) => covers(c, { productId: p.id, categoryId: p.category_id, variantId: v.id })).length;
      variants += n;
      if (n) productsHit++;
    }
    const losses = isPriceType(c) ? await this.lossesFor(c) : [];
    return { products: productsHit, variants, losses: losses.slice(0, 50), loss_count: losses.length };
  }

  private summary(c: Record<string, any>) {
    const what = c.discount_type === 'PERCENT' ? `${c.discount_value}% off`
      : c.discount_type === 'FIXED' ? `৳${c.discount_value} off`
      : c.discount_type === 'PRICE' ? (c.fixed_prices && Object.keys(c.fixed_prices).length ? 'promo price per variant' : `promo price ৳${c.discount_value}`)
      : c.discount_type === 'BOGO' ? `buy ${c.buy_qty} get ${c.get_qty}`
      : 'no price change';
    return `${what} · ${c.scope} · ${(c.channels ?? []).join('+')}${c.is_active ? '' : ' · inactive'}${c.allow_loss ? ' · loss allowed' : ''}`;
  }

  async create(dto: CreateCampaignDto) {
    const start = parseCampaignDate(dto.start_date, 'start') ?? null;
    const end = parseCampaignDate(dto.end_date, 'end') ?? null;
    assertCampaignWindow(start, end);
    const data = await this.prepare({ type: 'promotion', requires_code: false, free_shipping: false, is_active: true, product_ids: [], ...dto }, null);
    const created = await this.prisma.campaign.create({ data: { ...data, start_date: start, end_date: end } as any });
    await this.pricing.record([{ campaign_id: created.id, field: 'campaign', to_value: 'created', note: this.summary(created) }]);
    this.pricing.invalidate();
    return created;
  }

  async update(id: string, dto: Partial<CreateCampaignDto>) {
    const existing = await this.prisma.campaign.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Campaign ${id} not found`);

    const data = await this.prepare(dto as Record<string, any>, existing as Record<string, any>);

    // Dates can be changed or cleared (null / "" = no limit).
    const start = parseCampaignDate((dto as any).start_date, 'start');
    const end = parseCampaignDate((dto as any).end_date, 'end');
    if (start !== undefined) data.start_date = start;
    if (end !== undefined) data.end_date = end;
    assertCampaignWindow(
      start !== undefined ? start : existing.start_date,
      end !== undefined ? end : existing.end_date,
    );

    const updated = await this.prisma.campaign.update({ where: { id }, data: data as any });
    await this.pricing.record([{ campaign_id: id, field: 'campaign', from_value: this.summary(existing), to_value: this.summary(updated), note: 'Updated' }]);
    this.pricing.invalidate();
    return updated;
  }

  async remove(id: string) {
    const existing = await this.prisma.campaign.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Campaign ${id} not found`);
    const removed = await this.prisma.campaign.delete({ where: { id } });
    await this.pricing.record([{ campaign_id: id, field: 'campaign', from_value: this.summary(existing), to_value: 'deleted', note: existing.name }]);
    this.pricing.invalidate();
    return removed;
  }

  history(id: string) {
    return this.pricing.campaignHistory(id);
  }

  // ── The cart, priced on the server ────────────────────────────────────────

  /** BOGO stays a cart deal: free units, priced at what the customer pays per unit. */
  private bogoDiscount(c: CampaignLike & { buy_qty?: number | null; get_qty?: number | null }, unit: number, quantity: number): number {
    if (String(c.discount_type ?? '').toUpperCase() !== 'BOGO' || !c.buy_qty || !c.get_qty) return 0;
    const group = c.buy_qty + c.get_qty;
    return Math.min(unit * quantity, Math.floor(quantity / group) * c.get_qty * unit);
  }

  /**
   * Price a cart from the database — the browser's prices are never trusted.
   *
   * Per line: the regular price, then the best automatic campaign price for
   * the channel. A promo code can give a better price on a line but never
   * stacks on top of a campaign. BOGO is applied to what the customer pays.
   */
  async priceCart(
    items: Array<{ product_id?: string; slug?: string; variant_id?: string; size?: unknown; color?: unknown; quantity: number }>,
    code?: string | null,
    channel: Channel = 'online',
  ) {
    const now = new Date();
    const ids = items.map((i) => i.product_id).filter(Boolean) as string[];
    const slugs = items.map((i) => i.slug).filter(Boolean) as string[];
    const products = await this.prisma.product.findMany({
      where: { OR: [{ id: { in: ids } }, { slug: { in: slugs } }] },
      include: { variants: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const bySlug = new Map(products.map((p) => [p.slug.toLowerCase(), p]));

    const allCampaigns = (await this.prisma.campaign.findMany({ where: { is_active: true } })) as unknown as Array<CampaignLike & Record<string, any>>;
    const auto = allCampaigns.filter((c) => !c.requires_code && isLive(c, now) && channelsOf(c).includes(channel));

    let codeCampaign: (CampaignLike & Record<string, any>) | null = null;
    let codeMessage: string | null = null;
    if (code && code.trim()) {
      const found = await this.prisma.campaign.findFirst({
        where: { code: { equals: code.trim(), mode: 'insensitive' }, requires_code: true },
      });
      if (!found) codeMessage = 'Invalid promo code.';
      else if (!isLive(found as unknown as CampaignLike, now)) codeMessage = 'This promo code has expired.';
      else if (found.usage_limit != null && found.used_count >= found.usage_limit) codeMessage = 'This promo code has reached its usage limit.';
      else codeCampaign = found as any;
    }

    const applied = new Map<string, { id: string; name: string; code: string | null }>();
    const giftIds = new Set<string>();
    let freeShipping = false;
    let discountAmount = 0;
    let codeUsed = false;

    const lines = items.map((item) => {
      const product = (item.product_id && byId.get(item.product_id)) || (item.slug && bySlug.get(String(item.slug).toLowerCase())) || null;
      if (!product || product.status !== 'ACTIVE' || !product.is_published) {
        throw new BadRequestException('A product in your cart is no longer available. Please remove it and try again.');
      }
      const size = String(item.size ?? '');
      const color = String(item.color ?? '');
      const variant =
        (item.variant_id && product.variants.find((v) => v.id === item.variant_id)) ||
        product.variants.find((v) => String((v.attributes as any)?.size ?? '') === size && String((v.attributes as any)?.color ?? '') === color) ||
        (product.variants.length === 1 ? product.variants[0] : null);
      if (product.variants.length > 0 && !variant) {
        throw new BadRequestException(`${product.name} (${[color, size].filter(Boolean).join(' / ')}) is no longer available. Please update your cart.`);
      }
      const regular = Number(variant ? variant.price : product.price) || 0;
      if (!(regular > 0)) throw new BadRequestException(`${product.name} has no price yet. Please contact us.`);
      const quantity = Math.max(1, Math.floor(Number(item.quantity) || 1));
      const target = { productId: product.id, categoryId: product.category_id, variantId: variant?.id ?? null };

      const offer = bestOffer(auto, target, regular, channel, now);
      const unit = offer?.price ?? regular;
      if (offer) applied.set(offer.campaign.id, { id: offer.campaign.id, name: offer.campaign.name, code: null });

      let lineDiscount = 0;
      if (codeCampaign && covers(codeCampaign, target)) {
        if (isPriceType(codeCampaign)) {
          const codeUnit = campaignUnitPrice(codeCampaign, regular, variant?.id);
          if (codeUnit !== null && codeUnit < unit) { lineDiscount += (unit - codeUnit) * quantity; codeUsed = true; }
        } else {
          codeUsed = true;
        }
        lineDiscount += this.bogoDiscount(codeCampaign, unit, quantity);
        if (codeCampaign.free_shipping) freeShipping = true;
        if (codeCampaign.free_gift_product_id) giftIds.add(codeCampaign.free_gift_product_id);
      }
      for (const c of auto) {
        if (!covers(c, target)) continue;
        const bogo = this.bogoDiscount(c, unit, quantity);
        if (bogo > 0) { lineDiscount += bogo; applied.set(c.id, { id: c.id, name: c.name, code: null }); }
        if (c.free_shipping) { freeShipping = true; applied.set(c.id, { id: c.id, name: c.name, code: null }); }
        if (c.free_gift_product_id) { giftIds.add(c.free_gift_product_id); applied.set(c.id, { id: c.id, name: c.name, code: null }); }
      }
      lineDiscount = Math.min(lineDiscount, unit * quantity);
      discountAmount += lineDiscount;

      return {
        product_id: product.id,
        slug: product.slug,
        variant_id: variant?.id ?? null,
        size: size || null,
        color: color || null,
        quantity,
        regular_price: regular,
        unit_price: unit,
        campaign_id: offer?.campaign.id ?? null,
        campaign_name: offer?.campaign.name ?? null,
        production_price: (variant ? variant.production_price : (product as any).production_price) ?? null,
        line_total: round2(unit * quantity),
      };
    });
    if (codeCampaign && codeUsed) applied.set(codeCampaign.id, { id: codeCampaign.id, name: codeCampaign.name, code: codeCampaign.code ?? null });

    const subtotal = round2(lines.reduce((t, l) => t + l.line_total, 0));
    const regularSubtotal = round2(lines.reduce((t, l) => t + l.regular_price * l.quantity, 0));
    discountAmount = round2(Math.min(discountAmount, subtotal));

    const delivery = await this.deliverySettings.get();
    if (delivery.free_delivery_global) freeShipping = true;
    if (!freeShipping && products.some((p) => (p as any).free_delivery && lines.some((l) => l.product_id === p.id))) freeShipping = true;
    const shippingFee = freeShipping ? 0 : delivery.flat_fee;

    let freeGifts: { product_id: string; name: string; image: string | null; price: number }[] = [];
    if (giftIds.size > 0) {
      const gifts = await this.prisma.product.findMany({
        where: { id: { in: Array.from(giftIds) } },
        include: { media: { orderBy: { is_primary: 'desc' }, take: 1 } },
      });
      freeGifts = gifts.map((g) => ({ product_id: g.id, name: g.name, image: g.media[0]?.media_url ?? null, price: g.price ?? 0 }));
    }

    return {
      lines,
      regular_subtotal: regularSubtotal,
      offer_savings: round2(regularSubtotal - subtotal),
      subtotal,
      discount_amount: discountAmount,
      shipping_fee: shippingFee,
      free_shipping: freeShipping,
      free_gifts: freeGifts,
      total: round2(Math.max(0, subtotal - discountAmount + shippingFee)),
      applied_campaigns: Array.from(applied.values()),
      code_valid: code ? !!codeCampaign : null,
      code_message: codeMessage ?? (codeCampaign && !codeUsed ? 'This code does not apply to the items in your cart.' : null),
    };
  }

  /** Storefront checkout summary. */
  async calculateCart(dto: CalculateCartDto) {
    return this.priceCart(dto.items, dto.code, 'online');
  }

  async registerUsage(campaignIds: string[]) {
    if (!campaignIds.length) return;
    await this.prisma.campaign.updateMany({
      where: { id: { in: campaignIds } },
      data: { used_count: { increment: 1 } },
    });
  }
}
