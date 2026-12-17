/*
 * Claim an existing profile (PASSPORT_SCALE_01 section 03).
 *
 * Historical records imported by Migration Hub create LOCAL RECORDS ONLY: no account is activated, no marketing audience
 * is created, no person is linked. A patient later claims the right record through one of six methods. Possessing a
 * message, QR or link is never enough: the claimant must also match independent knowledge factors on the record (national
 * id, birth date, mobile, local record number). Phone or name similarity alone never links. The caller always receives the
 * same neutral response, so nothing leaks about whether a record exists. A masked, minimal confirmation is shown only after
 * sufficient verification and the link needs an explicit affirmative confirmation. Competing claims, duplicate files and weak
 * matches go to restricted review. Dispute, freeze and unlink produce downstream access revocations and a safe-channel
 * notification intent; corrections are reversible and history is kept.
 *
 * Pure: blind-index key, clock, ids and rate-limit state are supplied or held in memory.
 */
import { blindIndex, maskName, maskPhone } from "./blind-index.js";
import { meetsOperationAssurance, type IdentityAssuranceLevel } from "./assurance.js";
import { evaluateLinkingAuthorization } from "./resolution.js";
import { IdentifierRegistry } from "./identifiers.js";
import { IdentityError, toDate, type NowInput } from "./util.js";

export const CLAIM_METHODS = ["INVITATION", "VISIT_QR", "INVOICE_LINK", "RECEPTION_CODE", "PORTAL_REQUEST", "MANUAL_REVIEW"] as const;
export type ClaimMethod = (typeof CLAIM_METHODS)[number];
export const CLAIM_POLICY_VERSION = "claim-1";

export interface HistoricalRecordInput {
  sourceRowId: string;
  localNumber: string;
  nationalId?: string;
  mobile?: string;
  dob?: string;
  displayName?: string;
  /** True for records needing stronger proof (minors, sensitive services). */
  sensitive?: boolean;
  /** Number of attachments referencing this source row (reconciled, never activates anything). */
  attachmentCount?: number;
}

export interface AttachmentRef { attachmentId: string; sourceRowId: string }

export interface ImportedRecord {
  mappingRef: string;
  market: string;
  orgRef: string;
  localNumber: string;
  nidBlind: string | null;
  mobileBlind: string | null;
  dobBlind: string | null;
  maskedName: string | null;
  maskedPhone: string | null;
  sensitive: boolean;
  duplicateGroup: string | null;
}

export interface ImportReport {
  sourceRecords: number;
  imported: number;
  /** Rejected because the (org, local number) already exists or the row has no usable number. */
  rejectedRows: number;
  duplicateGroups: number;
  recordsInDuplicateGroups: number;
  sharedMobileRecords: number;
  orphanAttachments: number;
  attachmentsKept: number;
  /** Invariants of the import: always zero. */
  accountsActivated: 0;
  marketingAudiencesCreated: 0;
  personsLinked: 0;
}

export type ClaimStatus =
  | "RECEIVED"
  | "CONFIRMABLE"
  | "LINKED"
  | "UNDER_REVIEW"
  | "REJECTED"
  | "THROTTLED"
  | "NEEDS_ASSURANCE"
  | "WITHDRAWN"
  | "DISPUTED"
  | "FROZEN"
  | "UNLINKED";

export type ReviewReason = "COMPETING_CLAIM" | "DUPLICATE_FILES" | "WEAK_MATCH" | "SENSITIVE_RECORD_NEEDS_DOCUMENT" | "MANUAL_REQUEST";

export interface ClaimInput {
  claimId: string;
  /** Opaque ref of the claimant's account/person. */
  claimantPersonRef: string;
  claimantAssurance: IdentityAssuranceLevel;
  method: ClaimMethod;
  market: string;
  orgRef: string;
  /** Proof that the claimant holds the channel artefact (invitation, QR, link, code). Never counted as a knowledge factor. */
  possessionVerified: boolean;
  presented: { localNumber?: string; nationalId?: string; mobile?: string; dob?: string };
  /** Staff-verified identity document for sensitive records. */
  documentVerified?: boolean;
  now: NowInput;
}

/** The only thing a claimant ever sees on submit. Identical for existing, missing, throttled and rejected claims. */
export interface NeutralClaimResponse { received: true; claimId: string; message: "CLAIM_RECEIVED" }

