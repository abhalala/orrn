/**
 * What the owner MCP may reach (spike, spec .unslop-build/orrn-mcp/SPEC.md §4). The owner MCP is "full access":
 * every procedure of an allowed router is a tool, reads and changes, and new procedures there appear on their own.
 * Every server rule still applies, because a call runs through `appRouter.createCaller` as the member.
 *
 * Fail closed like the buddy: every top-level router has a decision here, and an unknown router is denied
 * (`test/owner-mcp.test.ts` fails when a router has none). A path decision wins over its router's.
 *
 * A denied path is not a tool: it is absent from tools/list in every mode and a call answers "Unknown tool".
 *
 * Every change needs a second call through `orrn_confirm` (`needsConfirm`), unless it is on the reviewed
 * `runsAtOnce` list (security review 2026-12-11, M1). A buddy "allow" only ever meant "may become a draft the owner
 * confirms", so it says nothing about running at once. The list starts empty: a change joins it only after someone
 * reads it end to end. `confirm` names the changes that can never join it (money, numbering, plant-wide settings).
 */
import { irreversiblePath } from "../buddy/draftRefs";

export type OwnerMcpDecision = { kind: "allow" } | { kind: "deny"; reason: string };

const allow: OwnerMcpDecision = { kind: "allow" };
const deny = (reason: string): OwnerMcpDecision => ({ kind: "deny", reason });

