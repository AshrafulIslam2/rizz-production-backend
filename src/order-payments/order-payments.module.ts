import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { OrdersModule } from '../orders/orders.module';
import { PaymentSettingsModule } from './payment-settings.module';
import { OrderPaymentsService } from './order-payments.service';
import {
  OrderPaymentsController,
  OrderTrackingController,
  PaymentSettingsController,
} from './order-payments.controller';

/**
 * Order tracking and bKash advance payments for ONLINE orders.
 *
 * A separate module on purpose: POS sales, inventory, products and reports do
 * not import it and are not changed by it.
 */
@Module({
  imports: [PrismaModule, OrdersModule, PaymentSettingsModule],
  controllers: [OrderTrackingController, PaymentSettingsController, OrderPaymentsController],
  providers: [OrderPaymentsService],
})
export class OrderPaymentsModule {}
