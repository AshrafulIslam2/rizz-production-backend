import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Channel, buildSalesStats } from './sales-stats';
import { buildCustomers } from '../crm-customers/crm';
import { buildStockDashboard } from '../inventory/stock-dashboard';

const db = (c: unknown) => c as any;

/** Best photo for a product: primary photo, then any photo, then a legacy image. */
function productImage(p: any): string | null {
  const media = (p.media ?? []).filter((m: any) => m?.media_url && String(m.media_type ?? 'IMAGE').toUpperCase() !== 'VIDEO');
  const m = media.find((x: any) => x.is_primary) ?? media[0];
  if (m) return m.media_url;
  const img = (p.images ?? []).find((x: any) => x.is_primary) ?? (p.images ?? [])[0];
  return img?.image_url ?? null;
}

/**
 * Statistics page: sales and profit for the website, the shop, or both,
 * plus the customer and stock headlines from the CRM and Inventory rules so
 * every screen shows the same numbers.
 */
@Injectable()
export class StatsService {
  constructor(private readonly prisma: PrismaService) {}

  async getStats(from?: string, to?: string, channel?: string) {
    const [orders, pos, returns, products, manual] = await Promise.all([
      this.prisma.order.findMany({
        select: {
          id: true, order_number: true, status: true, items: true, subtotal: true, discount_amount: true,
          shipping_fee: true, total: true, refund_amount: true, created_at: true, updated_at: true,
          delivered_at: true, customer_name: true, customer_phone: true, customer_email: true,
          address: true, area: true, district: true, division: true,
        } as any,
      }),
      this.prisma.posTransaction.findMany({
        select: { id: true, tx_number: true, status: true, items: true, total: true, created_at: true, customer_name: true, customer_phone: true },
      }),
      this.prisma.returnExchange.findMany({
        select: { id: true, ref_number: true, refund_amount: true, status: true, type: true, created_at: true, customer_phone: true },
      }),
      this.prisma.product.findMany({
        select: {
          id: true, name: true, slug: true, sku: true,
          media: { select: { media_url: true, media_type: true, is_primary: true }, orderBy: [{ is_primary: 'desc' }, { sort_order: 'asc' }] },
          images: { select: { image_url: true, is_primary: true }, orderBy: { sort_order: 'asc' } },
          variants: {
            select: {
              id: true, sku: true, variant_name: true, attributes: true, stock_qty: true, reserved_qty: true,
              price: true, sale_price: true, production_price: true,
            },
          },
        } as any,
      }),
      db(this.prisma).crmCustomer.findMany(),
    ]);

    const productInfo = (products as any[]).map((p) => ({ id: p.id, name: p.name, slug: p.slug, sku: p.sku ?? null, image: productImage(p) }));
    const variants = (products as any[]).flatMap((p) =>
      (p.variants ?? []).map((v: any) => ({
        id: v.id, product_id: p.id, production_price: v.production_price ?? null,
        size: String(v.attributes?.size ?? ''), color: String(v.attributes?.color ?? ''),
      })),
    );

    const sales = buildSalesStats({
      orders: orders as any, pos: pos as any, returns: returns as any,
      products: productInfo, variants, from, to, channel: channel as Channel,
    });

    // Customers are all-time — the CRM's own rules, so both pages agree.
    const people = buildCustomers(orders as any, pos as any, returns as any, manual);
    const top = (sort: (a: any, b: any) => number, filter: (c: any) => boolean = () => true) =>
      people.filter(filter).sort(sort).slice(0, 10)
        .map((c) => ({ name: c.name, phone: c.phone, channel: c.channel, purchases: c.purchases, total_spend: c.total_spend, cancelled: c.online.cancelled, fake: c.online.fake, last_purchase: c.last_purchase }));

    // Stock is "right now", whatever the dates — the Inventory page's rules.
    const stock = buildStockDashboard(products as any, 5).summary;

    return {
      ...sales,
      customers: {
        top_spend: top((a, b) => b.total_spend - a.total_spend, (c) => c.total_spend > 0),
        top_purchases: top((a, b) => b.purchases - a.purchases || b.total_spend - a.total_spend, (c) => c.purchases > 0),
        most_cancelled: top((a, b) => (b.online.cancelled + b.online.fake) - (a.online.cancelled + a.online.fake), (c) => c.online.cancelled + c.online.fake > 0),
      },
      stock: {
        units: stock.totalQty,
        available: stock.totalAvailable,
        selling_value: stock.totalValue,
        production_value: stock.totalCost,
        missing_cost_units: stock.missingCostQty,
        out_of_stock_variants: stock.outOfStock,
        low_stock_variants: stock.lowStockVariants,
        products: stock.totalProducts,
      },
      generated_at: new Date().toISOString(),
    };
  }
}
