/**
 * Purchase order rules — what a PO is holding, what may still arrive, what
 * may go back. Pure so every rule is tested without a database.
 *
 * A PO line is one variant: ordered qty, cost per pair, how many have arrived
 * and how many of those were sent back to the supplier. Stock only ever moves
 * by what arrives (STOCK_IN) or goes back (STOCK_OUT).
 */

export type PoLine = {
  variant_id: string;
  product_id: string | null;
  product_name: string;
  /** "Black / 41" */
  label: string;
  sku: string | null;
  qty: number;
  cost: number;
  received_qty: number;
  returned_qty: number;
};

export type PoStatus = 'pending' | 'partial' | 'received' | 'cancelled';

const int = (v: unknown) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const money = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

/**
 * Lines as stored, in today's shape. POs saved before this rework had only
 * { variant_id, qty, cost } — one marked received got all of it.
 */
export function normalizeLines(items: unknown, status?: string | null): PoLine[] {
  const list: any[] = Array.isArray(items) ? items : [];
  return list.map((i) => {
    const qty = int(i?.qty);
    const legacyReceived = status === 'received' && i?.received_qty === undefined ? qty : 0;
    return {
      variant_id: String(i?.variant_id ?? ''),
      product_id: i?.product_id ? String(i.product_id) : null,
      product_name: String(i?.product_name ?? ''),
      label: String(i?.label ?? ''),
      sku: i?.sku ? String(i.sku) : null,
      qty,
      cost: money(i?.cost),
      received_qty: Math.min(qty, int(i?.received_qty) || legacyReceived),
      returned_qty: int(i?.returned_qty),
    };
  });
}

export const remaining = (l: PoLine) => Math.max(0, l.qty - l.received_qty);
/** Pairs from this line that are on our shelf now. */
export const kept = (l: PoLine) => Math.max(0, l.received_qty - l.returned_qty);

export function statusOf(lines: PoLine[], cancelled = false): PoStatus {
  if (cancelled) return 'cancelled';
  const got = lines.reduce((t, l) => t + l.received_qty, 0);
  const want = lines.reduce((t, l) => t + l.qty, 0);
  if (got <= 0) return 'pending';
  return got >= want ? 'received' : 'partial';
}

export function totals(lines: PoLine[]) {
  return {
    units_ordered: lines.reduce((t, l) => t + l.qty, 0),
    units_received: lines.reduce((t, l) => t + l.received_qty, 0),
    units_returned: lines.reduce((t, l) => t + l.returned_qty, 0),
    ordered_value: round2(lines.reduce((t, l) => t + l.qty * l.cost, 0)),
    /** What we owe the supplier for: pairs that arrived and were kept. */
    received_value: round2(lines.reduce((t, l) => t + kept(l) * l.cost, 0)),
  };
}

export type Move = { index: number; variant_id: string; qty: number; cost: number };

/**
 * What a "receive" would add to stock. No request = everything still due.
 * Asking for more than is still due is refused, never trimmed silently.
 */
export function planReceive(
  lines: PoLine[],
  request?: Array<{ index: number; qty: number }> | null,
): { moves: Move[]; lines: PoLine[] } | { error: string } {
  const wanted = new Map<number, number>();
  if (request && request.length) {
    for (const r of request) {
      const i = Number(r.index);
      if (!Number.isInteger(i) || !lines[i]) return { error: `Line ${i + 1} does not exist.` };
      wanted.set(i, (wanted.get(i) ?? 0) + int(r.qty));
    }
  } else {
    lines.forEach((l, i) => wanted.set(i, remaining(l)));
  }

  const next = lines.map((l) => ({ ...l }));
  const moves: Move[] = [];
  for (const [i, qty] of wanted) {
    if (!qty) continue;
    const l = next[i];
    if (qty > remaining(l)) {
      return { error: `${l.product_name} ${l.label}: only ${remaining(l)} still to arrive, not ${qty}.` };
    }
    l.received_qty += qty;
    moves.push({ index: i, variant_id: l.variant_id, qty, cost: l.cost });
  }
  if (!moves.length) return { error: 'Nothing to receive — enter how many pairs arrived.' };
  return { moves, lines: next };
}

/** What a "return to supplier" would take out of stock. */
export function planReturn(
  lines: PoLine[],
  request: Array<{ index: number; qty: number }>,
): { moves: Move[]; lines: PoLine[] } | { error: string } {
  const next = lines.map((l) => ({ ...l }));
  const moves: Move[] = [];
  for (const r of request ?? []) {
    const i = Number(r.index);
    const qty = int(r.qty);
    if (!qty) continue;
    const l = next[i];
    if (!l) return { error: `Line ${i + 1} does not exist.` };
    if (qty > kept(l)) return { error: `${l.product_name} ${l.label}: only ${kept(l)} received and not yet returned.` };
    l.returned_qty += qty;
    moves.push({ index: i, variant_id: l.variant_id, qty, cost: l.cost });
  }
  if (!moves.length) return { error: 'Enter how many pairs go back.' };
  return { moves, lines: next };
}

/** A PO may be edited or deleted only while nothing has arrived. */
export const untouched = (lines: PoLine[]) => lines.every((l) => l.received_qty === 0 && l.returned_qty === 0);
/** It may be cancelled once nothing it brought in is still on the shelf. */
export const cancellable = (lines: PoLine[]) => lines.every((l) => kept(l) === 0);

/** Next PO-0001 style number from the ones that exist — never reuses one. */
export function nextPoNumber(existing: string[]): string {
  let max = 0;
  for (const s of existing) {
    const n = Number(String(s ?? '').replace(/\D/g, ''));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `PO-${String(max + 1).padStart(4, '0')}`;
}
