import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UploadedFile, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { EntriesService } from './entries.service';
import { type Actor, CurrentActor, ExpenseAccessGuard, Need } from './expense-access';
import { FilesService, MAX_FILE } from './files.service';
import { ImportService } from './import.service';
import { MaterialsService } from './materials.service';
import { PartiesService } from './parties.service';
import { PaymentsService } from './payments.service';
import { PayrollService } from './payroll.service';
import { ReportsService } from './reports.service';
import { SetupService } from './setup.service';

const send = (res: Response, f: { name: string; mime: string; data: Buffer }, inline = false) => {
  res.setHeader('Content-Type', f.mime);
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${f.name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', inline ? 'private, max-age=3600' : 'no-store');
  res.end(f.data);
};

/** Lists, settings and staff logins. */
@Controller('expenses')
@UseGuards(ExpenseAccessGuard)
export class ExpenseSetupController {
  constructor(private readonly setup: SetupService) {}

  @Get('setup') all(@CurrentActor() a: Actor) { return this.setup.all(a); }
  @Get('setup/history') @Need('settings') history() { return this.setup.settingsHistory(); }
  @Patch('setup/settings') @Need('settings') settings(@CurrentActor() a: Actor, @Body() dto: any) { return this.setup.saveSettings(a, dto); }

  @Post('setup/locations') @Need('settings') addLocation(@CurrentActor() a: Actor, @Body() dto: any) { return this.setup.saveLocation(a, dto); }
  @Patch('setup/locations/:id') @Need('settings') editLocation(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.setup.saveLocation(a, dto, id); }
  @Post('setup/methods') @Need('settings') addMethod(@CurrentActor() a: Actor, @Body() dto: any) { return this.setup.saveMethod(a, dto); }
  @Patch('setup/methods/:id') @Need('settings') editMethod(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.setup.saveMethod(a, dto, id); }
  @Post('setup/accounts') @Need('settings') addAccount(@CurrentActor() a: Actor, @Body() dto: any) { return this.setup.saveAccount(a, dto); }
  @Patch('setup/accounts/:id') @Need('settings') editAccount(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.setup.saveAccount(a, dto, id); }
  // A new colour or category can be added while typing an entry.
  @Post('setup/options') @Need('add', 'settings') addOption(@CurrentActor() a: Actor, @Body() dto: any) { return this.setup.saveOption(a, dto); }
  @Patch('setup/options/:id') @Need('settings') editOption(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.setup.saveOption(a, dto, id); }
  @Post('setup/categories') @Need('add', 'settings') addCategory(@CurrentActor() a: Actor, @Body() dto: any) { return this.setup.saveCategory(a, dto); }
  @Patch('setup/categories/:id') @Need('settings') editCategory(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.setup.saveCategory(a, dto, id); }
  @Post('setup/material-categories') @Need('settings') addType(@CurrentActor() a: Actor, @Body() dto: any) { return this.setup.saveMaterialCategory(a, dto); }
  @Patch('setup/material-categories/:id') @Need('settings') editType(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.setup.saveMaterialCategory(a, dto, id); }

  @Post('staff/login') @Need('settings') login(@Body() dto: any) { return this.setup.login(dto); }
  @Get('staff') @Need('settings') staff() { return this.setup.staff(); }
  @Post('staff') @Need('settings') addStaff(@CurrentActor() a: Actor, @Body() dto: any) { return this.setup.saveStaff(a, dto); }
  @Patch('staff/:id') @Need('settings') editStaff(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.setup.saveStaff(a, dto, id); }
}

/** Bills, purchases, machines, transport — and the payments on them. */
@Controller('expenses')
@UseGuards(ExpenseAccessGuard)
export class ExpenseEntriesController {
  constructor(private readonly entries: EntriesService, private readonly payments: PaymentsService) {}

  @Get('entries') list(@CurrentActor() a: Actor, @Query() q: any) { return this.entries.list(a, q); }
  @Get('entries/purchase-options') options(@Query() q: any) { return this.entries.purchaseOptions(q); }
  @Post('entries') @Need('add') create(@CurrentActor() a: Actor, @Body() dto: any) { return this.entries.create(a, dto); }
  @Post('entries/approve') @Need('approve') approve(@CurrentActor() a: Actor, @Body() dto: any) { return this.entries.approve(a, Array.isArray(dto?.ids) ? dto.ids.map(String) : []); }
  @Get('entries/:id') one(@CurrentActor() a: Actor, @Param('id') id: string) { return this.entries.one(a, id); }
  @Patch('entries/:id') @Need('edit') update(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.entries.update(a, id, dto); }
  @Post('entries/:id/cancel') @Need('approve', 'edit') cancel(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.entries.cancel(a, id, dto); }
  @Post('entries/:id/pay') @Need('pay') async pay(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { await this.payments.payEntry(a, id, dto); return this.entries.one(a, id); }

  @Get('payments') async paymentList(@CurrentActor() a: Actor, @Query() q: any) { return this.payments.list(q, await this.entries.range(q), a); }
  @Post('payments/adjustments/:id/undo') @Need('pay') undo(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.payments.undoAdjustment(a, id, dto?.reason).then(() => ({ ok: true })); }
  @Get('payments/:id') payment(@CurrentActor() a: Actor, @Param('id') id: string) { return this.payments.one(a, id); }
  @Patch('payments/:id') @Need('pay') async editPayment(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { await this.payments.update(a, id, dto); return this.payments.one(a, id); }
  @Post('payments/:id/cancel') @Need('approve') async cancelPayment(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { await this.payments.cancel(a, id, dto?.reason); return this.payments.one(a, id); }
}

/** Materials, suppliers and machines. */
@Controller('expenses')
@UseGuards(ExpenseAccessGuard)
export class ExpenseMastersController {
  constructor(private readonly materials: MaterialsService, private readonly parties: PartiesService, private readonly payments: PaymentsService) {}

  @Get('materials') list(@Query() q: any) { return this.materials.list(q); }
  @Post('materials') @Need('add') add(@CurrentActor() a: Actor, @Body() dto: any) { return this.materials.create(a, dto); }
  @Get('materials/:id') one(@Param('id') id: string) { return this.materials.one(id); }
  @Patch('materials/:id') @Need('edit') edit(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.materials.update(a, id, dto); }
  @Patch('materials/:id/active') @Need('edit') active(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.materials.setActive(a, id, dto?.active !== false); }
  @Delete('materials/:id') @Need('edit') remove(@CurrentActor() a: Actor, @Param('id') id: string) { return this.materials.remove(a, id); }

  @Get('suppliers') suppliers(@Query() q: any) { return this.parties.suppliers(q); }
  @Post('suppliers') @Need('add') addSupplier(@CurrentActor() a: Actor, @Body() dto: any) { return this.parties.createSupplier(a, dto); }
  @Get('suppliers/:id') supplier(@Param('id') id: string) { return this.parties.supplier(id); }
  @Patch('suppliers/:id') @Need('edit') editSupplier(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.parties.updateSupplier(a, id, dto); }
  @Post('suppliers/:id/pay') @Need('pay') async pay(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { await this.payments.paySupplier(a, id, dto); return this.parties.supplier(id); }
  @Post('suppliers/:id/use-advance') @Need('pay') async useAdvance(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { await this.payments.useSupplierAdvance(a, id, dto); return this.parties.supplier(id); }

  @Get('machines') machines(@Query() q: any) { return this.parties.machines(q); }
  @Post('machines') @Need('add') addMachine(@CurrentActor() a: Actor, @Body() dto: any) { return this.parties.addMachine(a, dto); }
  @Get('machines/:id') machine(@Param('id') id: string) { return this.parties.machine(id); }
  @Patch('machines/:id') @Need('edit') editMachine(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.parties.updateMachine(a, id, dto); }
}

/** Employees, salary, advance, overtime and Eid bonus. */
@Controller('expenses/payroll')
@UseGuards(ExpenseAccessGuard)
@Need('payroll')
export class ExpensePayrollController {
  constructor(private readonly payroll: PayrollService) {}

  @Get('employees') list(@Query() q: any) { return this.payroll.list(q); }
  @Post('employees') add(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.create(a, dto); }
  @Post('employees/import-costing') importCosting(@CurrentActor() a: Actor) { return this.payroll.importCosting(a); }
  @Get('employees/:id') one(@Param('id') id: string) { return this.payroll.one(id); }
  @Patch('employees/:id') edit(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.payroll.update(a, id, dto); }
  @Post('employees/:id/salary') revise(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.payroll.revise(a, id, dto); }
  @Post('employees/:id/status') status(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.payroll.setStatus(a, id, dto); }

  @Get('salary') sheet(@Query() q: any) { return this.payroll.sheet(q); }
  @Post('salary/pay') pay(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.paySalary(a, dto); }
  @Patch('salary/:id') adjust(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.payroll.adjustSalary(a, id, dto); }

  @Get('advances') advances(@Query() q: any) { return this.payroll.advances(q); }
  @Post('advances') give(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.giveAdvance(a, dto); }
  @Post('advances/adjust') adjustAdvance(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.adjustAdvances(a, dto); }
  @Patch('advances/:id') monthly(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.payroll.setMonthlyAdjust(a, id, dto?.monthly_adjust); }

  @Get('overtime') overtime(@Query() q: any) { return this.payroll.overtime(q); }
  @Post('overtime') addOvertime(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.addOvertime(a, dto); }
  @Post('overtime/approve') approve(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.decideOvertime(a, dto?.ids, 'approved'); }
  @Post('overtime/reject') reject(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.decideOvertime(a, dto?.ids, 'rejected'); }
  @Post('overtime/:id/cancel') cancel(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.payroll.cancelOvertime(a, id, dto?.reason); }

  @Get('bonus') bonuses(@Query() q: any) { return this.payroll.bonuses(q); }
  @Get('bonus/preview') preview(@Query() q: any) { return this.payroll.bonusPreview(q); }
  @Post('bonus') generate(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.generateBonus(a, dto); }
  @Post('bonus/pay') payBonus(@CurrentActor() a: Actor, @Body() dto: any) { return this.payroll.payBonus(a, dto); }
  @Patch('bonus/:id') editBonus(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.payroll.updateBonus(a, id, dto); }
}

/** Old months from Excel. The service lets only the owner login in. */
@Controller('expenses/import')
@UseGuards(ExpenseAccessGuard)
@Need('settings')
export class ExpenseImportController {
  constructor(private readonly imports: ImportService) {}

  @Get() list(@CurrentActor() a: Actor) { return this.imports.list(a); }
  @Get('format') async format(@Res() res: Response) { send(res, await this.imports.template()); }
  @Post('preview') @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE } }))
  preview(@CurrentActor() a: Actor, @UploadedFile() file: Express.Multer.File) { return this.imports.preview(a, file); }
  @Post('run') @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE } }))
  run(@CurrentActor() a: Actor, @UploadedFile() file: Express.Multer.File, @Body() dto: any) { return this.imports.run(a, file, dto); }
  @Post(':id/undo') undo(@CurrentActor() a: Actor, @Param('id') id: string, @Body() dto: any) { return this.imports.undo(a, id, dto); }
}

