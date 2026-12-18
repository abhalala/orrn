/**
 * Die room state machines (FP-DR-01/09/10/11/12/16; integration plan §2 shared names, C2/C4/C6/C43).
 * Pure rules: routers read rows, call these, and put the same condition in the write's WHERE.
 */

// ---------------------------------------------------------------------------
// Die copy status
// ---------------------------------------------------------------------------

/** Die copy (`die_instance`) status. `in_use` and `at_maker` are written only by issue and maker jobs. */
export const DIE_COPY_STATUSES = ["available", "in_use", "at_nitriding", "at_maker", "retired", "on_trial", "pending", "returned_to_party"] as const;
export type DieCopyStatus = (typeof DIE_COPY_STATUSES)[number];

export const DIE_COPY_EVENTS = [
  "issue",
  "issueReturn",
  "issueCancel",
  "nitridingOut",
  "nitridingBack",
  "makerSend",
  "makerReceive",
  "makerCancel",
  "retire",
  // Wave 2 (FP-DR-17, rank 42): a copy on trial until a die trial passes.
  "makerReceiveTrial", // back from the maker while dieRoom.newCopyOnTrial is on
  "trialIssue", // issued to a die_trial run (production issue refuses on_trial)
  "trialReturn", // the trial run's issue comes back without a pass
  "trialPass", // a logged die_trial run with trial_result pass
  "trialRelease", // manager + reason: available without a trial
  "trialToMaker", // failed trial: back to the maker
  "trialRetire", // failed trial: retired
  // FCMS legacy placeholders: only an explicit reviewed release may activate these.
  "reviewRelease",
  // W4-NEXTROWS (FP-DR-18): an in-house correction sends a rack copy back on trial.
  "workCorrect",
] as const;
export type DieCopyEvent = (typeof DIE_COPY_EVENTS)[number];

const COPY_MOVES: Record<DieCopyEvent, { from: DieCopyStatus; to: DieCopyStatus }> = {
  issue: { from: "available", to: "in_use" },
  issueReturn: { from: "in_use", to: "available" },
  issueCancel: { from: "in_use", to: "available" },
  nitridingOut: { from: "available", to: "at_nitriding" },
  nitridingBack: { from: "at_nitriding", to: "available" },
  makerSend: { from: "available", to: "at_maker" },
  makerReceive: { from: "at_maker", to: "available" },
  makerCancel: { from: "at_maker", to: "available" },
  // Retire only from the rack: never from in_use, at_nitriding or at_maker.
  retire: { from: "available", to: "retired" },
  makerReceiveTrial: { from: "at_maker", to: "on_trial" },
  trialIssue: { from: "on_trial", to: "in_use" },
  trialReturn: { from: "in_use", to: "on_trial" },
  trialPass: { from: "on_trial", to: "available" },
  trialRelease: { from: "on_trial", to: "available" },
  trialToMaker: { from: "on_trial", to: "at_maker" },
  trialRetire: { from: "on_trial", to: "retired" },
  reviewRelease: { from: "pending", to: "available" },
  workCorrect: { from: "available", to: "on_trial" },
};

/**
 * Status of a copy the die room creates or receives back from the maker (FP-DR-17):
 * `on_trial` while `company.settings.dieRoom.newCopyOnTrial` is on (default on), else `available`.
 */
export function newCopyStatus(settings: { dieRoom: { newCopyOnTrial: boolean } }): "on_trial" | "available" {
  return settings.dieRoom.newCopyOnTrial ? "on_trial" : "available";
}

/** The status after `event`, or null when the copy is not in the status the event needs. */
export function dieCopyNext(from: DieCopyStatus, event: DieCopyEvent): DieCopyStatus | null {
  const move = COPY_MOVES[event];
  return move.from === from ? move.to : null;
}

/** The status `event` needs (for the write's `WHERE status = ?`). */
export function dieCopyRequiredStatus(event: DieCopyEvent): DieCopyStatus {
  return COPY_MOVES[event].from;
}

/** Card fields (`dieInstance.update`) are refused while the copy is on a press or at the maker. */
export function canEditDieCard(status: DieCopyStatus): boolean {
  return status !== "in_use" && status !== "at_maker";
}

/** Statuses the card form may set by hand (never `in_use` / `at_maker`). */
export const DIE_COPY_HAND_STATUSES = ["available", "at_nitriding", "retired"] as const satisfies readonly DieCopyStatus[];

/**
 * Copies that are not in the plant: retired, or handed back to the party that owns them. Left out of
 * copy counts, press and order pickers, the party portal and the dies-due list.
 */
