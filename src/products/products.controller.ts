import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Public } from '../auth/public.decorator';
import { isAdminRequest } from '../auth/admin-key.guard';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import {
  CreateProductDto,
  CreateProductFaqDto,
  CreateProductImageDto,
  CreateProductReviewDto,
  CreateProductSeoDto,
  CreateProductTranslationDto,
  CreateProductVariantDto,
} from './dto/create-product.dto';
import { CreateProductMediaDto } from './dto/create-media.dto';
import { UpdateProductBasicInfoDto } from './dto/update-product-basic-info.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { UpdateVariantDto } from './dto/update-variant.dto';
import { UpdateFaqDto } from './dto/update-faq.dto';
import { UpdateMediaDto } from './dto/update-media.dto';
import { ProductsService } from './products.service';
import { PricingService } from '../pricing/pricing.service';
import { Channel } from '../pricing/pricing';

/** Which campaigns' prices to show: the website's, or the shop (POS)'s. */
const channelOf = (raw?: string): Channel => (raw === 'shop' ? 'shop' : 'online');

@Controller('products')
export class ProductsController {
  constructor(
    private readonly productsService: ProductsService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly pricing: PricingService,
  ) {}

  /**
   * `?visibility=public` restricts the list to ACTIVE + published products.
   * Non-admin callers always get the public list, without internal cost fields.
   */
  @Public()
  @Get()
  async findAll(@Req() req: unknown, @Query('visibility') visibility?: string, @Query('channel') channel?: string) {
    // Each variant carries regular_price, offer_price and offer_campaign —
    // the live campaign price for this channel. Admin may ask for the shop's.
    if (isAdminRequest(req)) {
      return this.pricing.decorate(await this.productsService.findAll(visibility), channelOf(channel));
    }
    const products = await this.productsService.findAll('public');
    return (await this.pricing.decorate(products, 'online')).map(stripInternalFields);
  }

  @Public()
  @Get('by-slug/:slug')
  async findPublicBySlug(@Req() req: unknown, @Param('slug') slug: string) {
    const product = await this.pricing.decorateOne(await this.productsService.findPublicBySlug(slug), 'online');
    return isAdminRequest(req) ? product : stripInternalFields(product);
  }

  /**
   * { oldSlug: currentSlug } — the storefront 301-redirects old product URLs
   * with this. Declared before ':productId' so that route doesn't swallow it.
   */
  @Public()
  @Get('slug-redirects')
  slugRedirects() {
    return this.productsService.slugRedirects();
  }

  @Get(':productId')
  async findOne(@Param('productId') productId: string, @Query('channel') channel?: string) {
    return this.pricing.decorateOne(await this.productsService.findOne(productId), channelOf(channel));
  }

  /** Every Regular / Production Price change on this product and its variants. */
  @Get(':productId/price-history')
  priceHistory(@Param('productId') productId: string) {
    return this.productsService.priceHistory(productId);
  }

  @Post()
  create(@Body() dto: CreateProductDto) {
    return this.productsService.create(dto);
  }

  @Patch(':productId')
  update(@Param('productId') productId: string, @Body() dto: UpdateProductDto) {
    return this.productsService.update(productId, dto);
  }

  @Delete(':productId')
  remove(@Param('productId') productId: string) {
    return this.productsService.remove(productId);
  }

  @Patch(':productId/basic-info')
  updateBasicInfo(@Param('productId') productId: string, @Body() dto: UpdateProductBasicInfoDto) {
    return this.productsService.updateBasicInfo(productId, dto);
  }

  // Variants
  @Post(':productId/variants')
  createVariant(@Param('productId') productId: string, @Body() dto: CreateProductVariantDto) {
    return this.productsService.createVariant(productId, dto);
  }

  @Get(':productId/variants')
  async findVariants(@Param('productId') productId: string, @Query('channel') channel?: string) {
    const product = await this.productsService.findOne(productId);
    const variants = await this.productsService.findVariants(productId);
    const [decorated] = await this.pricing.decorate([{ ...product, variants }], channelOf(channel));
    return decorated.variants;
  }

  @Patch(':productId/variants/:variantId')
  updateVariant(
    @Param('productId') productId: string,
    @Param('variantId') variantId: string,
    @Body() dto: UpdateVariantDto,
  ) {
    return this.productsService.updateVariant(productId, variantId, dto);
  }

