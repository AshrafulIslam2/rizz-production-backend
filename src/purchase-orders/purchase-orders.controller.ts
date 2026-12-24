import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { PurchaseOrdersService } from './purchase-orders.service';

/** Admin only (global guard). Specific paths are declared before ':id'. */
@Controller('purchase-orders')
export class PurchaseOrdersController {
  constructor(private readonly svc: PurchaseOrdersService) {}

  /** ?status=pending|partial|received|cancelled */
  @Get() findAll(@Query('status') s?: string) { return this.svc.findAll(s); }

  // ── Supplier balances & payments ──
  @Get('supplier-balances') balances() { return this.svc.balances(); }
  @Get('supplier-balances/:supplierId') ledger(@Param('supplierId') id: string) { return this.svc.ledger(id); }
  @Post('supplier-payments') addPayment(@Body() dto: any) { return this.svc.addPayment(dto); }
  @Delete('supplier-payments/:id') removePayment(@Param('id') id: string) { return this.svc.removePayment(id); }

  // ── Purchase orders ──
  @Get(':id') findOne(@Param('id') id: string) { return this.svc.findOne(id); }
  @Post() create(@Body() dto: any) { return this.svc.create(dto); }
  @Patch(':id') update(@Param('id') id: string, @Body() dto: any) { return this.svc.update(id, dto); }

  /** { lines?: [{ index, qty }], update_costs?: boolean } — no lines = everything still due. */
  @Post(':id/receive') receive(@Param('id') id: string, @Body() dto: any) { return this.svc.receive(id, dto ?? {}); }

  /** { lines: [{ index, qty }], note? } */
  @Post(':id/return') returnToSupplier(@Param('id') id: string, @Body() dto: any) { return this.svc.returnToSupplier(id, dto ?? {}); }

  @Post(':id/cancel') cancel(@Param('id') id: string, @Body() dto: any) { return this.svc.cancel(id, dto?.reason); }

  @Delete(':id') remove(@Param('id') id: string) { return this.svc.remove(id); }
}
