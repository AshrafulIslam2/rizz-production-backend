/**
 * Product URL slugs.
 *
 * A slug is the last part of /brand/catalog/<slug>. It must be lowercase,
 * letters/digits/hyphens only, and long enough to mean something — "r" and
 * "rizz-Chelsea-…" both reached the live site because nothing enforced this.
 */

export const MIN_SLUG_LENGTH = 3;
const MAX_SLUG_LENGTH = 90;

/** "RIZZ Chelsea-01  Boot – Chocolate" -> "rizz-chelsea-01-boot-chocolate" */
export function slugify(text: unknown): string {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip accents
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '');
}

/** Already clean, long enough, and contains at least one letter. */
export function isGoodSlug(slug: unknown): boolean {
  const s = String(slug ?? '');
  return s === slugify(s) && s.length >= MIN_SLUG_LENGTH && /[a-z]/.test(s);
}

/**
 * The slug to store: the requested one cleaned up, or — if that is empty or
 * meaningless (a single letter) — one built from the product name.
 */
export function cleanSlug(requested: unknown, name: unknown): string {
  const fromRequest = slugify(requested);
  if (isGoodSlug(fromRequest)) return fromRequest;
  const fromName = slugify(name);
  return isGoodSlug(fromName) ? fromName : fromName || fromRequest || 'product';
}

/** Setting key holding { oldSlug: currentSlug } for 301 redirects. */
export const SLUG_REDIRECTS_KEY = 'product_slug_redirects';

/**
 * Record that `from` now lives at `to`.
 *
 * Earlier redirects that pointed at `from` are moved to `to`, so a product
 * renamed twice is still one hop away. If a slug is reused by a product, its
 * own redirect entry is dropped so it can never redirect away from itself.
 */
export function addRedirect(map: Record<string, string>, from: string, to: string): Record<string, string> {
  const out: Record<string, string> = { ...map };
  if (!from || !to || from === to) return out;
  for (const [k, v] of Object.entries(out)) if (v === from) out[k] = to;
  out[from] = to;
  out[from.toLowerCase()] = to;
  delete out[to];
  for (const [k, v] of Object.entries(out)) if (k === v) delete out[k];
  return out;
}
