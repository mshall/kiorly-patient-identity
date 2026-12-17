/*
 * Recovery and exceptions (PASSPORT_SCALE_01 section 21).
 *
 * Trusted device management, lost-device logout, account freeze, alternate verification, a cooling period after any
 * contact change (so a SIM swap or a contact reset cannot take an account over), suspicious-event notices, restricted
 * manual escalation, and revalidation of shares after recovery or an unmerge. There is no automatic family inheritance:
 * a deceased-account request only opens a restricted manual case. Local assisted care is never blocked by a frozen account.
 *
 * Pure: clock and ids are supplied by the caller.
 */
import { assuranceRank, type IdentityAssuranceLevel } from "./assurance.js";
import { IdentityError, toDate, type NowInput } from "./util.js";

export const RECOVERY_POLICY_VERSION = "recovery-1";
/** After a contact change nothing new can be shared or granted for this long, and the old contact is told. */
export const CONTACT_CHANGE_COOLING_SECONDS = 72 * 3600;
export const MIN_RECOVERY_ASSURANCE: IdentityAssuranceLevel = "IA3";

export interface TrustedDevice { deviceRef: string; label: string; trustedAt: string; revokedAt?: string }

export type RecoveryCaseKind =
  | "CHANGED_PHONE"
  | "REASSIGNED_SIM"
  | "INACCESSIBLE_EMAIL"
  | "SHARED_CONTACT"
  | "DUPLICATE_ACCOUNT"
  | "WRONG_LINKAGE"
  | "NAME_CHANGE"
  | "RELOCATION"
  | "AGE_TRANSITION"
  | "CONTESTED_REPRESENTATION"
  | "DECEASED_REQUEST";

export type RecoveryStatus = "OPEN" | "COOLING" | "COMPLETED" | "ESCALATED" | "DENIED";

export interface RecoveryCase {
  caseId: string;
  accountRef: string;
  kind: RecoveryCaseKind;
  status: RecoveryStatus;
  openedAt: string;
  coolingEndsAt?: string;
  restricted: boolean;
  newContactBlind?: string;
  notes: string[];
}

export interface SecurityNotice {
  toAccountRef: string;
  template: "NEW_DEVICE" | "CONTACT_CHANGE_STARTED" | "RECOVERY_COMPLETED" | "ACCOUNT_FROZEN" | "DEVICE_REVOKED" | "SUSPICIOUS_EVENT";
  /** Sent to the OLD verified contact too, never only to the new one. */
  includeOldContact: boolean;
  containsPhi: false;
}

export interface GrantRef { grantRef: string; personRef: string; recipientRef: string }

export interface AccountSecurityState {
  accountRef: string;
  frozen: boolean;
  frozenAt?: string;
  devices: TrustedDevice[];
  /** Instant until which new shares, grants, exports and contact changes are refused. */
  coolingUntil?: string;
  activeSessions: Set<string>;
}

export class RecoveryService {
  private readonly accounts = new Map<string, AccountSecurityState>();
  readonly cases = new Map<string, RecoveryCase>();
  readonly notices: SecurityNotice[] = [];
  readonly audit: { at: string; action: string; accountRef: string; caseId?: string }[] = [];
  readonly revalidationQueue: GrantRef[] = [];

  state(accountRef: string): AccountSecurityState {
    let s = this.accounts.get(accountRef);
    if (!s) {
      s = { accountRef, frozen: false, devices: [], activeSessions: new Set() };
      this.accounts.set(accountRef, s);
    }
    return s;
  }

  // ── trusted devices and sessions ─────────────────────────────────────────────────────────────────────────────
  openSession(accountRef: string, sessionRef: string, deviceRef: string, now: NowInput): void {
    const s = this.state(accountRef);
    if (s.frozen) throw new IdentityError("ACCOUNT_FROZEN");
    const d = s.devices.find((x) => x.deviceRef === deviceRef && !x.revokedAt);
    s.activeSessions.add(`${deviceRef}\u0000${sessionRef}`);
    if (!d) this.notices.push({ toAccountRef: accountRef, template: "NEW_DEVICE", includeOldContact: false, containsPhi: false });
    void now;
  }