  @Delete(':productId/variants/:variantId')
  removeVariant(
    @Param('productId') productId: string,
    @Param('variantId') variantId: string,
  ) {
    return this.productsService.removeVariant(productId, variantId);
  }

  // Images
  @Post(':productId/images')
  createImage(@Param('productId') productId: string, @Body() dto: CreateProductImageDto) {
    return this.productsService.createImage(productId, dto);
  }

  // Media
  @Post(':productId/media')
  createMedia(@Param('productId') productId: string, @Body() dto: CreateProductMediaDto) {
    return this.productsService.createMedia(productId, dto);
  }

  @Get(':productId/media')
  findMedia(@Param('productId') productId: string) {
    return this.productsService.findMedia(productId);
  }

  @Patch(':productId/media/:mediaId')
  updateMedia(
    @Param('productId') productId: string,
    @Param('mediaId') mediaId: string,
    @Body() dto: UpdateMediaDto,
  ) {
    return this.productsService.updateMedia(productId, mediaId, dto);
  }

  @Delete(':productId/media/:mediaId')
  removeMedia(
    @Param('productId') productId: string,
    @Param('mediaId') mediaId: string,
  ) {
    return this.productsService.removeMedia(productId, mediaId);
  }

  @Post(':productId/media/upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 25 * 1024 * 1024 } }))
  async uploadMedia(
    @Param('productId') productId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('alt_text') altText?: string,
    @Body('title') title?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded.');
    const { url } = await this.cloudinaryService.uploadFile(file.buffer, file.mimetype);
    const media_type = file.mimetype.startsWith('video/') ? 'VIDEO' : 'IMAGE';
    return this.productsService.createMedia(productId, {
      media_url: url,
      media_type,
      alt_text: altText,
      title,
    } as any);
  }

  // SEO
  @Post(':productId/seo')
  createSeo(@Param('productId') productId: string, @Body() dto: CreateProductSeoDto) {
    return this.productsService.createSeo(productId, dto);
  }

  // Translations
  @Get(':productId/translations')
  getTranslations(@Param('productId') productId: string) {
    return this.productsService.getTranslations(productId);
  }

  @Post(':productId/translations')
  createTranslation(
    @Param('productId') productId: string,
    @Body() dto: CreateProductTranslationDto,
  ) {
    return this.productsService.createTranslation(productId, dto);
  }

  @Patch(':productId/translations/:lang')
  upsertTranslation(
    @Param('productId') productId: string,
    @Param('lang') lang: string,
    @Body() dto: CreateProductTranslationDto,
  ) {
    return this.productsService.upsertTranslation(productId, lang, dto);
  }

  // FAQs
  @Post(':productId/faqs')
  createFaq(@Param('productId') productId: string, @Body() dto: CreateProductFaqDto) {
    return this.productsService.createFaq(productId, dto);
  }

  @Get(':productId/faqs')
  findFaqs(@Param('productId') productId: string) {
    return this.productsService.findFaqs(productId);
  }

  @Patch(':productId/faqs/:faqId')
  updateFaq(
    @Param('productId') productId: string,
    @Param('faqId') faqId: string,
    @Body() dto: UpdateFaqDto,
  ) {
    return this.productsService.updateFaq(productId, faqId, dto);
  }

  @Delete(':productId/faqs/:faqId')
  removeFaq(
    @Param('productId') productId: string,
    @Param('faqId') faqId: string,
  ) {
    return this.productsService.removeFaq(productId, faqId);
  }

  // Reviews
  @Post(':productId/reviews')
  createReview(@Param('productId') productId: string, @Body() dto: CreateProductReviewDto) {
    return this.productsService.createReview(productId, dto);
  }
}

/**
 * Removes data the public storefront must never see: production cost on each
 * variant, and reviews that haven't been approved (status "active").
 */
function stripInternalFields<T>(product: T): T {
  const p = product as Record<string, unknown>;
  const out: Record<string, unknown> = { ...p };
  // Production cost is for the shop only, never the public.
  delete out.production_price;
  if (Array.isArray(p.variants)) {
    out.variants = p.variants.map((v) => {
      const { production_price: _omit, cost_override: _c, ...rest } = v as Record<string, unknown>;
      return rest;
    });
  }
  if (Array.isArray(p.reviews)) {
    out.reviews = p.reviews.filter((r) => (r as { status?: string }).status === 'active');
  }
  return out as T;
}
