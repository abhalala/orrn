/**
 * The parts of a packing list a plant may leave off, in the order the web and the phone offer them.
 * Everything prints unless somebody leaves it out. A choice may be saved for a client (the default for
 * new lists) and for one dispatch; the dispatch wins. A list keeps what applied when it was made.
 *
 * - companyDetails: the plant's name, legal name, GSTIN, address, phone, logo and tagline
 * - insurance: the transit insurance policy (it names the plant's policy, so it goes with companyDetails)
 * - notes: the dispatch's typed notes
 * - transport: vehicle, driver and transporter
 * - poNumbers: the client's PO numbers and dates, the PO column included
 * - dispatchNumber: the plant's dispatch number
 * - orderNumbers: the plant's own order numbers and the invoice number
 * - numberPrefix: the letters before the year in the PL number (a plant's book often starts with its initials)
 */
export const PL_PARTS = [
  "companyDetails",
  "insurance",
  "notes",
  "transport",
  "poNumbers",
  "dispatchNumber",
  "orderNumbers",
  "numberPrefix",
] as const;
export type PlPart = (typeof PL_PARTS)[number];

const inOrder = (hide: ReadonlySet<unknown>): PlPart[] => PL_PARTS.filter((p) => hide.has(p));

/**
 * A stored choice: the parts left out, or null when nobody chose. An empty list IS a choice ("print
 * everything"). Parts this version does not know are dropped, never an error.
 */
export function readPlHide(value: unknown): PlPart[] | null {
  return Array.isArray(value) ? inOrder(new Set(value)) : null;
}

/** Where the choice for one packing list comes from: its own, its client's default, or nobody's. */
export type PlHideSource = "own" | "customer" | "full";

/** Before the list is made, the one order of precedence: the dispatch's own choice, the client's default, everything. */
export function plHideFor(saved: { own: PlPart[] | null; customer: PlPart[] | null }): { hide: PlPart[]; source: PlHideSource } {
  if (saved.own) return { hide: saved.own, source: "own" };
  if (saved.customer) return { hide: saved.customer, source: "customer" };
  return { hide: [], source: "full" };
}

/** The choice with one part switched on or off; the others stay as they were. */
export function plWithPart(hide: readonly PlPart[], part: PlPart, on: boolean): PlPart[] {
  const next = new Set<PlPart>(hide);
  if (on) next.delete(part);
  else next.add(part);
  return inOrder(next);
}

export function plSameParts(a: readonly PlPart[], b: readonly PlPart[]): boolean {
  return a.length === b.length && a.every((p) => b.includes(p));
}

/**
 * What saving a choice sends: the parts left out, null to go back to the default, or undefined when
 * nothing changed. Saving an untouched popup must not turn a client's default into the list's own choice.
 */
export function plSaveHide(saved: { own: PlPart[] | null; start: readonly PlPart[] }, draft: PlPart[], backToDefault: boolean): PlPart[] | null | undefined {
  if (backToDefault) return saved.own ? null : undefined;
  return plSameParts(saved.start, draft) ? undefined : draft;
}
