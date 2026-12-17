import type { PackingListSnapshot } from "./types";

/**
 * The same list without the plant's own details (name, legal name, GSTIN, address, phone, logo,
 * tagline), for a generic copy. The one place they are taken off: every renderer (screen, PDF, print
 * HTML, Excel, phone) works from what this returns, so a detail cannot survive in a footer or in the
 * file's metadata. The bill-to / ship-to parties, transport, bundles and totals are untouched, and
 * the stored snapshot is never changed.
 */
export function withoutCompanyDetails<T extends PackingListSnapshot>(pl: T): T {
  return {
    ...pl,
    company: { name: "" },
    ...(pl.header
      ? { header: { ...pl.header, company: { name: "", legalName: null, gstin: null, address: null, phone: null } } }
      : {}),
    ...(pl.issue ? { issue: { ...pl.issue, branding: { show: false, tagline: null, logoUrl: null } } } : {}),
    ...(pl.print ? { print: { ...pl.print, showBranding: false } } : {}),
  };
}

/** Footer text: "Fourcubes · Not a tax invoice. ..." or, without the plant's name, the second part alone. */
export function plFooterText(companyName: string, locked: string): string {
  return companyName ? `${companyName} · ${locked}` : locked;
}
