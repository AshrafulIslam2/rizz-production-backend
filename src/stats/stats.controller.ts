import { Controller, Get, Query } from '@nestjs/common';
import { StatsService } from './stats.service';

@Controller('stats')
export class StatsController {
  constructor(private readonly statsService: StatsService) {}

  /** ?from=YYYY-MM-DD&to=YYYY-MM-DD (Dhaka days) &channel=all|online|shop */
  @Get()
  getStats(@Query('from') from?: string, @Query('to') to?: string, @Query('channel') channel?: string) {
    return this.statsService.getStats(from, to, channel);
  }
}
