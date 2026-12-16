import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  DEFAULT_PAYMENT_SETTINGS,
  PaymentSettings,
  cleanPaymentSettings,
  paymentModeOf,
} from './payment-rules';

const SETTING_KEY = 'payment_settings';

/**
 * The shop's online payment setting: Cash on Delivery, or a bKash advance.
 *
 * Stored in the existing Setting table under its own key — no table changes.
 * Each order copies the mode at checkout, so changing this never affects an
 * order already placed.
 */
@Injectable()
export class PaymentSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(): Promise<PaymentSettings> {
    const row = await this.prisma.setting.findUnique({ where: { key: SETTING_KEY } });
    const stored = (row?.value ?? {}) as Partial<PaymentSettings>;
    const merged = { ...DEFAULT_PAYMENT_SETTINGS, ...stored };
    merged.mode = paymentModeOf(merged.mode);
    return merged;
  }

  async update(patch: Record<string, unknown>): Promise<PaymentSettings> {
    const current = await this.get();
    const result = cleanPaymentSettings(current, patch ?? {});
    if (!result.ok) throw new BadRequestException(result.error);
    await this.prisma.setting.upsert({
      where: { key: SETTING_KEY },
      update: { value: result.value as any },
      create: { key: SETTING_KEY, value: result.value as any },
    });
    return result.value;
  }

  /** What checkout needs to know. The bKash number is only shown when it is used. */
  async publicView() {
    const s = await this.get();
    return {
      mode: s.mode,
      advance_percent: s.advance_percent,
      deadline_hours: s.deadline_hours,
      bkash_number: s.mode === 'partial' ? s.bkash_number : null,
      bkash_account_type: s.mode === 'partial' ? s.bkash_account_type : null,
    };
  }
}