export interface MaskedConfirmation { claimId: string; maskedName: string | null; maskedPhone: string | null; orgRef: string }

export interface RevocationOrder {
  linkRef: string;
  personRef: string;
  orgRef: string;
  /** Surfaces that must drop access derived from this link. */
  surfaces: readonly ["SESSIONS", "SHARES", "DOWNLOADS", "CACHES", "EXPORTS", "BACKGROUND_JOBS"];
  reason: string;
}

export interface SafeNotificationIntent {
  toPersonRef: string;
  /** Approved safe channels only; the body carries no health or identity detail. */
  channel: "APPROVED_SAFE_CHANNEL";
  template: "CLAIM_COMPETING" | "LINK_CONFIRMED" | "LINK_DISPUTED" | "LINK_FROZEN" | "LINK_REMOVED";
  containsPhi: false;
}

interface ClaimRow {
  claimId: string;
  input: ClaimInput;
  status: ClaimStatus;
  recordMappingRef: string | null;
  reviewReason?: ReviewReason;
  linkRef?: string;
  history: { at: string; status: ClaimStatus; note: string }[];
}

export interface ClaimEngineOptions {
  /** Secret blind-index key. */
  blindKey: string;
  newId: (prefix: string) => string;
  /** Max claims per claimant person within the window. */
  maxAttempts?: number;
  windowSeconds?: number;
}

const knowledgeFactors = (rec: ImportedRecord, p: ClaimInput["presented"], key: string) => {
  const hit = {
    nationalId: !!p.nationalId && !!rec.nidBlind && blindIndex(p.nationalId, key, "nid") === rec.nidBlind,
    dob: !!p.dob && !!rec.dobBlind && blindIndex(p.dob, key, "dob") === rec.dobBlind,
    mobile: !!p.mobile && !!rec.mobileBlind && blindIndex(p.mobile, key, "mobile") === rec.mobileBlind,
    localNumber: !!p.localNumber && p.localNumber === rec.localNumber,
  };
  return { ...hit, count: Number(hit.nationalId) + Number(hit.dob) + Number(hit.mobile) + Number(hit.localNumber) };
};

export class ClaimEngine {
  readonly records = new Map<string, ImportedRecord>();
  readonly claims = new Map<string, ClaimRow>();
  readonly notifications: SafeNotificationIntent[] = [];
  readonly revocations: RevocationOrder[] = [];
  readonly audit: { at: string; action: string; claimId?: string; refId?: string }[] = [];
  private readonly attempts = new Map<string, number[]>();

  constructor(private readonly ids: IdentifierRegistry, private readonly opt: ClaimEngineOptions) {}

