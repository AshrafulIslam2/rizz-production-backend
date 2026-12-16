import { IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString } from 'class-validator';

export class CreateCampaignDto {
  @IsString()
  name!: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  code?: string;

  @IsOptional()
  @IsBoolean()
  requires_code?: boolean;

  /** PERCENT | FIXED | PRICE (fixed promotional price) | BOGO | null (free-shipping/gift only) */
  @IsOptional()
  @IsString()
  discount_type?: string;

  @IsOptional()
  @IsNumber()
  discount_value?: number;

  @IsOptional()
  @IsInt()
  buy_qty?: number;

  @IsOptional()
  @IsInt()
  get_qty?: number;

  @IsOptional()
  @IsBoolean()
  free_shipping?: boolean;

  @IsOptional()
  @IsString()
  free_gift_product_id?: string;

  @IsOptional()
  @IsInt()
  usage_limit?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  product_ids?: string[];

  @IsOptional()
  @IsDateString()
  start_date?: string;

  @IsOptional()
  @IsDateString()
  end_date?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsString()
  image_url?: string;

  @IsOptional()
  @IsString()
  headline?: string;

  @IsOptional()
  @IsString()
  body?: string;

  /** all | categories | products | variants */
  @IsOptional()
  @IsIn(['all', 'categories', 'products', 'variants'])
  scope?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  category_ids?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  variant_ids?: string[];

  /** Promotional price per variant: { variantId: price } */
  @IsOptional()
  @IsObject()
  fixed_prices?: Record<string, number>;

  /** online (website) and/or shop (POS) */
  @IsOptional()
  @IsArray()
  @IsIn(['online', 'shop'], { each: true })
  channels?: string[];

  /** Save even though some variants sell below production cost. */
  @IsOptional()
  @IsBoolean()
  allow_loss?: boolean;
}