export const OWNER_MCP_DECISIONS = {
  routers: {
    healthCheck: deny("An uptime probe, not plant data."),
    privateData: deny("A sample procedure that echoes the session user."),
    auth: deny("Sign-in, passwords, passkeys and sessions. A token must never change how a person signs in."),
    waitlist: deny("Public sign-up requests, not plant data."),
    platform: deny("Platform staff only. A plant token never reaches Godseye."),
    spool: deny("Print node secrets, activation and printer setup. A leaked token must not reach the LAN."),
    edge: deny("Edge node enrolment and tunnels: a credential for the plant network."),
    device: deny("Phone registration and push tokens."),
    release: deny("App releases are platform staff's."),
    backup: deny("A whole-plant export in one call. Backups stay a person's act in Settings."),
    buddy: deny("The buddy's own grants and drafts. One AI client must not confirm another's drafts."),
    legacy: deny("FCMS cutover imports: run by an owner from the cutover runner."),
    whatsapp: deny("Linking a phone to a login is a browser session's act. A token must never make another token."),
    portal: deny("The customer portal: party-side procedures act as a party, and the plant side (users.grant) makes party logins (owner question Q4)."),
    invite: deny("Inviting people makes new logins (owner question Q4)."),

    company: allow,
    customer: allow,
    die: allow,
    dieInstance: allow,
    bundle: allow,
    dispatch: allow,
    packingList: allow,
    scale: deny("scale.reading calls the print node on the plant LAN, like spool."),
    dashboard: allow,
    approval: allow,
    resolve: allow,
    stock: allow,
    count: allow,
    store: allow,
    vendor: allow,
    purchase: allow,
    analytics: allow,
    orders: allow,
    plans: allow,
    press: allow,
    ageing: allow,
    reasonCodes: allow,
    reports: allow,
    foundry: allow,
    support: allow,
    audit: allow,
    transporter: allow,
    ingest: allow,
    complaints: allow,
    masters: allow,
    toolRoom: allow,
    docs: allow,
    qa: allow,
    pricing: allow,
    billing: allow,
    einvoice: allow,
    maint: allow,
    costing: allow,
  } satisfies Record<string, OwnerMcpDecision>,

  paths: {
    // People, roles, the plant and its sign-in policy.
    "company.switch": deny("The token names one plant; switching plants is the browser's."),
    "company.updateSettings": deny("Company settings hold the secure sign-in policy (owner question Q4)."),
    "company.membersUpdateRole": deny("Changes a member's role (owner question Q4)."),
    "company.membersRemove": deny("Removes a member (owner question Q4)."),
    "company.membersAddOperator": deny("Makes a login with a PIN: a sign-in secret is set in the browser only."),
    "company.membersSetPin": deny("Sets a sign-in secret: the browser only."),
    "company.membersSetPhone": deny("A member's WhatsApp number is personal contact data an owner or admin types in the browser."),
    "masters.people.assign": deny("Changes a member's department and designation (owner question Q4)."),

    // Acts that record "a person looked and decided" (owner decision 2 for the buddy; owner question Q3 here).
    "approval.decide": deny("Approving or refusing is a person's act on the approvals screen (owner question Q3)."),
    "dieInstance.closeOwnerOverride": deny("The owner's override is a person's act on the die screen (owner question Q3)."),
    "dieInstance.releasePending": deny("Releasing a pending FCMS die copy is a reviewed act on the die screen (owner question Q3)."),
    "ingest.candidate.approve": deny("Approve stays a person's act on the review page (owner question Q3)."),
    "ingest.rows.answerDoubts": deny("Records the person as having checked rows against the file (owner question Q3)."),
    "ingest.vision.check": deny("Records \"I checked these rows against the page\" (owner question Q3)."),
    "ingest.merge.start": deny("The final write of an import, after a person's approve (owner question Q3)."),
    "ingest.merge.step": deny("The final write of an import, after a person's approve (owner question Q3)."),
    "ingest.merge.stop": deny("The final write of an import (owner question Q3)."),
    // Same as the buddy: a return records "these bundles were counted back in", which only the person at the yard knows.
    "dispatch.returns.create": deny("A return is recorded by the person who counted the bundles back in, on the dispatch screen."),
    "dispatch.returns.undo": deny("Undoing a return is a person's act on the dispatch screen."),

    // Signed links and public links: a link in a chat transcript works for anyone who reads it.
    "dieInstance.files.url": deny("Mints a signed file link."),
    "dieInstance.drawing": deny("Mints a signed drawing link."),
    "press.runs.drawing": deny("Mints a signed drawing link."),
    "foundry.logs.mtcUrl": deny("Mints a signed file link."),
    "qa.instruments.certificateUrl": deny("Mints a signed file link."),
    "docs.files.url": deny("Mints a signed file link."),
    "ingest.vision.readUrl": deny("Mints a signed link to a page image."),
    "die.share.create": deny("Mints a public share link."),
    "die.share.view": deny("The public share page, opened with a share token."),

    // File bytes come from the browser only: these hand out upload tickets or take parsed rows.
    "dieInstance.files.beginUpload": deny("Upload: file bytes come from the browser."),
    "dieInstance.files.commit": deny("Upload: file bytes come from the browser."),
    "docs.files.beginUpload": deny("Upload: file bytes come from the browser."),
    "docs.files.commit": deny("Upload: file bytes come from the browser."),
    "foundry.logs.beginMtc": deny("Upload: file bytes come from the browser."),
    "foundry.logs.commitMtc": deny("Upload: file bytes come from the browser."),
    "qa.instruments.beginCertificate": deny("Upload: file bytes come from the browser."),
    "qa.instruments.commitCertificate": deny("Upload: file bytes come from the browser."),
    "ingest.artifact.begin": deny("Upload: file bytes come from the browser."),
    "ingest.artifact.commitRaw": deny("Upload: file bytes come from the browser."),
    "ingest.artifact.putBlocks": deny("Upload: parsed tables come from the browser."),
    "ingest.artifact.putRows": deny("Upload: parsed rows come from the browser."),
    "ingest.artifact.complete": deny("Upload: file bytes come from the browser."),
    "ingest.artifact.uploadStart": deny("Upload: file bytes come from the browser."),
    "ingest.artifact.uploadTickets": deny("Upload tickets for file parts."),
    "ingest.artifact.uploadComplete": deny("Upload: file bytes come from the browser."),
    "ingest.artifact.uploadAbort": deny("Upload: file bytes come from the browser."),
    "ingest.vision.bandTickets": deny("Upload tickets for page images."),
    "ingest.vision.nextBatch": deny("Hands out page image tickets."),

    // Text that people outside the plant see (security review H3). Text a customer typed can steer the AI; its answer
    // must not reach them or platform staff without a person writing it.
    "complaints.reply": deny("The reply shows to the customer in the portal. A person writes it on the complaint screen."),
    "support.request": deny("Writes to platform staff as the member. A person sends it from Help."),

    // The plant's bank details print on every invoice (security review H5). A browser act after a fresh sign-in.
    "masters.bank.create": deny("Bank accounts print on invoices. Change them on the screen."),
    "masters.bank.update": deny("Bank accounts print on invoices. Change them on the screen."),
    "masters.bank.setDefault": deny("Bank accounts print on invoices. Change them on the screen."),
    "masters.bank.setActive": deny("Bank accounts print on invoices. Change them on the screen."),

    // Who decides (security review M6, with owner question Q4).
    "masters.approvalRules.set": deny("Changes who may approve (owner question Q4)."),

    // Bulk files (security review M3, owner question Q8).
    "reports.salesRegisterCsv": deny("A bulk export with every party's GSTIN (owner question Q8)."),
    "foundry.spectro.file": deny("Returns a whole file as base64 (owner question Q8)."),

    // One plant per token (security review L3): a public procedure that takes another plant's host.
    "resolve.publicBundle": deny("Public bundle page; it takes any plant's host, so a token would reach other plants."),

    // Statutory acts at the GST portal (owner question Q5). Reads stay allowed.
    "einvoice.generate": deny("Files an IRN at the GST portal (owner question Q5)."),
    "einvoice.cancelIrn": deny("Cancels an IRN at the GST portal (owner question Q5)."),
    "einvoice.ewbGenerate": deny("Files an e-way bill at the GST portal (owner question Q5)."),
    "einvoice.ewbCancel": deny("Cancels an e-way bill at the GST portal (owner question Q5)."),
    "einvoice.recordPortalCheck": deny("Records a person's check on the GST portal (owner question Q5)."),
    "billing.invoices.issue": deny("Numbers a tax invoice; the number can never be reused (owner question Q5)."),
    "billing.invoices.requestCancel": deny("Cancels a tax invoice (owner question Q5)."),
  } satisfies Record<string, OwnerMcpDecision>,

  /** Changes that can never run at once, whatever `runsAtOnce` says: money, numbering, plant-wide settings. */
  confirm: [
    "billing.payments.record",
    "orders.reallocate",
    "stock.openingBalance",
    "foundry.casts.setSeriesStart",
    "masters.numberFormats.set",
    "billing.settings.save",
    "pricing.settings.update",
    "costing.settings.update",
  ] as readonly string[],

  /**
   * Changes reviewed as safe to run on the first call (security review M1). Empty until someone reads each one end to
   * end: what it writes, who sees it, whether a retry duplicates it (owner question Q12).
   */
  runsAtOnce: [] as readonly string[],

  /** Queries that write (security review M4): treated as changes, so they need a confirm and leave an audit row. */
  writingReads: ["reasonCodes.list", "press.collector.runSummary"] as readonly string[],
} as const;

