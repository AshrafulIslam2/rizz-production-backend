import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { EntriesService } from './entries.service';
import { ExpenseAccessGuard } from './expense-access';
import { ExpenseCore } from './expense-core.service';
import {
  ExpenseEntriesController, ExpenseImportController, ExpenseMastersController, ExpensePayrollController, ExpenseReportsController, ExpenseSetupController,
} from './expenses.controller';
import { FilesService } from './files.service';
import { ImportService } from './import.service';
import { MaterialsService } from './materials.service';
import { PartiesService } from './parties.service';
import { PaymentsService } from './payments.service';
import { PayrollService } from './payroll.service';
import { ReportsService } from './reports.service';
import { SetupService } from './setup.service';

/** Expense & purchase management for the factory and the showroom. */
@Module({
  imports: [PrismaModule],
  controllers: [ExpenseSetupController, ExpenseImportController, ExpenseEntriesController, ExpenseMastersController, ExpensePayrollController, ExpenseReportsController],
  providers: [ExpenseAccessGuard, ExpenseCore, SetupService, EntriesService, PaymentsService, MaterialsService, PartiesService, PayrollService, FilesService, ReportsService, ImportService],
})
export class ExpensesModule {}
