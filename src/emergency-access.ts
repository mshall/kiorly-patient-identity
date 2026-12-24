/*
 * Governed emergency access (S16: "governed emergency access where approved").
 *
 * OFF unless a policy marked `approved` is supplied: the default policy refuses every request. Where approved it is the
 * narrowest thing that can work in an emergency:
 *  - only qualified clinical roles (reception, billing and administration roles can never use it, whatever a policy says);
 *  - a short minimum-necessary scope (allergies, medications, active conditions, blood type, emergency contacts, alerts),
 *    never the full record, notes, images or financial data;
 *  - one person, one requester, a stated reason code and note, a hard time limit that expires on its own;
 *  - every request, use and refusal lands in the access history (basis EMERGENCY), the person gets an intent for a safe
 *    channel notice (no clinical or identity detail), and an independent reviewer must judge it afterwards; a late review is
 *    reported and an unjustified one is an incident.
 * Emergency access never changes who the person is and never grants more than its scope. Whether and where to approve it is a
 * clinical, legal and founder decision: this module only makes the approved shape enforceable.
 *
 * Pure and in-memory.
 */
import { AccessHistoryLog } from "./access-history.js";
import { HashChain, type Chained } from "./audit-chain.js";
import { isKupid } from "./kupid.js";
import { IdentityError, toDate, type NowInput } from "./util.js";

export const EMERGENCY_SCOPES = ["ALLERGIES", "MEDICATIONS", "ACTIVE_CONDITIONS", "BLOOD_TYPE", "EMERGENCY_CONTACTS", "ALERTS"] as const;
export type EmergencyScope = (typeof EMERGENCY_SCOPES)[number];
export const EMERGENCY_REASONS = ["LIFE_THREAT", "UNCONSCIOUS_NO_CONSENT", "TIME_CRITICAL_TREATMENT"] as const;
export type EmergencyReason = (typeof EMERGENCY_REASONS)[number];
/** Hard ceiling no policy can raise: 4 hours. */
export const EMERGENCY_HARD_MAX_SECONDS = 4 * 3600;
/** Roles that can never hold emergency access, whatever the policy lists. */
export const NEVER_EMERGENCY_ROLES: readonly string[] = ["RECEPTION", "BILLING", "ADMIN", "MARKETING", "SUPPORT"];

export interface EmergencyAccessPolicy {
  /** Must be true, set by the governed approval path, for any request to succeed. */
  approved: boolean;
  policyRef: string;
  maxDurationSeconds: number;
  allowedScopes: readonly EmergencyScope[];
  allowedRoles: readonly string[];
  /** How long after the request an independent review may wait before it is reported as overdue. */
  reviewWithinSeconds: number;
}

export const EMERGENCY_DEFAULT_POLICY: EmergencyAccessPolicy = {
  approved: false, policyRef: "none", maxDurationSeconds: 3600, allowedScopes: EMERGENCY_SCOPES, allowedRoles: ["CLINICIAN", "EMERGENCY_STAFF"], reviewWithinSeconds: 24 * 3600,
};

export interface EmergencyRequest {
  requestId: string;
  personRef: string;
  requesterRef: string;
  requesterRole: string;
  orgRef: string;
  facilityRef?: string;
  reason: EmergencyReason;
  /** Free text kept out of the person's notice; required so the reviewer can judge it. */
  note: string;
  scopes: readonly EmergencyScope[];
  durationSeconds: number;
  now: NowInput;
}

export interface EmergencyGrant {
  requestId: string;
  personRef: string;
  requesterRef: string;
  orgRef: string;
  scopes: readonly EmergencyScope[];
  startsAt: string;
  expiresAt: string;
  endedAt?: string;
  reviewDueAt: string;
  review?: { reviewerRef: string; outcome: "JUSTIFIED" | "NOT_JUSTIFIED"; note: string; at: string };
}

