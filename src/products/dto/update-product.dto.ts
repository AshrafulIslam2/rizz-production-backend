import { Transform } from 'class-transformer';
import {
  IsArray,
  ArrayMaxSize,
  MaxLength,
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
} from 'class-validator';
import { ProductStatus } from '@prisma/client';

const normalizeProductStatus = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.toUpperCase().replace(/[-\s]/g, '_') : value;

export class UpdateProductDto {
  @IsOptional()
  @IsNumber()
  price?: number;

  /** Production cost per pair; variants that follow the product take it. */
  @IsOptional()
  @IsNumber()
  production_price?: number;

  /** Ignored — discounts come from campaigns. */
  @IsOptional()
  @IsNumber()
  compare_at_price?: number;

  @IsOptional()
  @IsNumber()
  sale_price?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @IsOptional()
  @Transform(normalizeProductStatus)
  @IsEnum(ProductStatus, { message: 'status must be draft, active, or archived' })
  status?: ProductStatus;

  @IsOptional()
  @IsBoolean()
  is_published?: boolean;

  @IsOptional()
  @IsBoolean()
  is_featured?: boolean;

  @IsOptional()
  @IsString()
  category_id?: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  slug?: string;

  @IsOptional()
  @IsString()
  short_description?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  material?: string;

  @IsOptional()
  @IsString()
  meta_title?: string;

  @IsOptional()
  @IsString()
  meta_description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  focus_keyword?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  seo_heading?: string;

  @IsOptional()
  @IsString()
  @MaxLength(12000)
  seo_content?: string;

  @IsOptional()
  @IsString()
  @MaxLength(12000)
  seo_content_bn?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  secondary_keywords?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  long_tail_keywords?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  geo_keywords?: string[];
}
