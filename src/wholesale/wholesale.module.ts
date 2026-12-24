import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { WholesaleController } from './wholesale.controller';
import { WholesaleService } from './wholesale.service';

/** Wholesale invoices — separate from online orders and POS; never moves stock. */
@Module({ imports: [PrismaModule], controllers: [WholesaleController], providers: [WholesaleService] })
export class WholesaleModule {}
