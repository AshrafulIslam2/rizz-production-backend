import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { InventoryModule } from '../inventory/inventory.module';
import { PricingModule } from '../pricing/pricing.module';
import { PurchaseOrdersController } from './purchase-orders.controller';
import { PurchaseOrdersService } from './purchase-orders.service';

@Module({ imports: [PrismaModule, InventoryModule, PricingModule], controllers: [PurchaseOrdersController], providers: [PurchaseOrdersService], exports: [PurchaseOrdersService] })
export class PurchaseOrdersModule {}
