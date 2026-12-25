/**
 * What the expense system starts with. Written once (see SEED_VERSION in
 * setup.service.ts); after that everything here belongs to the admin, who can
 * rename, switch off or extend it from the Settings pages.
 */

export const SEED_LOCATIONS = [
  { name: 'Factory', type: 'factory' },
  { name: 'Showroom', type: 'showroom' },
  { name: 'Other', type: 'other' },
];

/** Only a bank transfer has a charge by default: ৳10 per transfer. */
export const SEED_METHODS = [
  { code: 'cash', name: 'Cash', default_charge: 0 },
  { code: 'bkash', name: 'bKash', default_charge: 0 },
  { code: 'nagad', name: 'Nagad', default_charge: 0 },
  { code: 'rocket', name: 'Rocket', default_charge: 0 },
  { code: 'bank', name: 'Bank Transfer', default_charge: 10 },
  { code: 'cheque', name: 'Cheque', default_charge: 0 },
  { code: 'other', name: 'Other', default_charge: 0 },
];

export const SEED_ACCOUNTS = [
  { name: 'Factory Cash', method_code: 'cash' },
  { name: 'Showroom Cash', method_code: 'cash' },
  { name: 'bKash Account', method_code: 'bkash' },
  { name: 'Nagad Account', method_code: 'nagad' },
  { name: 'Bank Account', method_code: 'bank' },
  { name: 'Other', method_code: 'other' },
];

export const SEED_OPTIONS: Record<string, string[]> = {
  unit: ['Sq. Ft.', 'Pair', 'Dozen', 'Piece', 'Sheet', 'Yard/Goj', 'Liter', 'Milliliter', 'KG', 'Gram', 'Roll', 'Packet', 'Box', 'Set', 'Hour', 'Day', 'Month'],
  color: ['Black', 'Chocolate', 'Dana', 'Biscuit/Beige', 'Master', 'White', 'Orange', 'Other'],
  thickness: ['2 mm', '3 mm', '4 mm', '5 mm'],
  size: ['36', '37', '38', '39', '40', '41', '42', '43', '44', '45'],
  department: ['Production', 'Finishing', 'Sales', 'Management', 'Cleaning & Support'],
  designation: ['Cutting Man', 'Sewing Man', 'Fitting Man', 'Finish Man', 'Helper', 'Supervisor', 'Manager', 'Salesman', 'Cleaner'],
};

type SeedCategory = { key: string; name: string; group: string; fields: string[] };

/** month = billed per month, machine/duration = machine rent and repairs, slip = a slip is expected. */
export const SEED_CATEGORIES: SeedCategory[] = [
  { key: 'water_bill', name: 'Water Bill', group: 'factory', fields: ['month', 'slip'] },
  { key: 'electricity_bill', name: 'Electricity Bill', group: 'factory', fields: ['month', 'slip'] },
  { key: 'snacks_bill', name: 'Snacks Bill', group: 'factory', fields: [] },
  { key: 'factory_rent', name: 'Factory Rent', group: 'factory', fields: ['month', 'slip'] },
  { key: 'machine_rent', name: 'Machine Rent', group: 'factory', fields: ['machine', 'duration', 'payee', 'slip'] },
  { key: 'machine_maintenance', name: 'Machine Maintenance', group: 'factory', fields: ['machine', 'payee', 'description'] },
  { key: 'factory_cleaning', name: 'Factory Cleaning', group: 'factory', fields: ['description'] },
  { key: 'factory_other', name: 'Other Factory Expenses', group: 'factory', fields: ['name', 'description', 'payee', 'items'] },

  { key: 'showroom_rent', name: 'Showroom Rent', group: 'showroom', fields: ['month', 'slip'] },
  { key: 'showroom_electricity', name: 'Showroom Electricity Bill', group: 'showroom', fields: ['month', 'slip'] },
  { key: 'showroom_wifi', name: 'Showroom Wi-Fi Bill', group: 'showroom', fields: ['month', 'slip'] },
  { key: 'showroom_snacks', name: 'Showroom Snacks Bill', group: 'showroom', fields: [] },
  { key: 'showroom_water', name: 'Showroom Water Bill', group: 'showroom', fields: ['month'] },
  { key: 'showroom_cleaning', name: 'Showroom Cleaning', group: 'showroom', fields: ['description'] },
  { key: 'showroom_maintenance', name: 'Showroom Maintenance', group: 'showroom', fields: ['description', 'payee'] },
  { key: 'showroom_other', name: 'Other Showroom Expenses', group: 'showroom', fields: ['name', 'description', 'payee', 'items'] },

  { key: 'general_other', name: 'Other Expenses', group: 'general', fields: ['name', 'description', 'payee', 'items'] },

  // Charges on payments are counted from the payments themselves. These are for
  // charges that come on their own: a yearly bank fee, a cash-out …
  { key: 'charge_bkash', name: 'bKash Transaction Charge', group: 'charges', fields: ['description'] },
  { key: 'charge_nagad', name: 'Nagad Transaction Charge', group: 'charges', fields: ['description'] },
  { key: 'charge_rocket', name: 'Rocket Transaction Charge', group: 'charges', fields: ['description'] },
  { key: 'charge_bank_transfer', name: 'Bank Transfer Charge', group: 'charges', fields: ['description'] },
  { key: 'charge_bank_service', name: 'Bank Service Charge', group: 'charges', fields: ['month', 'description', 'slip'] },
  { key: 'charge_cash_out', name: 'Cash Out Charge', group: 'charges', fields: ['description'] },
  { key: 'charge_other', name: 'Other Charges', group: 'charges', fields: ['name', 'description'] },
];