export const DIE_COPY_GONE = ["retired", "returned_to_party"] as const satisfies readonly DieCopyStatus[];

export function isDieCopyGone(status: DieCopyStatus): boolean {
  return (DIE_COPY_GONE as readonly DieCopyStatus[]).includes(status);
}

/**
 * Where a copy may be when it is handed back to its party. Never from a press, nitriding or the maker:
 * it has to come back to the die room first. `pending` is an imported copy nobody has reviewed yet.
 */
export const DIE_RETURN_FROM = ["available", "on_trial", "pending", "retired"] as const satisfies readonly DieCopyStatus[];

export function canReturnToParty(status: DieCopyStatus): boolean {
  return (DIE_RETURN_FROM as readonly DieCopyStatus[]).includes(status);
}

/** The status a copy takes when the party sends it in again: where it was when it left. */
export function partyReturnBackStatus(fromStatus: string): (typeof DIE_RETURN_FROM)[number] {
  return DIE_RETURN_FROM.find((s) => s === fromStatus) ?? "available";
}

/** A die's name for people: "ALPHA 90001", or "90001" when the die has no series. */
export function dieLabel(series: string | null | undefined, sectionCode: string): string {
  return `${series?.trim() ?? ""} ${sectionCode}`.trim();
}

/** The bolster number as it is compared ("B-3" = " b-3 "), the same as the SQL `lower(trim(bolster))`. Null when empty. */
export function bolsterKey(text: string | null | undefined): string | null {
  const key = text?.trim().toLowerCase() ?? "";
  return key === "" ? null : key;
}

/** Permanent copy code `{sectionCode}-{seqNo}` (hyphen; a typed slash matches in search). */
export function dieCopyCode(sectionCode: string, seqNo: number): string {
  return `${sectionCode}-${seqNo}`;
}

/** The number a section's first die takes. Change it here only; dies already numbered keep their number. */
export const DIE_FIRST_NO = 1;

/**
 * How a new die is named (`settings.dieRoom.naming`): `oblique` = the section's next number, `typed` = the
 * plant types it. A die keeps its number for good in both, and adding one changes no other die.
 */
export const DIE_NAMING_SCHEMES = ["oblique", "typed"] as const;
export type DieNamingScheme = (typeof DIE_NAMING_SCHEMES)[number];

/**
 * A typed die number as it is stored: trimmed, a slash read as a hyphen (the search does the same). Null
 * when it is empty, too long, or has a space or a sign that a label, a scan or a search could not carry.
 */
export function normalizeDieCode(text: string): string | null {
  const code = normalizeDieCopySearch(text);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(code) ? code : null;
}