export type OwnerMcpRouterKey = keyof typeof OWNER_MCP_DECISIONS.routers;

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const CONFIRM = new Set<string>(OWNER_MCP_DECISIONS.confirm);
const AT_ONCE = new Set<string>(OWNER_MCP_DECISIONS.runsAtOnce);
const WRITING_READS = new Set<string>(OWNER_MCP_DECISIONS.writingReads);

/** The kind the MCP treats a procedure as: a query that writes counts as a change. */
export function effectiveKind(path: string, kind: "query" | "mutation"): "query" | "mutation" {
  return WRITING_READS.has(path) ? "mutation" : kind;
}

/** The decision for one path: a path decision wins, else the router's; an unknown router is denied (fail closed). */
export function decideOwnerMcpPath(path: string): OwnerMcpDecision {
  const paths = OWNER_MCP_DECISIONS.paths as Record<string, OwnerMcpDecision>;
  if (own(paths, path)) return paths[path]!;
  const routers = OWNER_MCP_DECISIONS.routers as Record<string, OwnerMcpDecision>;
  const top = path.split(".")[0] ?? "";
  if (!own(routers, top)) return deny("No decision for this router yet.");
  return routers[top]!;
}

export type ConfirmReason = "irreversible" | "listed" | "not_reviewed";

/**
 * Why a change needs the second call, or null when it runs at once. Reads never need one.
 * - irreversible: the buddy's verb list (`irreversiblePath`: cancel, close, delete, void, ...).
 * - listed: named in `OWNER_MCP_DECISIONS.confirm` (money, numbering, plant-wide settings).
 * - not_reviewed: every other change not on `OWNER_MCP_DECISIONS.runsAtOnce`.
 */
export function needsConfirm(path: string, kind: "query" | "mutation"): ConfirmReason | null {
  if (effectiveKind(path, kind) !== "mutation") return null;
  if (irreversiblePath(path)) return "irreversible";
  if (CONFIRM.has(path)) return "listed";
  if (AT_ONCE.has(path)) return null;
  return "not_reviewed";
}