  // ── import: local records only ───────────────────────────────────────────────────────────────────────────────
  importHistoricalRecords(market: string, orgRef: string, rows: readonly HistoricalRecordInput[], attachments: readonly AttachmentRef[] = []): ImportReport {
    const k = this.opt.blindKey;
    const report: ImportReport = {
      sourceRecords: rows.length, imported: 0, rejectedRows: 0, duplicateGroups: 0, recordsInDuplicateGroups: 0, sharedMobileRecords: 0,
      orphanAttachments: 0, attachmentsKept: 0, accountsActivated: 0, marketingAudiencesCreated: 0, personsLinked: 0,
    };
    const bySourceRow = new Set<string>();
    const importedInBatch: ImportedRecord[] = [];
    for (const row of rows) {
      if (!row.localNumber?.trim() || !row.sourceRowId?.trim() || this.ids.findLocalRecord(market, orgRef, row.localNumber)) {
        report.rejectedRows++;
        continue;
      }
      const map = this.ids.registerLocalRecord({ market, orgRef, localNumber: row.localNumber, origin: "IMPORT" });
      const rec: ImportedRecord = {
        mappingRef: map.mappingRef, market, orgRef, localNumber: row.localNumber,
        nidBlind: row.nationalId ? blindIndex(row.nationalId, k, "nid") : null,
        mobileBlind: row.mobile ? blindIndex(row.mobile, k, "mobile") : null,
        dobBlind: row.dob ? blindIndex(row.dob, k, "dob") : null,
        maskedName: maskName(row.displayName), maskedPhone: maskPhone(row.mobile),
        sensitive: !!row.sensitive, duplicateGroup: null,
      };
      this.records.set(rec.mappingRef, rec);
      importedInBatch.push(rec);
      bySourceRow.add(row.sourceRowId);
      report.imported++;
    }
    // Duplicate files: same national id inside the organization (kept, flagged, never merged automatically).
    const byNid = new Map<string, ImportedRecord[]>();
    const byMobile = new Map<string, number>();
    for (const rec of this.records.values()) {
      if (rec.orgRef !== orgRef || rec.market !== market) continue;
      if (rec.nidBlind) byNid.set(rec.nidBlind, [...(byNid.get(rec.nidBlind) ?? []), rec]);
      if (rec.mobileBlind) byMobile.set(rec.mobileBlind, (byMobile.get(rec.mobileBlind) ?? 0) + 1);
    }
    for (const [nid, group] of byNid) {
      if (group.length < 2) continue;
      const id = this.opt.newId("kxdg_");
      for (const rec of group) rec.duplicateGroup = id;
      void nid;
    }
    const groups = new Set<string>();
    for (const rec of importedInBatch) {
      if (rec.duplicateGroup) {
        groups.add(rec.duplicateGroup);
        report.recordsInDuplicateGroups++;
      }
      if (rec.mobileBlind && (byMobile.get(rec.mobileBlind) ?? 0) > 1) report.sharedMobileRecords++;
    }
    report.duplicateGroups = groups.size;
    for (const a of attachments) {
      if (bySourceRow.has(a.sourceRowId)) report.attachmentsKept++;
      else report.orphanAttachments++;
    }
    this.log("import", undefined, `${orgRef}:${report.imported}`);
    return report;
  }

  // ── submit / review / confirm ────────────────────────────────────────────────────────────────────────────────
  submitClaim(input: ClaimInput): NeutralClaimResponse {
    const neutral: NeutralClaimResponse = { received: true, claimId: input.claimId, message: "CLAIM_RECEIVED" };
    if (this.claims.has(input.claimId)) throw new IdentityError("CLAIM_ID_REUSED");
    const at = toDate(input.now).toISOString();
    const row: ClaimRow = { claimId: input.claimId, input, status: "RECEIVED", recordMappingRef: null, history: [] };
    this.claims.set(input.claimId, row);
    const set = (status: ClaimStatus, note: string, reason?: ReviewReason) => {
      row.status = status;
      if (reason) row.reviewReason = reason;
      row.history.push({ at, status, note });
    };

    if (this.throttled(input)) { set("THROTTLED", "rate_limit"); return neutral; }
    if (input.method === "MANUAL_REVIEW") { set("UNDER_REVIEW", "manual_request", "MANUAL_REQUEST"); return neutral; }

    const candidates = [...this.records.values()].filter((r) => r.market === input.market && r.orgRef === input.orgRef)
      .map((rec) => ({ rec, f: knowledgeFactors(rec, input.presented, this.opt.blindKey) }))
      .filter((c) => c.f.count > 0);
    const strong = candidates.filter((c) => c.f.nationalId || c.f.count >= 2);
    if (candidates.length === 0) { set("REJECTED", "no_candidate"); return neutral; }

    // Phone or name similarity alone never counts. Possession is required but is not a knowledge factor.
    const sufficient = strong.filter((c) => (c.f.nationalId || c.f.count >= 3 || (c.f.localNumber && (c.f.dob || c.f.mobile))) && input.possessionVerified);
    if (sufficient.length === 0) {
      // Some factors matched but not enough, or possession missing: restricted review for weak evidence, otherwise silent rejection.
      if (strong.length > 0) { row.recordMappingRef = strong[0]!.rec.mappingRef; set("UNDER_REVIEW", "weak_match", "WEAK_MATCH"); } else set("REJECTED", "insufficient_factors");
      return neutral;
    }
    if (sufficient.length > 1 || sufficient[0]!.rec.duplicateGroup) {
      row.recordMappingRef = sufficient[0]!.rec.mappingRef;
      set("UNDER_REVIEW", "duplicate_files", "DUPLICATE_FILES");
      return neutral;
    }
    const rec = sufficient[0]!.rec;
    row.recordMappingRef = rec.mappingRef;
    // Competing claims on the same record freeze both for restricted review and notify the current owner through a safe channel.
    const linked = this.ids.getLocalRecord(rec.mappingRef)?.personRef;
    const rivals = [...this.claims.values()].filter((c) => c.claimId !== input.claimId && c.recordMappingRef === rec.mappingRef &&
      c.input.claimantPersonRef !== input.claimantPersonRef && ["CONFIRMABLE", "UNDER_REVIEW", "LINKED"].includes(c.status));
    if ((linked && linked !== input.claimantPersonRef) || rivals.length > 0) {
      set("UNDER_REVIEW", "competing_claim", "COMPETING_CLAIM");
      for (const r of rivals) if (r.status === "CONFIRMABLE") { r.status = "UNDER_REVIEW"; r.reviewReason = "COMPETING_CLAIM"; r.history.push({ at, status: "UNDER_REVIEW", note: "competing_claim" }); }
      const owner = linked ?? rivals[0]?.input.claimantPersonRef;
      if (owner) this.notifications.push({ toPersonRef: owner, channel: "APPROVED_SAFE_CHANNEL", template: "CLAIM_COMPETING", containsPhi: false });
      return neutral;
    }
    if (rec.sensitive && !(input.documentVerified && sufficient[0]!.f.nationalId)) { set("UNDER_REVIEW", "sensitive_needs_document", "SENSITIVE_RECORD_NEEDS_DOCUMENT"); return neutral; }
    if (!meetsOperationAssurance(input.claimantAssurance, "link_historical_records")) { set("NEEDS_ASSURANCE", "assurance_below_ia3"); return neutral; }
    set("CONFIRMABLE", "sufficient_evidence");
    return neutral;
  }