/** Search text: `12170/2` and `12170-2` find the same copy. */
export function normalizeDieCopySearch(text: string): string {
  return text.trim().replace(/\//g, "-");
}

// ---------------------------------------------------------------------------
// Tier change and band lift (FP-DR-10)
// ---------------------------------------------------------------------------

export const TIER_CHANGE_STATUSES = ["pending", "applied", "rejected"] as const;
export type TierChangeStatus = (typeof TIER_CHANGE_STATUSES)[number];

export type TierChangePlan = {
  fromRank: number | null;
  toRank: number;
  fromBandId: string | null;
  /** Null with `isLift` = back to the section's primary band. */
  toBandId: string | null;
  isLift: boolean;
  /** Rank moved (a lift may keep the rank). */
  rankChanged: boolean;
};

export type TierChangeError = "nothing_changes" | "bad_rank" | "pending_exists";

/**
 * Plan one tier proposal. `lift: true` moves the copy to `toBandId` (a `die_band` id) or, with
 * `toBandId: null`, back to the primary band. A rank-only change leaves both band ids null.
 * One pending proposal per copy (rank or lift).
 */
export function planTierChange(input: {
  copy: { tierRank: number | null; bandId: string | null };
  toRank?: number | null;
  lift?: boolean;
  toBandId?: string | null;
  pendingExists?: boolean;
}): { ok: true; plan: TierChangePlan } | { ok: false; error: TierChangeError } {
  if (input.pendingExists) return { ok: false, error: "pending_exists" };
  const toRank = input.toRank ?? input.copy.tierRank;
  if (toRank == null || !Number.isInteger(toRank) || toRank < 1 || toRank > 99) return { ok: false, error: "bad_rank" };
  const isLift = input.lift === true;
  const toBandId = isLift ? (input.toBandId ?? null) : null;
  const rankChanged = toRank !== input.copy.tierRank;
  const bandChanged = isLift && toBandId !== input.copy.bandId;
  if (!rankChanged && !bandChanged) return { ok: false, error: "nothing_changes" };
  return {
    ok: true,
    plan: {
      fromRank: input.copy.tierRank,
      toRank,
      fromBandId: isLift ? input.copy.bandId : null,
      toBandId,
      isLift,
      rankChanged,
    },
  };
}

/** pending -> applied | rejected; decided rows never move again. */
export function tierChangeNext(from: TierChangeStatus, decision: "approved" | "rejected"): TierChangeStatus | null {
  if (from !== "pending") return null;
  return decision === "approved" ? "applied" : "rejected";
}

// ---------------------------------------------------------------------------
// Ownership (FP-DR-12, C1/C2/C4/C47)
// ---------------------------------------------------------------------------

/** Approval kind `die_owner_override`: `meta.purpose`. Informational; the grant is per customer + copy. */
export const DIE_OWNER_OVERRIDE_PURPOSES = ["plan", "press", "pack", "dispatch"] as const;
export type DieOwnerOverridePurpose = (typeof DIE_OWNER_OVERRIDE_PURPOSES)[number];

/** Copy owner if set, else section owner, else null (plant-owned: everything passes). */
export function effectiveDieOwner(copyOwnerId: string | null | undefined, sectionOwnerId: string | null | undefined): string | null {
  return copyOwnerId ?? sectionOwnerId ?? null;
}

/** What ownership is read from: the copy's own owner or mark, else the section's. Leave the copy out for a section. */
export type DieOwnershipFacts = {
  copyOwnerId?: string | null;
  copyOwnerUnknown?: boolean | null;
  sectionOwnerId: string | null | undefined;
  sectionOwnerUnknown: boolean | null | undefined;
};

/**
 * Is this die proprietary (a customer's), and whose? The one rule behind every tag and every count. A die
 * marked as a customer's with the name still to fill in is proprietary too (`ownerUnknown`).
 * `customerOwnedSql` in the server's `lib/dieOwner.ts` is the same rule in SQL; a test holds them together.
 */
export function dieOwnership(f: DieOwnershipFacts): { customerOwned: boolean; ownerId: string | null; ownerUnknown: boolean } {
  const ownerId = effectiveDieOwner(f.copyOwnerId, f.sectionOwnerId);
  const ownerUnknown = ownerId === null && Boolean(f.copyOwnerUnknown || f.sectionOwnerUnknown);
  return { customerOwned: ownerId !== null || ownerUnknown, ownerId, ownerUnknown };
}

/** The tag a customer's die carries on every screen, as a dictionary key; null for the plant's own die. */
export function dieOwnerTag(
  die: { customerOwned?: boolean | null; ownerName?: string | null },
): { key: "dieRoom.owner.tag"; vars: { name: string } } | { key: "dieRoom.owner.tagUnknown"; vars?: undefined } | null {
  if (!die.customerOwned) return null;
  const name = die.ownerName?.trim();
  return name ? { key: "dieRoom.owner.tag", vars: { name } } : { key: "dieRoom.owner.tagUnknown" };
}

/**
 * Why a die may not be used for a customer. `pick_copy`: the section is owned and no copy is
 * chosen. `no_copies`: owned section without copies. `owned`: the effective owner is someone else
 * (or the material is plant stock) and no live grant covers it.
 */
export type DieOwnerBlock = "pick_copy" | "no_copies" | "owned";

export type DieOwnerDecision =
  | { ok: true; ownerCustomerId: string | null; viaGrant: boolean }
  | { ok: false; block: DieOwnerBlock; ownerCustomerId: string | null };

/**
 * The ownership gate shared by plan, press, pack and dispatch (`lib/dieOwner.ts` reads the rows,
 * this decides). `customerId` null = plant stock, which an owned die never passes without a grant.
 * A die whose owner is still to name (`dieOwnership`) passes for no customer until it is named or granted.
 * A grant is an approved `die_owner_override` on this copy for this customer that is not closed.
 */
export function decideDieOwner(input: {
  sectionOwnerId: string | null;
  /** The section is a customer's and the name is still to fill in. */
  sectionOwnerUnknown?: boolean;
  sectionCopyCount: number;
  /** Some copy of the section is a customer's by its own owner or mark, under a section that is the plant's. */
  anyCopyOwned?: boolean;
  copy: { ownerCustomerId: string | null; ownerUnknown?: boolean } | null;
  customerId: string | null;
  hasLiveGrant: boolean;
}): DieOwnerDecision {
  const sectionOwned = input.sectionOwnerId !== null || Boolean(input.sectionOwnerUnknown);
  if (!input.copy) {
    // Spec PK §4 step 3: an owned die needs a named copy, whoever the customer is.
    if (!sectionOwned && !input.anyCopyOwned) return { ok: true, ownerCustomerId: null, viaGrant: false };
    if (input.sectionCopyCount === 0) return { ok: false, block: "no_copies", ownerCustomerId: input.sectionOwnerId };
    return { ok: false, block: "pick_copy", ownerCustomerId: input.sectionOwnerId };
  }
  const { customerOwned, ownerId: owner } = dieOwnership({
    copyOwnerId: input.copy.ownerCustomerId,
    copyOwnerUnknown: input.copy.ownerUnknown,
    sectionOwnerId: input.sectionOwnerId,
    sectionOwnerUnknown: input.sectionOwnerUnknown,
  });
  // An owner still to name is nobody's customer: it needs the name, or a grant, like any other party.
  if (!customerOwned || (owner !== null && owner === input.customerId)) return { ok: true, ownerCustomerId: owner, viaGrant: false };
  if (input.hasLiveGrant && input.customerId !== null) return { ok: true, ownerCustomerId: owner, viaGrant: true };
  return { ok: false, block: "owned", ownerCustomerId: owner };
}

/** What "Setting up" let the ownership gate pass without. `no_copy`: no die copy was named. */
export type DieOwnerSetupNote = "no_copy" | "no_order" | "owner_unknown";

/**
 * "Setting up" (`settings.settingUp`): may a die the strict gate refused go through for now, and what is
 * missing? Null = still refused. A known owner's material never passes for another customer, and a copy of
 * another known owner has to be named first, so that ownership is never lost.
 */
export function setupDieOwner(input: {
  /** The effective owner (`dieOwnership`), null when nobody is named. */
  ownerId: string | null;
  /** A customer's die with the owner's name still to fill in. */
  ownerUnknown: boolean;
  hasCopy: boolean;
  /** Copies of the section that can be named today (retired and pending ones left out). */
  readyCopies: number;
  /** Without a copy named: some copy of the section belongs to a known customer other than this one. */
  otherOwnerCopy: boolean;
  customerId: string | null;
  /** `order`: an order line that pins the die. Press plans and die issue have no setup rule. */
  purpose: "pack" | "dispatch" | "order";
}): DieOwnerSetupNote[] | null {
  const { ownerId, ownerUnknown, hasCopy, customerId, purpose } = input;
  if (ownerId === null && !ownerUnknown) return null;
  // Only packing has no customer yet; the bundle keeps its die, so the dispatch still checks the owner.
  if (customerId === null && purpose !== "pack") return null;
  if (ownerId !== null && customerId !== null && customerId !== ownerId) return null;
  // At pack a copy that can be named is named; bundles already packed without one cannot name it any more.
  if (!hasCopy && (input.otherOwnerCopy || (purpose === "pack" && input.readyCopies > 0))) return null;
  const notes: DieOwnerSetupNote[] = [];
  if (!hasCopy) notes.push("no_copy");
  if (ownerId === null) notes.push("owner_unknown");
  else if (customerId === null) notes.push("no_order");
  return notes.length > 0 ? notes : null;
}

// ---------------------------------------------------------------------------
// Die issue (FP-DR-16, C6, C43)
// ---------------------------------------------------------------------------

/** `die_issue.status`. No document number: the copy code is the identity. */
export const DIE_ISSUE_STATUSES = ["issued", "returned", "cancelled"] as const;
export type DieIssueStatus = (typeof DIE_ISSUE_STATUSES)[number];

export type IssueRefusal =
  | "copy_not_available"
  | "copy_on_trial"
  | "copy_failed_inspection"
  | "open_issue_exists"
  | "run_not_queued"
  | "section_mismatch"
  | "line_mismatch";

/**
 * Issue a copy to a press line (and a queued run). One batch: issue row `issued`, copy `in_use`,
 * `press_run.die_instance_id` = copy, run `queued -> die_issued`.
 */
export function canIssueDie(input: {
  copy: { status: DieCopyStatus; sectionId: string };
  openIssueForCopy: boolean;
  pressLineId: string;
  run?: { status: string; sectionId: string; pressLineId: string | null } | null;
  /**
   * Wave 2 (FP-DR-17 / PR-23): the plan purpose of the run. An `on_trial` copy issues only to a
   * `die_trial` run (event `trialIssue`); every other purpose refuses it with `copy_on_trial`.
   */
  purpose?: "production" | "die_trial" | "sample" | "other";
  /** XE ADM #59: the copy's latest receive inspection. A failed copy is never issued. */
  inspection?: "pass" | "fail" | null;
}): { ok: true } | { ok: false; refusal: IssueRefusal } {
  if (input.openIssueForCopy) return { ok: false, refusal: "open_issue_exists" };
  if (input.inspection === "fail") return { ok: false, refusal: "copy_failed_inspection" };
  if (input.copy.status === "on_trial") {
    if (input.purpose !== "die_trial") return { ok: false, refusal: "copy_on_trial" };
  } else if (input.copy.status !== "available") return { ok: false, refusal: "copy_not_available" };
  const run = input.run;
  if (run) {
    if (run.status !== "queued") return { ok: false, refusal: "run_not_queued" };
    if (run.sectionId !== input.copy.sectionId) return { ok: false, refusal: "section_mismatch" };
    if (run.pressLineId !== null && run.pressLineId !== input.pressLineId) return { ok: false, refusal: "line_mismatch" };
  }
  return { ok: true };
}

export type ReturnRefusal = "not_issued" | "die_on_press";

/**
 * Return a copy to the rack: refused while the die is in (started) and not yet out (C43). A
 * finished run keeps its copy; return never moves the run status back.
 */
export function canReturnDie(input: {
  issueStatus: DieIssueStatus;
  run?: { dieInAt: number | null; dieOutAt: number | null } | null;
}): { ok: true } | { ok: false; refusal: ReturnRefusal } {
  if (input.issueStatus !== "issued") return { ok: false, refusal: "not_issued" };
  if (input.run && input.run.dieInAt != null && input.run.dieOutAt == null) return { ok: false, refusal: "die_on_press" };
  return { ok: true };
}

/** Cancel only before die-in, while the run is `die_issued`: copy back to available, run back to queued. */
export function canCancelIssue(input: {
  issueStatus: DieIssueStatus;
  run?: { status: string; dieInAt: number | null } | null;
}): boolean {
  if (input.issueStatus !== "issued") return false;
  if (!input.run) return true;
  return input.run.status === "die_issued" && input.run.dieInAt == null;
}

/**
 * C43: when a run is logged, its issue returns by itself unless the next queued run on the same
 * line uses the same copy (then the issue stays open and that run becomes `die_issued`).
 */
export function issueAfterLog(input: { copyId: string; nextQueuedRunCopyId: string | null | undefined }): "return" | "carry_to_next" {
  return input.nextQueuedRunCopyId === input.copyId ? "carry_to_next" : "return";
}

/**
 * FP-DR-18 die work log (W4-NEXTROWS): whether work may be logged on a copy, and what it does to the
 * status. Work is done on the rack: an `available` or `on_trial` copy. A copy on a press, at the
 * maker, out at nitriding or retired is refused. `setOnTrial` is for a correction (`correct`) only;
 * on an available copy it moves it to `on_trial` (event `workCorrect`); a copy already on trial
 * stays there. No stock moves.
 */
export type DieWorkRefusal = "copy_in_use" | "copy_at_maker" | "copy_at_nitriding" | "copy_retired" | "copy_pending" | "copy_returned" | "trial_needs_correct";

export const DIE_WORK_STATUSES = ["available", "on_trial"] as const satisfies readonly DieCopyStatus[];

export function dieWorkCheck(input: { status: DieCopyStatus; code: string; setOnTrial?: boolean }):
  | { ok: true; nextStatus: DieCopyStatus; movesToTrial: boolean }
  | { ok: false; refusal: DieWorkRefusal } {
  switch (input.status) {
    case "in_use":
      return { ok: false, refusal: "copy_in_use" };
    case "at_maker":
      return { ok: false, refusal: "copy_at_maker" };
    case "at_nitriding":
      return { ok: false, refusal: "copy_at_nitriding" };
    case "retired":
      return { ok: false, refusal: "copy_retired" };
    case "pending":
      return { ok: false, refusal: "copy_pending" };
    case "returned_to_party":
      return { ok: false, refusal: "copy_returned" };
    default:
      break;
  }
  if (input.setOnTrial && input.code !== "correct") return { ok: false, refusal: "trial_needs_correct" };
  const to = input.setOnTrial ? dieCopyNext(input.status, "workCorrect") : null;
  return { ok: true, nextStatus: to ?? input.status, movesToTrial: to !== null };
}
