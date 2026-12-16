import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { CreateCampaignDto } from './dto/create-campaign.dto';
import { CalculateCartDto } from './dto/calculate-cart.dto';
import { CampaignsService } from './campaigns.service';
import { Public } from '../auth/public.decorator';

@Controller('campaigns')
export class CampaignsController {
  constructor(private readonly campaignsService: CampaignsService) {}

  @Public()
  @Get('active')
  findActive() {
    return this.campaignsService.findActive();
  }

  @Public()
  @Post('calculate-cart')
  calculateCart(@Body() dto: CalculateCartDto) {
    return this.campaignsService.calculateCart(dto);
  }

  @Get()
  findAll() {
    return this.campaignsService.findAll();
  }

  /** How many variants a draft campaign covers and which would sell at a loss. */
  @Post('preview')
  preview(@Body() dto: Partial<CreateCampaignDto>) {
    return this.campaignsService.preview(dto as Record<string, any>);
  }

  @Get(':id/history')
  history(@Param('id') id: string) {
    return this.campaignsService.history(id);
  }

  @Post()
  create(@Body() dto: CreateCampaignDto) {
    return this.campaignsService.create(dto);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: Partial<CreateCampaignDto>) {
    return this.campaignsService.update(id, dto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.campaignsService.remove(id);
  }
}