  trustDevice(accountRef: string, deviceRef: string, label: string, now: NowInput): TrustedDevice {
    const s = this.state(accountRef);
    if (s.frozen) throw new IdentityError("ACCOUNT_FROZEN");
    this.assertNotCooling(s, now);
    const d: TrustedDevice = { deviceRef, label, trustedAt: toDate(now).toISOString() };
    s.devices.push(d);
    return d;
  }

  /** Lost device: the device is revoked and every session on it ends at once. Returns the sessions that were closed. */
  revokeDevice(accountRef: string, deviceRef: string, now: NowInput): string[] {
    const s = this.state(accountRef);
    const d = s.devices.find((x) => x.deviceRef === deviceRef && !x.revokedAt);
    if (d) d.revokedAt = toDate(now).toISOString();
    const closed = [...s.activeSessions].filter((k) => k.startsWith(`${deviceRef}\u0000`));
    for (const k of closed) s.activeSessions.delete(k);
    this.notices.push({ toAccountRef: accountRef, template: "DEVICE_REVOKED", includeOldContact: false, containsPhi: false });
    this.log("device_revoked", accountRef, now);
    return closed.map((k) => k.split("\u0000")[1]!);
  }

  // ── freeze ───────────────────────────────────────────────────────────────────────────────────────────────────
  freezeAccount(accountRef: string, now: NowInput): string[] {
    const s = this.state(accountRef);
    s.frozen = true;
    s.frozenAt = toDate(now).toISOString();
    const ended = [...s.activeSessions].map((k) => k.split("\u0000")[1]!);
    s.activeSessions.clear();
    this.notices.push({ toAccountRef: accountRef, template: "ACCOUNT_FROZEN", includeOldContact: true, containsPhi: false });
    this.log("frozen", accountRef, now);
    return ended;
  }

  /** Unfreezing needs a completed recovery case (alternate verification) and is blocked while a cooling period runs. */
  unfreezeAccount(accountRef: string, caseId: string, now: NowInput): void {
    const s = this.state(accountRef);
    const c = this.cases.get(caseId);
    if (!c || c.accountRef !== accountRef || c.status !== "COMPLETED") throw new IdentityError("COMPLETED_RECOVERY_REQUIRED");
    this.assertNotCooling(s, now);
    s.frozen = false;
    delete s.frozenAt;
    this.log("unfrozen", accountRef, now, caseId);
  }

  // ── recovery cases ───────────────────────────────────────────────────────────────────────────────────────────
  openCase(input: { caseId: string; accountRef: string; kind: RecoveryCaseKind; now: NowInput }): RecoveryCase {
    if (this.cases.has(input.caseId)) throw new IdentityError("CASE_ID_REUSED");
    const restricted = input.kind === "DECEASED_REQUEST" || input.kind === "CONTESTED_REPRESENTATION" || input.kind === "WRONG_LINKAGE";
    const c: RecoveryCase = {
      caseId: input.caseId, accountRef: input.accountRef, kind: input.kind, status: restricted ? "ESCALATED" : "OPEN",
      openedAt: toDate(input.now).toISOString(), restricted, notes: [],
    };
    // No automatic family inheritance: a deceased request never transfers access, it only opens a restricted manual case.
    if (input.kind === "DECEASED_REQUEST") c.notes.push("no_automatic_inheritance");
    this.cases.set(c.caseId, c);
    this.log("case_opened", input.accountRef, input.now, c.caseId);
    return c;
  }

  /**
   * Alternate verification: needs assurance at or above IA3 from evidence other than the contact being replaced. A contact
   * reset then starts a cooling period instead of taking effect at once.
   */
  completeVerification(caseId: string, evidenceAssurance: IdentityAssuranceLevel, evidenceIsIndependentOfContact: boolean, newContactBlind: string | null, now: NowInput): RecoveryCase {
    const c = this.cases.get(caseId);
    if (!c) throw new IdentityError("CASE_NOT_FOUND");
    if (c.restricted || c.status === "ESCALATED") throw new IdentityError("RESTRICTED_CASE_MANUAL_ONLY");
    if (!evidenceIsIndependentOfContact || assuranceRank(evidenceAssurance) < assuranceRank(MIN_RECOVERY_ASSURANCE)) {
      c.status = "DENIED";
      c.notes.push("alternate_verification_insufficient");
      return c;
    }
    const at = toDate(now);
    if (newContactBlind) {
      const s = this.state(c.accountRef);
      const ends = new Date(at.getTime() + CONTACT_CHANGE_COOLING_SECONDS * 1000).toISOString();
      c.status = "COOLING";
      c.coolingEndsAt = ends;
      c.newContactBlind = newContactBlind;
      s.coolingUntil = ends;
      this.notices.push({ toAccountRef: c.accountRef, template: "CONTACT_CHANGE_STARTED", includeOldContact: true, containsPhi: false });
      this.log("cooling_started", c.accountRef, now, caseId);
      return c;
    }
    c.status = "COMPLETED";
    this.finishRecovery(c, now);
    return c;
  }