  /** Minimal masked confirmation, only for the claimant and only once the claim is confirmable. */
  getConfirmation(claimId: string, claimantPersonRef: string): MaskedConfirmation | null {
    const row = this.claims.get(claimId);
    if (!row || row.status !== "CONFIRMABLE" || row.input.claimantPersonRef !== claimantPersonRef || !row.recordMappingRef) return null;
    const rec = this.records.get(row.recordMappingRef);
    if (!rec) return null;
    return { claimId, maskedName: rec.maskedName, maskedPhone: rec.maskedPhone, orgRef: rec.orgRef };
  }

  /** Link only after an explicit affirmative confirmation by the claimant. Never links on a rejection or a missing flag. */
  confirmLink(claimId: string, claimantPersonRef: string, affirmative: boolean, now: NowInput): { linked: boolean; linkRef?: string } {
    const row = this.claims.get(claimId);
    if (!row || row.input.claimantPersonRef !== claimantPersonRef || row.status !== "CONFIRMABLE" || !row.recordMappingRef) return { linked: false };
    const at = toDate(now).toISOString();
    if (affirmative !== true) {
      row.status = "WITHDRAWN";
      row.history.push({ at, status: "WITHDRAWN", note: "claimant_declined" });
      return { linked: false };
    }
    const decision = evaluateLinkingAuthorization({
      matchOutcome: "VERIFIED_EXISTING", assurance: row.input.claimantAssurance, linkingAuthorized: true, centralMatchingPermitted: true,
    });
    if (!decision.mayCreateProviderPatientLink) {
      row.status = "NEEDS_ASSURANCE";
      row.history.push({ at, status: "NEEDS_ASSURANCE", note: decision.blockers.join(",") });
      return { linked: false };
    }
    this.ids.linkLocalRecord(row.recordMappingRef, claimantPersonRef, 0.95, now);
    row.status = "LINKED";
    row.linkRef = row.recordMappingRef;
    row.history.push({ at, status: "LINKED", note: "affirmed" });
    this.notifications.push({ toPersonRef: claimantPersonRef, channel: "APPROVED_SAFE_CHANNEL", template: "LINK_CONFIRMED", containsPhi: false });
    this.log("link", claimId, row.recordMappingRef, at);
    return { linked: true, linkRef: row.recordMappingRef };
  }

