import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { WholesaleService } from './wholesale.service';

/** Admin only (global guard). */
@Controller('wholesale')
export class WholesaleController {
  constructor(private readonly svc: WholesaleService) {}

  @Get('dashboard')
  dashboard(@Query('from') from?: string, @Query('to') to?: string, @Query('client_id') client_id?: string) {
    return this.svc.dashboard({ from, to, client_id });
  }

  // Clients
  @Get('clients') clients(@Query('search') search?: string) { return this.svc.clients(search); }
  @Get('clients/:id') ledger(@Param('id') id: string) { return this.svc.ledger(id); }
  @Post('clients') createClient(@Body() dto: any) { return this.svc.createClient(dto); }
  @Patch('clients/:id') updateClient(@Param('id') id: string, @Body() dto: any) { return this.svc.updateClient(id, dto); }

  // Invoices — ?search= &status=due|partial|cleared|cancelled|outstanding &from= &to= &client_id=
  @Get('invoices')
  invoices(
    @Query('search') search?: string, @Query('status') status?: string,
    @Query('from') from?: string, @Query('to') to?: string, @Query('client_id') client_id?: string,
  ) {
    return this.svc.invoices({ search, status, from, to, client_id });
  }
  @Get('invoices/:id') invoice(@Param('id') id: string) { return this.svc.invoice(id); }
  @Post('invoices') createInvoice(@Body() dto: any) { return this.svc.createInvoice(dto); }
  @Patch('invoices/:id') updateInvoice(@Param('id') id: string, @Body() dto: any) { return this.svc.updateInvoice(id, dto); }
  @Post('invoices/:id/cancel') cancel(@Param('id') id: string, @Body() dto: any) { return this.svc.cancelInvoice(id, dto?.reason); }

  // Payments
  @Post('invoices/:id/payments') addPayment(@Param('id') id: string, @Body() dto: any) { return this.svc.addPayment(id, dto); }
  @Post('payments/:id/void') voidPayment(@Param('id') id: string, @Body() dto: any) { return this.svc.voidPayment(id, dto?.reason); }
  @Get('payments')
  payments(@Query('from') from?: string, @Query('to') to?: string, @Query('client_id') client_id?: string, @Query('method') method?: string) {
    return this.svc.payments({ from, to, client_id, method });
  }
}
