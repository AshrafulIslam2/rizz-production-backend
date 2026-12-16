import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PaymentSettingsService } from './payment-settings.service';

/** Settings only, so OrdersModule can read them without a circular import. */
@Module({
  imports: [PrismaModule],
  providers: [PaymentSettingsService],
  exports: [PaymentSettingsService],
})
export class PaymentSettingsModule {}
