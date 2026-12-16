import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CampaignsModule } from '../campaigns/campaigns.module';
import { CheckoutLeadsModule } from '../checkout-leads/checkout-leads.module';
import { PaymentSettingsModule } from '../order-payments/payment-settings.module';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

@Module({
  imports: [PrismaModule, CampaignsModule, CheckoutLeadsModule, PaymentSettingsModule],
  controllers: [OrdersController],
  providers: [OrdersService],
  exports: [OrdersService],
})
export class OrdersModule {}
