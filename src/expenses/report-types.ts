/** A report is a title, a period and one or more tables. The screen, the print page, Excel and CSV all draw the same object. */
export type ColType = 'text' | 'money' | 'qty' | 'int' | 'date' | 'percent';
export type Col = { key: string; label: string; type?: ColType; total?: boolean; width?: number };
export type Table = {
  key: string; title: string; cols: Col[]; rows: Record<string, any>[];
  /** Plain rows that are already sums (a summary) get no total line. */
  noTotal?: boolean; empty?: string; note?: string;
};
export type Report = {
  type: string; title: string; period: string; from: string | null; to: string | null;
  basis?: 'expense' | 'payment'; filters: string[]; cards: { label: string; value: number; type?: ColType }[];
  tables: Table[]; notes: string[];
  generated_at: string; generated_by: string; company: { name: string; tagline: string; address: string; contact: string };
};

export const REPORTS: { key: string; label: string; group: string; about: string }[] = [
  { key: 'detailed', label: 'Detailed Report', group: 'Total expense', about: 'Every entry of the period, one by one' },
  { key: 'summary', label: 'Summary Report', group: 'Total expense', about: 'Totals under each heading, with cash and dues' },
  { key: 'daily', label: 'Daily Expense Report', group: 'Total expense', about: 'One line per day' },
  { key: 'weekly', label: 'Weekly Expense Report', group: 'Total expense', about: 'One line per week' },
  { key: 'monthly', label: 'Month-wise Report', group: 'Total expense', about: 'One line per month' },
  { key: 'yearly', label: 'Year-wise Report', group: 'Total expense', about: 'One line per year' },
  { key: 'category', label: 'Category-wise Report', group: 'Total expense', about: 'Categories and subcategories' },
  { key: 'factory', label: 'Factory Expense Report', group: 'Total expense', about: 'Bills and salaries of the factory' },
  { key: 'showroom', label: 'Showroom Expense Report', group: 'Total expense', about: 'Bills and salaries of the showroom' },

  { key: 'material', label: 'Material-wise Purchase Report', group: 'Materials', about: 'Quantity, average price and total per material' },
  { key: 'leather_color', label: 'Color-wise Leather Purchase', group: 'Materials', about: 'Leather and lining by colour' },
  { key: 'sole', label: 'Sole-wise Purchase Report', group: 'Materials', about: 'Soles by code, colour and size' },
  { key: 'price_history', label: 'Material Price History', group: 'Materials', about: 'Every price paid, with the change' },

  { key: 'supplier_ledger', label: 'Supplier Ledger Report', group: 'Suppliers', about: 'Purchases, payments and running balance' },
  { key: 'supplier_due', label: 'Supplier Due Report', group: 'Suppliers', about: 'Who is owed what, and since when' },
  { key: 'due', label: 'Outstanding Due Report', group: 'Suppliers', about: 'Every unpaid entry' },

  { key: 'salary', label: 'Employee Salary Report', group: 'Employees', about: 'Payable, paid and due per employee per month' },
  { key: 'advance', label: 'Employee Advance Report', group: 'Employees', about: 'Given, adjusted and left' },
  { key: 'overtime', label: 'Overtime Report', group: 'Employees', about: 'Hours, rate and amount' },
  { key: 'bonus', label: 'Eid Bonus Report', group: 'Employees', about: 'Bonus per employee' },

  { key: 'machine', label: 'Machine Investment Report', group: 'Machine & transport', about: 'Purchase cost, rent and repairs per machine' },
  { key: 'capital', label: 'Capital Investment Report', group: 'Machine & transport', about: 'Machines and assets bought in the period' },
  { key: 'transport', label: 'Transport Expense Report', group: 'Machine & transport', about: 'Routes, costs and linked purchases' },

  { key: 'cash_outflow', label: 'Cash Outflow Report', group: 'Cash', about: 'Every payment that left an account' },
  { key: 'method', label: 'Payment Method-wise Report', group: 'Cash', about: 'Totals per method and per account' },
  { key: 'charges', label: 'Transaction Charge Report', group: 'Cash', about: 'bKash, Nagad, bank and other charges' },
  { key: 'cancelled', label: 'Cancelled Entries', group: 'Cash', about: 'Cancelled entries and payments, with the reason' },
];