/** Dashboard, reports and slips. */
@Controller('expenses')
@UseGuards(ExpenseAccessGuard)
export class ExpenseReportsController {
  constructor(private readonly reports: ReportsService, private readonly files: FilesService) {}

  @Get('dashboard') dashboard(@CurrentActor() a: Actor, @Query() q: any) { return this.reports.dashboard(a, q); }
  @Get('reports') catalog(@CurrentActor() a: Actor) { return this.reports.catalog(a); }
  @Get('reports/monthly-sheet') monthly(@CurrentActor() a: Actor, @Query() q: any) { return this.reports.monthly(a, q); }
  @Get('reports/monthly-sheet/export') async monthlyFile(@CurrentActor() a: Actor, @Query() q: any, @Res() res: Response) { send(res, await this.reports.exportMonthly(a, q)); }
  @Get('reports/:type') run(@CurrentActor() a: Actor, @Param('type') type: string, @Query() q: any) { return this.reports.run(a, type, q); }
  @Get('reports/:type/export') async file(@CurrentActor() a: Actor, @Param('type') type: string, @Query() q: any, @Res() res: Response) { send(res, await this.reports.exportReport(a, type, q)); }

  @Post('files') @Need('add', 'edit', 'pay', 'payroll')
  @UseInterceptors(FilesInterceptor('files', 10, { limits: { fileSize: MAX_FILE } }))
  upload(@CurrentActor() a: Actor, @UploadedFiles() files: Express.Multer.File[], @Body() dto: any) { return this.files.upload(a, files, dto); }

  @Get('files/:id') async open(@CurrentActor() a: Actor, @Param('id') id: string, @Query('download') download: string, @Res() res: Response) {
    const f = await this.files.open(a, id);
    send(res, { name: f.filename, mime: f.mime, data: f.data }, !download);
  }
  @Delete('files/:id') @Need('add', 'edit', 'pay', 'payroll') takeOff(@CurrentActor() a: Actor, @Param('id') id: string) { return this.files.takeOff(a, id); }
}