type SeedType = {
  key: string; name: string; prefix: string; units: string[]; attrs?: string[];
  base?: 'pair' | 'piece'; sizeWise?: boolean;
  /**
   * Creates one ready-made material of the same name. Left out where every item
   * has its own code (soles, strikers, buckles, shoe lasts).
   */
  starter?: { colors?: string[]; thicknesses?: string[] };
};

const COLORS = ['Black', 'Chocolate', 'Dana', 'Biscuit/Beige', 'Master', 'White', 'Orange'];
const FINISH = ['Black', 'Chocolate', 'Master', 'White'];
const LIQUID = ['Liter', 'KG', 'Milliliter', 'Gram'];
const ANY = ['Piece', 'Yard/Goj', 'Sheet', 'Roll', 'KG', 'Packet', 'Dozen', 'Box'];

export const SEED_MATERIALS: { key: string; name: string; types: SeedType[] }[] = [
  {
    key: 'leather_group', name: 'Leather & Lining', types: [
      { key: 'leather', name: 'Leather', prefix: 'LTH', units: ['Sq. Ft.'], attrs: ['color', 'leather_type'], starter: { colors: COLORS } },
      { key: 'leather_lining', name: 'Leather Lining', prefix: 'LNG', units: ['Sq. Ft.'], attrs: ['color'], starter: { colors: COLORS } },
      { key: 'bokrom', name: 'Bokrom', prefix: 'BKR', units: ['Yard/Goj', 'Sheet', 'Roll', 'Piece', 'KG'], attrs: ['type'], starter: {} },
      { key: 'cotton', name: 'Cotton', prefix: 'CTN', units: ['Yard/Goj', 'KG', 'Roll', 'Piece'], attrs: ['type'], starter: {} },
      { key: 'threads', name: 'Threads', prefix: 'THR', units: ['Roll', 'Piece', 'Packet', 'Box'], attrs: ['color', 'type'], starter: { colors: COLORS } },
    ],
  },
  {
    key: 'sole_group', name: 'Sole & Sole Sheet', types: [
      { key: 'sole', name: 'Sole', prefix: 'SL', units: ['Dozen', 'Pair'], attrs: ['color', 'size'], base: 'pair', sizeWise: true },
      { key: 'sole_sheet', name: 'Sole Sheet', prefix: 'SS', units: ['Sheet'], attrs: ['thickness', 'color'] },
      { key: 'sole_bit_sheet', name: 'Sole Bit Sheet', prefix: 'SBS', units: ['Sheet'] },
      { key: 'sole_side_bit', name: 'Sole Side Bit', prefix: 'SSB', units: ['Pair', 'Dozen', 'Piece', 'Yard/Goj', 'Roll', 'Sheet'], base: 'pair' },
    ],
  },
  {
    key: 'foam_group', name: 'Foam, Board & Rubber', types: [
      { key: 'foam', name: 'Foam', prefix: 'FM', units: ['Sheet', 'Yard/Goj', 'Piece', 'KG'], attrs: ['thickness'], starter: { thicknesses: ['2 mm', '3 mm', '4 mm', '5 mm'] } },
      { key: 'texon_board', name: 'Texon Board', prefix: 'TXN', units: ['Sheet'], attrs: ['thickness'], starter: { thicknesses: ['2 mm', '3 mm'] } },
      { key: 'srs_sheet', name: 'SRS Sheet', prefix: 'SRS', units: ['Sheet'], attrs: ['thickness'], starter: { thicknesses: ['3 mm', '4 mm', '5 mm'] } },
      { key: 'eva_rubber', name: 'EVA Rubber', prefix: 'EVA', units: ['Yard/Goj', 'Sheet'], attrs: ['thickness'], starter: { thicknesses: ['2 mm', '3 mm', '5 mm'] } },
      { key: 'hd_foam', name: 'HD Foam', prefix: 'HDF', units: ['Yard/Goj', 'Sheet'], attrs: ['thickness'], starter: { thicknesses: ['2 mm', '3 mm', '4 mm', '5 mm'] } },
    ],
  },
  {
    key: 'chemical_group', name: 'Adhesive, Chemical & Pasting', types: [
      { key: 'adhesive', name: 'Adhesive', prefix: 'ADH', units: LIQUID, attrs: ['brand'], starter: {} },
      { key: 'thinner', name: 'Thinner', prefix: 'THN', units: LIQUID, attrs: ['brand'], starter: {} },
      { key: 'benzine', name: 'Benzine', prefix: 'BNZ', units: LIQUID, attrs: ['brand'], starter: {} },
      { key: 'pu_primer', name: 'PU Primer', prefix: 'PUP', units: LIQUID, attrs: ['brand'], starter: {} },
      { key: 'tpr_primer', name: 'TPR Primer', prefix: 'TPR', units: LIQUID, attrs: ['brand'], starter: {} },
      { key: 'pu_pasting', name: 'PU Pasting', prefix: 'PPA', units: LIQUID, attrs: ['brand'], starter: {} },
      { key: 'bangla_pasting', name: 'Bangla Pasting', prefix: 'BPA', units: LIQUID, attrs: ['brand'], starter: {} },
      { key: 'double_pasting', name: 'Double / Alco Pasting', prefix: 'DPA', units: LIQUID, attrs: ['brand'], starter: {} },
      { key: 'hardener', name: 'Hardener', prefix: 'HDN', units: LIQUID, attrs: ['brand'], starter: {} },
    ],
  },
  {
    key: 'finishing_group', name: 'Color & Finishing', types: [
      { key: 'color_coat', name: 'Color Coat', prefix: 'CCT', units: ['Liter', 'KG', 'Milliliter', 'Gram', 'Piece'], attrs: ['color', 'brand'], starter: { colors: FINISH } },
      { key: 'finishing_color', name: 'Finishing Color', prefix: 'FCL', units: ['Liter', 'KG', 'Milliliter', 'Gram', 'Piece'], attrs: ['color', 'brand'], starter: { colors: FINISH } },
      { key: 'marking_pen', name: 'Marking Pen', prefix: 'MPN', units: ['Piece', 'Dozen', 'Packet', 'Box'], attrs: ['color', 'type'], starter: {} },
      { key: 'color_removing_pen', name: 'Color Removing Pen', prefix: 'CRP', units: ['Piece', 'Dozen', 'Packet', 'Box'], attrs: ['type'], starter: {} },
    ],
  },
  {
    key: 'accessories_group', name: 'Footwear Accessories', types: [
      { key: 'striker', name: 'Striker', prefix: 'STK', units: ['Pair', 'Dozen'], attrs: ['striker_number', 'color'], base: 'pair' },
      { key: 'buckle', name: 'Buckle', prefix: 'BCK', units: ['Pair', 'Dozen'], attrs: ['buckle_type', 'color'], base: 'pair' },
      { key: 'rafi', name: 'Rafi', prefix: 'RAF', units: ['Piece', 'Dozen', 'Packet', 'Pair', 'KG', 'Box'], starter: {} },
      { key: 'tingle_perak', name: 'Tingle Perak', prefix: 'TPK', units: ['KG', 'Packet', 'Box', 'Piece'], attrs: ['size'], starter: {} },
      { key: 'shoe_shaper', name: 'Shoe Shaper', prefix: 'SHP', units: ['Pair', 'Piece'], attrs: ['size'], base: 'pair', starter: {} },
      { key: 'shoe_last', name: 'Shoe Last', prefix: 'LST', units: ['Pair', 'Dozen'], attrs: ['last_number', 'size'], base: 'pair', sizeWise: true },
    ],
  },
  {
    key: 'tools_group', name: 'Tools & Equipment', types: [
      { key: 'fan', name: 'Fan', prefix: 'FAN', units: ['Piece', 'Set'], attrs: ['brand'], starter: {} },
      { key: 'kater_chakki', name: 'Kater Chakki', prefix: 'KCH', units: ['Piece', 'Set'], attrs: ['size'], starter: {} },
      { key: 'scissors', name: 'Kachi / Scissors', prefix: 'KCI', units: ['Piece', 'Dozen'], attrs: ['size'], starter: {} },
      { key: 'other_tools', name: 'Other Tools', prefix: 'TL', units: ['Piece', 'Set', 'Dozen', 'Box', 'Packet'], attrs: ['size', 'brand'] },
    ],
  },
  {
    key: 'packaging_group', name: 'Packaging', types: [
      { key: 'packaging_tissue', name: 'Packaging Tissue', prefix: 'PTS', units: ['Piece', 'Packet', 'KG'], starter: {} },
      { key: 'shoe_box', name: 'Shoe Box', prefix: 'BOX', units: ['Piece', 'Dozen'], attrs: ['size'], starter: {} },
      { key: 'shopping_bag', name: 'Shopping Bag', prefix: 'BAG', units: ['Piece', 'Dozen'], attrs: ['size'], starter: {} },
      { key: 'poly_bag', name: 'Poly Bag', prefix: 'PLY', units: ['Piece', 'Dozen', 'KG'], attrs: ['size'], starter: {} },
      { key: 'silica_gel', name: 'Silica Gel', prefix: 'SIL', units: ['Piece', 'Packet', 'KG'], starter: {} },
      { key: 'other_packaging', name: 'Other Packaging', prefix: 'OPK', units: ANY },
    ],
  },
];
