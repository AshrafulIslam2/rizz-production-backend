import {
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, MaxLength } from 'class-validator';
import { Public } from '../auth/public.decorator';
import { OrderPaymentsService } from './order-payments.service';
import { PaymentSettingsService } from './payment-settings.service';
import { RateLimiter, clientIp, isLoopback } from './rate-limiter';

// ── Request bodies (the global ValidationPipe rejects anything else) ────────

class TrackByCodeDto {
  @IsString() @MaxLength(40) code!: string;
}

class TrackByPhoneDto {
  @IsString() @MaxLength(20) phone!: string;
}

class SubmitPaymentDto {
  @IsOptional() @IsString() @MaxLength(40) code?: string;
  @IsOptional() @IsString() @MaxLength(20) order_number?: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsString() @MaxLength(20) sender_number!: string;
  @IsString() @MaxLength(30) trx_id!: string;
  @IsOptional() @IsNumber() amount?: number;
}

class UpdatePaymentSettingsDto {
  @IsOptional() @IsIn(['cod', 'partial']) mode?: string;
  @IsOptional() @IsNumber() advance_percent?: number;
  @IsOptional() @IsString() @MaxLength(20) bkash_number?: string;
  @IsOptional() @IsString() @MaxLength(20) bkash_account_type?: string;
  @IsOptional() @IsNumber() deadline_hours?: number;
  @IsOptional() @IsNumber() reject_grace_hours?: number;
}

class ApprovePaymentDto {
  @IsOptional() @IsNumber() amount?: number;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsOptional() @IsString() @MaxLength(80) changed_by?: string;
}

class RejectPaymentDto {
  @IsString() @MaxLength(300) reason!: string;
  @IsOptional() @IsString() @MaxLength(80) changed_by?: string;
}

class RunExpiryDto {
  @IsOptional() @IsBoolean() confirm?: boolean;
}

// ── Limits ──────────────────────────────────────────────────────────────────

const limiter = new RateLimiter();
const TEN_MIN = 10 * 60_000;

/**
 * Throttle the public routes. Per caller address where nginx tells us one,
 * and always per thing being looked up, so a phone number cannot be hammered
 * even from many addresses.
 */
function throttle(req: unknown, bucket: string, perIp: number, target?: string, perTarget = 20) {
  const ip = clientIp(req as any);
  const checks: Array<[string, number]> = [[`${bucket}:all`, 3000]];
  if (!isLoopback(ip)) checks.push([`${bucket}:ip:${ip}`, perIp]);
  if (target) checks.push([`${bucket}:t:${target}`, perTarget]);
  for (const [key, limit] of checks) {
    if (!limiter.hit(key, limit, TEN_MIN)) {
      const wait = Math.max(1, Math.ceil(limiter.retryAfter(key) / 60));
      throw new HttpException(
        `Too many tries. Please wait about ${wait} minute${wait === 1 ? '' : 's'} and try again.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);

// ── Customer-facing ─────────────────────────────────────────────────────────

/**
 * Track Your Order and the bKash advance, for the storefront.
 * Every route is POST so phone numbers never land in URLs or access logs.
 */
@Controller('order-tracking')
export class OrderTrackingController {
  constructor(
    private readonly payments: OrderPaymentsService,
    private readonly settings: PaymentSettingsService,
  ) {}

  /** Checkout asks which payment mode is on. */
  @Public()
  @Get('settings')
  publicSettings() {
    return this.settings.publicView();
  }

  @Public()
  @Post('code')
  byCode(@Body() dto: TrackByCodeDto, @Req() req: unknown) {
    throttle(req, 'track-code', 40);
    return this.payments.trackByCode(dto.code);
  }

  @Public()
  @Post('phone')
  byPhone(@Body() dto: TrackByPhoneDto, @Req() req: unknown) {
    throttle(req, 'track-phone', 15, digits(dto.phone), 10);
    return this.payments.trackByPhone(dto.phone);
  }

  @Public()
  @Post('pay')
  pay(@Body() dto: SubmitPaymentDto, @Req() req: unknown) {
    throttle(req, 'pay', 10, String(dto.code ?? dto.order_number ?? '').toUpperCase(), 8);
    const { sender_number, trx_id, amount, ...ref } = dto;
    return this.payments.submitPayment(ref, { sender_number, trx_id, amount });
  }
}

// ── Admin ───────────────────────────────────────────────────────────────────

@Controller('payment-settings')
export class PaymentSettingsController {
  constructor(private readonly settings: PaymentSettingsService) {}

  @Get()
  get() {
    return this.settings.get();
  }

  @Put()
  update(@Body() dto: UpdatePaymentSettingsDto) {
    return this.settings.update(dto as Record<string, unknown>);
  }
}

@Controller('order-payments')
export class OrderPaymentsController {
  constructor(private readonly payments: OrderPaymentsService) {}

  /** ?status=verifying | approved | rejected | all */
  @Get()
  list(@Query('status') status?: string) {
    return this.payments.list(status || 'verifying');
  }

  /** For the sidebar badge. */
  @Get('counts')
  counts() {
    return this.payments.counts();
  }

  @Get('order/:orderId')
  forOrder(@Param('orderId') orderId: string) {
    return this.payments.forOrder(orderId);
  }

  @Post(':id/approve')
  approve(@Param('id') id: string, @Body() dto: ApprovePaymentDto) {
    return this.payments.approve(id, dto);
  }

  @Post(':id/reject')
  reject(@Param('id') id: string, @Body() dto: RejectPaymentDto) {
    return this.payments.reject(id, dto);
  }

  /** Run the deadline check now instead of waiting for the 5-minute timer. */
  @Post('expire-overdue')
  expire(@Body() _dto: RunExpiryDto) {
    return this.payments.expireOverdue();
  }
}
