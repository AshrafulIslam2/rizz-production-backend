import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { DeliverySettingsModule } from '../delivery-settings/delivery-settings.module';
import { CampaignsController } from './campaigns.controller';
import { CampaignsService } from './campaigns.service';
import { PricingModule } from '../pricing/pricing.module';

@Module({
  imports: [PrismaModule, DeliverySettingsModule, PricingModule],
  controllers: [CampaignsController],
  providers: [CampaignsService],
  exports: [CampaignsService],
})
export class CampaignsModule {}
