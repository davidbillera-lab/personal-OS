export interface SoldRow {
  title: string;
  price: number;
  condition?: string | null;
}

const BROKEN_RE = /\b(broken|for parts|parts only|not working|non[- ]?working|for repair|as[- ]is|defective)\b/i;
const NEW_RE = /\b(brand new|new in box|nib|nos|factory sealed|sealed)\b/i;

function medianOf(prices: number[]): number {
  const s = [...prices].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// "6 foot" and "6 ft" are the same search word.
const SAME_WORD: Record<string, string> = { foot: "ft", feet: "ft" };

function words(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => SAME_WORD[w] ?? w);
}

/**
 * Is a loose eBay match (its "results matching fewer words") the same item?
 * The title must hold the search's first word (usually the brand) and at least
 * half of its words: "Werner 6 ft Fiberglass Step Ladder" passes for "Werner 6
 * foot fiberglass ladder"; a Husky toolbox does not pass for a Milwaukee one.
 */
export function sharesQueryWords(query: string, title: string): boolean {
  const q = [...new Set(words(query))];
  const t = new Set(words(title));
  if (!q.length || !t.has(q[0])) return false;
  return q.filter((w) => t.has(w)).length * 2 >= q.length;
}

/**
 * Keep sales comparable to a used, working local listing:
 * 1. drop broken / for-parts units;
 * 2. drop new-in-box sales when at least 3 used ones remain;
 * 3. drop price outliers (an accessory, a bundle) outside 0.4x-2.5x the median.
 * minimal: assumes the listing being priced is used; pass its condition in the
 * payload if new-in-box listings ever need new comps.
 */
export function comparable<T extends SoldRow>(raw: T[]): T[] {
  let rows = raw.filter((r) => !BROKEN_RE.test(r.title));
  const isNew = (r: T) => /^(brand )?new\b/i.test(r.condition ?? "") || NEW_RE.test(r.title);
  const used = rows.filter((r) => !isNew(r));
  if (used.length >= 3) rows = used;
  if (rows.length >= 4) {
    const med = medianOf(rows.map((r) => Number(r.price)));
    rows = rows.filter((r) => r.price >= med * 0.4 && r.price <= med * 2.5);
  }
  return rows;
}