export interface EmergencyNoticeIntent { toPersonRef: string; channel: "APPROVED_SAFE_CHANNEL"; template: "EMERGENCY_ACCESS_USED"; containsPhi: false }
export type EmergencyCheckCode = "OK" | "UNKNOWN_REQUEST" | "NOT_REQUESTER" | "EXPIRED" | "ENDED" | "SCOPE_NOT_GRANTED";

type Entry = { requestId: string; at: string; actorRef: string; action: string; note?: string };
const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export class EmergencyAccessGovernor {
  private readonly chain = new HashChain<Entry>();
  private readonly grants = new Map<string, EmergencyGrant>();
  private uses = 0;
  readonly notices: EmergencyNoticeIntent[] = [];
  readonly incidents: { requestId: string; reviewerRef: string; at: string }[] = [];

  constructor(private readonly policy: EmergencyAccessPolicy = EMERGENCY_DEFAULT_POLICY, private readonly history?: AccessHistoryLog) {}

  request(r: EmergencyRequest): EmergencyGrant {
    const deny = (code: string): never => {
      this.deniedEntry(r, code);
      throw new IdentityError(code);
    };
    if (!isKupid(r.personRef)) throw new IdentityError("INVALID_PERSON_REF");
    if (this.grants.has(r.requestId) || !nonBlank(r.requestId)) throw new IdentityError("REQUEST_ID_INVALID_OR_REUSED");
    if (!this.policy.approved) return deny("EMERGENCY_ACCESS_NOT_APPROVED");
    if (NEVER_EMERGENCY_ROLES.includes(r.requesterRole.toUpperCase()) || !this.policy.allowedRoles.includes(r.requesterRole)) return deny("ROLE_NOT_ALLOWED");
    if (!EMERGENCY_REASONS.includes(r.reason)) return deny("REASON_NOT_RECOGNISED");
    if (!nonBlank(r.note) || !nonBlank(r.requesterRef) || !nonBlank(r.orgRef)) return deny("EMERGENCY_REQUEST_INCOMPLETE");
    if (!r.scopes.length || r.scopes.some((s) => !EMERGENCY_SCOPES.includes(s) || !this.policy.allowedScopes.includes(s))) return deny("SCOPE_NOT_ALLOWED");
    const cap = Math.min(this.policy.maxDurationSeconds, EMERGENCY_HARD_MAX_SECONDS);
    if (!(r.durationSeconds > 0) || r.durationSeconds > cap) return deny("DURATION_NOT_ALLOWED");
    const start = toDate(r.now);
    const g: EmergencyGrant = {
      requestId: r.requestId, personRef: r.personRef, requesterRef: r.requesterRef, orgRef: r.orgRef, scopes: [...r.scopes],
      startsAt: start.toISOString(), expiresAt: new Date(start.getTime() + r.durationSeconds * 1000).toISOString(),
      reviewDueAt: new Date(start.getTime() + this.policy.reviewWithinSeconds * 1000).toISOString(),
    };
    this.grants.set(g.requestId, g);
    this.chain.append({ requestId: g.requestId, at: g.startsAt, actorRef: r.requesterRef, action: "GRANTED", note: `${r.reason};${this.policy.policyRef}` });
    this.notices.push({ toPersonRef: r.personRef, channel: "APPROVED_SAFE_CHANNEL", template: "EMERGENCY_ACCESS_USED", containsPhi: false });
    return structuredClone(g);
  }

  /** One read inside a grant. Allowed only for the requester, inside the window, inside the scope; every outcome is logged. */
  use(requestId: string, actorRef: string, scope: EmergencyScope, resourceKind: string, now: NowInput): { allowed: boolean; code: EmergencyCheckCode } {
    const g = this.grants.get(requestId);
    const at = toDate(now).toISOString();
    let code: EmergencyCheckCode = "OK";
    if (!g) code = "UNKNOWN_REQUEST";
    else if (g.requesterRef !== actorRef) code = "NOT_REQUESTER";
    else if (g.endedAt && at >= g.endedAt) code = "ENDED";
    else if (at >= g.expiresAt) code = "EXPIRED";
    else if (!g.scopes.includes(scope)) code = "SCOPE_NOT_GRANTED";
    if (g && this.history) {
      const rec = { accessId: `${requestId}:u${++this.uses}`, personRef: g.personRef, actorRef, actorRole: "EMERGENCY_REQUESTER", orgRef: g.orgRef, purpose: "EMERGENCY_CARE", channel: "VIEW" as const, resourceKind, at };
      this.history.record(code === "OK" ? { ...rec, outcome: "ALLOWED", basis: "EMERGENCY", basisRef: requestId } : { ...rec, outcome: "DENIED", denialCode: code });
    }
    this.chain.append({ requestId, at, actorRef, action: code === "OK" ? "USED" : `REFUSED_${code}`, note: scope });
    return { allowed: code === "OK", code };
  }

  /** The clinician ends access early (patient stabilised). */
  end(requestId: string, byRef: string, now: NowInput): void {
    const g = this.mustGet(requestId);
    if (g.endedAt) throw new IdentityError("ALREADY_ENDED");
    g.endedAt = toDate(now).toISOString();
    this.chain.append({ requestId, at: g.endedAt, actorRef: byRef, action: "ENDED" });
  }

  /** Independent review. The reviewer cannot be the requester; an unjustified access is an incident. */
  review(requestId: string, reviewerRef: string, outcome: "JUSTIFIED" | "NOT_JUSTIFIED", note: string, now: NowInput): EmergencyGrant {
    const g = this.mustGet(requestId);
    if (!nonBlank(reviewerRef) || reviewerRef === g.requesterRef) throw new IdentityError("INDEPENDENT_REVIEWER_REQUIRED");
    if (!nonBlank(note)) throw new IdentityError("REVIEW_NOTE_REQUIRED");
    if (g.review) throw new IdentityError("ALREADY_REVIEWED");
    const at = toDate(now).toISOString();
    g.review = { reviewerRef, outcome, note, at };
    this.chain.append({ requestId, at, actorRef: reviewerRef, action: `REVIEW_${outcome}`, note });
    if (outcome === "NOT_JUSTIFIED") this.incidents.push({ requestId, reviewerRef, at });
    return structuredClone(g);
  }

  /** Grants whose independent review is past due. A late review is a finding, not a silent pass. */
  overdueReviews(now: NowInput): string[] {
    const at = toDate(now).toISOString();
    return [...this.grants.values()].filter((g) => !g.review && g.reviewDueAt <= at).map((g) => g.requestId);
  }

  get(requestId: string): EmergencyGrant {
    return structuredClone(this.mustGet(requestId));
  }

  trail(requestId?: string): readonly Chained<Entry>[] {
    return requestId ? this.chain.entries().filter((e) => e.requestId === requestId) : this.chain.entries();
  }

  verify(): { ok: boolean; brokenAt: number | null } {
    return this.chain.verify();
  }

  private mustGet(requestId: string): EmergencyGrant {
    const g = this.grants.get(requestId);
    if (!g) throw new IdentityError("UNKNOWN_REQUEST");
    return g;
  }

  private deniedEntry(r: EmergencyRequest, code: string): void {
    const at = toDate(r.now).toISOString();
    this.chain.append({ requestId: r.requestId, at, actorRef: r.requesterRef, action: `REFUSED_${code}` });
    if (this.history && isKupid(r.personRef) && nonBlank(r.requesterRef) && nonBlank(r.orgRef) && nonBlank(r.requesterRole)) {
      this.history.record({
        accessId: `${r.requestId}:req${++this.uses}`, personRef: r.personRef, actorRef: r.requesterRef, actorRole: r.requesterRole, orgRef: r.orgRef, purpose: "EMERGENCY_CARE",
        channel: "VIEW", resourceKind: "EMERGENCY_REQUEST", outcome: "DENIED", denialCode: code, at,
      });
    }
  }
}