  /** Called when the cooling period has elapsed and the owner (via the old contact or a trusted device) did not cancel. */
  finishCooling(caseId: string, now: NowInput): RecoveryCase {
    const c = this.cases.get(caseId);
    if (!c || c.status !== "COOLING" || !c.coolingEndsAt) throw new IdentityError("NOT_COOLING");
    if (toDate(now).toISOString() < c.coolingEndsAt) throw new IdentityError("COOLING_NOT_ELAPSED");
    const s = this.state(c.accountRef);
    delete s.coolingUntil;
    c.status = "COMPLETED";
    this.finishRecovery(c, now);
    return c;
  }

  /** The owner can stop a pending contact reset from the old contact or any trusted device. */
  cancelCooling(caseId: string, now: NowInput): RecoveryCase {
    const c = this.cases.get(caseId);
    if (!c || c.status !== "COOLING") throw new IdentityError("NOT_COOLING");
    const s = this.state(c.accountRef);
    delete s.coolingUntil;
    c.status = "DENIED";
    c.notes.push("cancelled_by_owner");
    this.log("cooling_cancelled", c.accountRef, now, caseId);
    return c;
  }

  /** Manual escalation: restricted case resolved by two distinct reviewers; still never grants inheritance. */
  resolveEscalated(caseId: string, makerRef: string, checkerRef: string, approve: boolean, now: NowInput): RecoveryCase {
    const c = this.cases.get(caseId);
    if (!c || c.status !== "ESCALATED") throw new IdentityError("NOT_ESCALATED");
    if (!makerRef || !checkerRef || makerRef === checkerRef) throw new IdentityError("TWO_DISTINCT_REVIEWERS_REQUIRED");
    c.status = approve && c.kind !== "DECEASED_REQUEST" ? "COMPLETED" : "DENIED";
    c.notes.push(c.kind === "DECEASED_REQUEST" ? "closed_without_transfer" : approve ? "approved" : "denied");
    if (c.status === "COMPLETED") this.finishRecovery(c, now);
    this.log("escalation_resolved", c.accountRef, now, caseId);
    return c;
  }

  /** New shares, grants and exports are refused during a cooling period. */
  assertMayShare(accountRef: string, now: NowInput): void {
    const s = this.state(accountRef);
    if (s.frozen) throw new IdentityError("ACCOUNT_FROZEN");
    this.assertNotCooling(s, now);
  }

  /** Local assisted care is independent of account state. */
  assistedCareAllowed(_accountRef: string): true {
    return true;
  }

  /** A contact reused by another account (recycled number) is flagged, never trusted for recovery on its own. */
  contactReassignmentSuspected(contactBlind: string, boundToAccounts: readonly string[]): boolean {
    return boundToAccounts.length > 1 && contactBlind.length > 0;
  }

  /** After recovery or an unmerge every active share of the person is queued for revalidation instead of staying silently valid. */
  queueRevalidation(grants: readonly GrantRef[]): number {
    this.revalidationQueue.push(...grants);
    return grants.length;
  }

  private finishRecovery(c: RecoveryCase, now: NowInput): void {
    this.notices.push({ toAccountRef: c.accountRef, template: "RECOVERY_COMPLETED", includeOldContact: true, containsPhi: false });
    this.log("recovery_completed", c.accountRef, now, c.caseId);
  }

  private assertNotCooling(s: AccountSecurityState, now: NowInput): void {
    if (s.coolingUntil && toDate(now).toISOString() < s.coolingUntil) throw new IdentityError("CONTACT_CHANGE_COOLING");
  }

  private log(action: string, accountRef: string, now: NowInput, caseId?: string): void {
    this.audit.push({ at: toDate(now).toISOString(), action, accountRef, caseId });
  }
}
