import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CrmCustomersService } from './crm-customers.service';

class SaveCustomerDto {
  @IsString() @MaxLength(30) phone!: string;
  @IsOptional() @IsString() @MaxLength(300) name?: string;
  @IsOptional() @IsString() @MaxLength(300) email?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

/** Admin only (global guard). */
@Controller('crm-customers')
export class CrmCustomersController {
  constructor(private readonly svc: CrmCustomersService) {}

  /** ?search= &channel=online|shop|both &flag=repeat|fake|high_cancel|inactive|never_bought &sort=spend|recent|orders|inactive|newest|name &inactive_days=90 */
  @Get()
  list(
    @Query('search') search?: string,
    @Query('channel') channel?: string,
    @Query('flag') flag?: string,
    @Query('sort') sort?: string,
    @Query('inactive_days') inactiveDays?: string,
  ) {
    return this.svc.list({ search, channel, flag, sort, inactive_days: inactiveDays ? Number(inactiveDays) : undefined });
  }

  @Get('profile/:phone')
  profile(@Param('phone') phone: string) {
    return this.svc.profile(phone);
  }

  /** Create or update the hand-entered details for a phone number. */
  @Post()
  save(@Body() dto: SaveCustomerDto) {
    return this.svc.save(dto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }
}