  /** Restricted review: maker-checker (two different reviewers) decides. Approval makes the claim confirmable, never auto-linked. */
  resolveReview(claimId: string, makerRef: string, checkerRef: string, approve: boolean, now: NowInput): ClaimStatus {
    const row = this.claims.get(claimId);
    if (!row || row.status !== "UNDER_REVIEW") throw new IdentityError("NOT_UNDER_REVIEW");
    if (!makerRef || !checkerRef || makerRef === checkerRef) throw new IdentityError("TWO_DISTINCT_REVIEWERS_REQUIRED");
    const at = toDate(now).toISOString();
    if (approve && row.recordMappingRef && row.reviewReason !== "COMPETING_CLAIM") {
      row.status = meetsOperationAssurance(row.input.claimantAssurance, "link_historical_records") ? "CONFIRMABLE" : "NEEDS_ASSURANCE";
    } else row.status = "REJECTED";
    row.history.push({ at, status: row.status, note: approve ? "review_approved" : "review_rejected" });
    this.log("review", claimId, row.status, at);
    return row.status;
  }

  // ── dispute, freeze, unlink (reversible, downstream revocation) ──────────────────────────────────────────────
  dispute(claimId: string, now: NowInput): RevocationOrder {
    return this.restrict(claimId, "DISPUTED", "LINK_DISPUTED", now);
  }
  freeze(claimId: string, now: NowInput): RevocationOrder {
    return this.restrict(claimId, "FROZEN", "LINK_FROZEN", now);
  }
  unlink(claimId: string, now: NowInput): RevocationOrder {
    const order = this.restrict(claimId, "UNLINKED", "LINK_REMOVED", now);
    this.ids.unlinkLocalRecord(order.linkRef, now);
    return order;
  }
  /** Reversible correction: a frozen or disputed link is restored by a two-person decision; an unlinked record returns to the claim queue. */
  restore(claimId: string, makerRef: string, checkerRef: string, now: NowInput): ClaimStatus {
    const row = this.claims.get(claimId);
    if (!row || !["FROZEN", "DISPUTED", "UNLINKED"].includes(row.status) || !row.linkRef) throw new IdentityError("NOT_RESTORABLE");
    if (!makerRef || !checkerRef || makerRef === checkerRef) throw new IdentityError("TWO_DISTINCT_REVIEWERS_REQUIRED");
    const was = row.status;
    if (was === "UNLINKED") this.ids.linkLocalRecord(row.linkRef, row.input.claimantPersonRef, 0.95, now);
    row.status = "LINKED";
    row.history.push({ at: toDate(now).toISOString(), status: "LINKED", note: `restored_from_${was.toLowerCase()}` });
    return row.status;
  }

  private restrict(claimId: string, status: "DISPUTED" | "FROZEN" | "UNLINKED", template: SafeNotificationIntent["template"], now: NowInput): RevocationOrder {
    const row = this.claims.get(claimId);
    if (!row || !row.linkRef || !["LINKED", "DISPUTED", "FROZEN"].includes(row.status)) throw new IdentityError("NO_ACTIVE_LINK");
    row.status = status;
    row.history.push({ at: toDate(now).toISOString(), status, note: status.toLowerCase() });
    const order: RevocationOrder = {
      linkRef: row.linkRef, personRef: row.input.claimantPersonRef, orgRef: row.input.orgRef,
      surfaces: ["SESSIONS", "SHARES", "DOWNLOADS", "CACHES", "EXPORTS", "BACKGROUND_JOBS"], reason: status,
    };
    this.revocations.push(order);
    this.notifications.push({ toPersonRef: row.input.claimantPersonRef, channel: "APPROVED_SAFE_CHANNEL", template, containsPhi: false });
    this.log(status.toLowerCase(), claimId, row.linkRef, toDate(now).toISOString());
    return order;
  }

  private throttled(input: ClaimInput): boolean {
    const max = this.opt.maxAttempts ?? 5;
    const win = (this.opt.windowSeconds ?? 3600) * 1000;
    const t = toDate(input.now).getTime();
    const list = (this.attempts.get(input.claimantPersonRef) ?? []).filter((x) => t - x < win);
    list.push(t);
    this.attempts.set(input.claimantPersonRef, list);
    return list.length > max;
  }

  private log(action: string, claimId: string | undefined, refId: string, at = ""): void {
    this.audit.push({ at, action, claimId, refId });
  }

  /** Counts for before/after reconciliation. */
  counts() {
    const by: Record<string, number> = {};
    for (const c of this.claims.values()) by[c.status] = (by[c.status] ?? 0) + 1;
    return { records: this.records.size, claims: this.claims.size, byStatus: by };
  }
}

