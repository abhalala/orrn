/**
 * Bundle page: the path a label QR opens. The serial is the bundle's number
 * (`26I4086`, or `BG-000001-B001` for companies on the old numbering). `code`
 * is what the server sends when a number may name two bundles: the number, or
 * this bundle's own address.
 */
export function bundleDetailPath(bundle: { serial: string; code?: string }): string {
  return `/b/${encodeURIComponent(bundle.code ?? bundle.serial)}`;
}
