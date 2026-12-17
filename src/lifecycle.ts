/*
 * Patient lifecycle (PASSPORT_SCALE_01 section 02).
 *
 * Independent dimensions, each with its own allowed transitions. A person can be an active portal user with the
 * marketplace declined, have a verified contact with no identity proof, or have a revoked provider link while the
 * account stays active. Every transition records time, actor, source, reason, policy version and may be reversed by a
 * compensating entry (history is append-only). Closing an account never erases institutional history and
 * reactivation never restores marketing consent.
 *
 * Pure: the caller supplies the clock and ids. No I/O.
 */
import type { IdentityAssuranceLevel } from "./assurance.js";
import { IdentityError, toDate, type NowInput } from "./util.js";

export const LIFECYCLE_POLICY_VERSION = "lifecycle-1";

export const LIFECYCLE_DIMENSIONS = [
  "localRegistration",
  "invitation",
  "registration",
  "contact",
  "account",
  "providerLinkage",
  "portal",
  "vault",
  "marketplace",
  "engagement",
] as const;
export type LifecycleDimension = (typeof LIFECYCLE_DIMENSIONS)[number];

export interface LifecycleStates {
  localRegistration: "NONE" | "REGISTERED" | "IMPORTED";
  invitation: "NONE" | "ISSUED" | "DECLINED" | "EXPIRED" | "ACCEPTED";
  registration: "NOT_STARTED" | "STARTED" | "COMPLETED" | "ABANDONED";
  contact: "UNVERIFIED" | "VERIFIED" | "CHANGED";
  account: "NONE" | "ACTIVATED" | "FROZEN" | "CLOSED";
  providerLinkage: "NONE" | "PENDING" | "LINKED" | "DISPUTED" | "REVOKED";
  portal: "UNUSED" | "ACTIVE";
  vault: "UNUSED" | "ACTIVE";
  marketplace: "NOT_OFFERED" | "DECLINED" | "OPTED_IN" | "ACTIVE" | "PAUSED" | "WITHDRAWN";
  engagement: "NONE" | "FIRST_BOOKING" | "REPEAT" | "DORMANT";
}

export interface LifecycleRecord {
  /** Opaque person id (KUPID) or, before linking, the local record handle. */
  subjectRef: string;
  states: LifecycleStates;
  /** Identity assurance is its own dimension and is never implied by contact verification. */
  assurance: IdentityAssuranceLevel;
  /** Set when an account is closed: institutional history stays; marketing consent is never restored on reactivation. */
  institutionalHistoryRetained: boolean;
  marketingConsent: boolean;
  history: LifecycleEntry[];
}

export interface LifecycleEntry {
  entryId: string;
  dimension: LifecycleDimension;
  from: string;
  to: string;
  at: string;
  actorRef: string;
  source: string;
  reason: string;
  policyVersion: string;
  /** Present on a compensating entry: the entry it reverses. */
  reversalOf?: string;
}

export const INITIAL_LIFECYCLE_STATES: LifecycleStates = {
  localRegistration: "NONE",
  invitation: "NONE",
  registration: "NOT_STARTED",
  contact: "UNVERIFIED",
  account: "NONE",
  providerLinkage: "NONE",
  portal: "UNUSED",
  vault: "UNUSED",
  marketplace: "NOT_OFFERED",
  engagement: "NONE",
};

type Table = { [D in LifecycleDimension]: Record<string, readonly string[]> };

/** Allowed transitions per dimension. Anything not listed is refused. */
export const ALLOWED_TRANSITIONS: Table = {
  localRegistration: { NONE: ["REGISTERED", "IMPORTED"], REGISTERED: [], IMPORTED: [] },
  invitation: {
    NONE: ["ISSUED"],
    ISSUED: ["ACCEPTED", "DECLINED", "EXPIRED"],
    DECLINED: ["ISSUED"],
    EXPIRED: ["ISSUED"],
    ACCEPTED: [],
  },
  registration: { NOT_STARTED: ["STARTED"], STARTED: ["COMPLETED", "ABANDONED"], ABANDONED: ["STARTED"], COMPLETED: [] },
  contact: { UNVERIFIED: ["VERIFIED"], VERIFIED: ["CHANGED"], CHANGED: ["VERIFIED"] },
  account: {
    NONE: ["ACTIVATED"],
    ACTIVATED: ["FROZEN", "CLOSED"],
    FROZEN: ["ACTIVATED", "CLOSED"],
    CLOSED: ["ACTIVATED"],
  },
  providerLinkage: {
    NONE: ["PENDING"],
    PENDING: ["LINKED", "REVOKED"],
    LINKED: ["DISPUTED", "REVOKED"],
    DISPUTED: ["LINKED", "REVOKED"],
    REVOKED: ["PENDING"],
  },
  portal: { UNUSED: ["ACTIVE"], ACTIVE: ["UNUSED"] },
  vault: { UNUSED: ["ACTIVE"], ACTIVE: ["UNUSED"] },
  marketplace: {
    NOT_OFFERED: ["DECLINED", "OPTED_IN"],
    DECLINED: ["OPTED_IN"],
    OPTED_IN: ["ACTIVE", "WITHDRAWN"],
    ACTIVE: ["PAUSED", "WITHDRAWN"],
    PAUSED: ["ACTIVE", "WITHDRAWN"],
    WITHDRAWN: ["OPTED_IN"],
  },
  engagement: { NONE: ["FIRST_BOOKING"], FIRST_BOOKING: ["REPEAT", "DORMANT"], REPEAT: ["DORMANT"], DORMANT: ["REPEAT"] },
};

export interface TransitionContext {
  entryId: string;
  now: NowInput;
  actorRef: string;
  source: string;
  reason: string;
}

export function newLifecycle(subjectRef: string): LifecycleRecord {
  if (!subjectRef) throw new IdentityError("SUBJECT_REQUIRED");
  return {
    subjectRef,
    states: { ...INITIAL_LIFECYCLE_STATES },
    assurance: "IA0",
    institutionalHistoryRetained: true,
    marketingConsent: false,
    history: [],
  };
}

/** Cross-dimension rules. Dimensions are independent except where one is impossible without another. */
function crossChecks(rec: LifecycleRecord, dim: LifecycleDimension, to: string): void {
  const s = rec.states;
  if ((dim === "portal" || dim === "vault") && to === "ACTIVE" && s.account !== "ACTIVATED") throw new IdentityError("ACCOUNT_NOT_ACTIVE");
  if (dim === "marketplace" && (to === "OPTED_IN" || to === "ACTIVE") && s.account !== "ACTIVATED") throw new IdentityError("ACCOUNT_NOT_ACTIVE");
  if (dim === "account" && to === "ACTIVATED" && s.registration !== "COMPLETED" && s.account === "NONE") throw new IdentityError("REGISTRATION_NOT_COMPLETED");
  if (dim === "engagement" && s.account !== "ACTIVATED" && s.account !== "FROZEN") throw new IdentityError("ACCOUNT_NOT_ACTIVE");
  if (dim === "providerLinkage" && to === "LINKED" && s.localRegistration === "NONE") throw new IdentityError("NO_LOCAL_RECORD");
}

function append(rec: LifecycleRecord, entry: LifecycleEntry, next: LifecycleStates, extra: Partial<LifecycleRecord> = {}): LifecycleRecord {
  return { ...rec, ...extra, states: next, history: [...rec.history, entry] };
}

export function applyTransition(rec: LifecycleRecord, dim: LifecycleDimension, to: string, ctx: TransitionContext): LifecycleRecord {
  if (!ctx.reason?.trim() || !ctx.actorRef?.trim() || !ctx.source?.trim()) throw new IdentityError("TRANSITION_CONTEXT_REQUIRED");
  if (rec.history.some((h) => h.entryId === ctx.entryId)) throw new IdentityError("ENTRY_ID_REUSED");
  const from = rec.states[dim] as string;
  const allowed = ALLOWED_TRANSITIONS[dim][from];
  if (!allowed || !allowed.includes(to)) throw new IdentityError("TRANSITION_NOT_ALLOWED");
  crossChecks(rec, dim, to);
  const at = toDate(ctx.now).toISOString();
  const next = { ...rec.states, [dim]: to } as LifecycleStates;
  const entry: LifecycleEntry = {
    entryId: ctx.entryId, dimension: dim, from, to, at, actorRef: ctx.actorRef, source: ctx.source, reason: ctx.reason,
    policyVersion: LIFECYCLE_POLICY_VERSION,
  };
  const extra: Partial<LifecycleRecord> = {};
  // Closing keeps institutional history; it never silently re-enables marketing and ends dependent surfaces.
  if (dim === "account" && to === "CLOSED") {
    next.portal = "UNUSED";
    next.vault = "UNUSED";
    if (next.marketplace === "OPTED_IN" || next.marketplace === "ACTIVE" || next.marketplace === "PAUSED") next.marketplace = "WITHDRAWN";
    extra.marketingConsent = false;
    extra.institutionalHistoryRetained = true;
  }
  // Reactivation is a fresh start for optional purposes: marketing consent stays false until explicitly re-granted.
  if (dim === "account" && to === "ACTIVATED" && from === "CLOSED") extra.marketingConsent = false;
  return append(rec, entry, next, extra);
}

/** Identity assurance only moves through explicit assessment; contact verification alone never raises it. */
export function setAssurance(rec: LifecycleRecord, level: IdentityAssuranceLevel): LifecycleRecord {
  return { ...rec, assurance: level };
}

const NON_REVERSIBLE: ReadonlySet<LifecycleDimension> = new Set(["localRegistration"]);

/** Append a compensating entry that returns a dimension to the state before `entryId` (only if it is still the latest for that dimension). */
export function reverseTransition(rec: LifecycleRecord, entryId: string, ctx: TransitionContext): LifecycleRecord {
  const target = rec.history.find((h) => h.entryId === entryId);
  if (!target) throw new IdentityError("ENTRY_NOT_FOUND");
  if (NON_REVERSIBLE.has(target.dimension)) throw new IdentityError("ENTRY_NOT_REVERSIBLE");
  if (rec.history.some((h) => h.reversalOf === entryId)) throw new IdentityError("ALREADY_REVERSED");
  const latest = [...rec.history].reverse().find((h) => h.dimension === target.dimension);
  if (!latest || latest.entryId !== entryId) throw new IdentityError("NEWER_TRANSITION_EXISTS");
  if (!ctx.reason?.trim() || !ctx.actorRef?.trim() || !ctx.source?.trim()) throw new IdentityError("TRANSITION_CONTEXT_REQUIRED");
  if (rec.history.some((h) => h.entryId === ctx.entryId)) throw new IdentityError("ENTRY_ID_REUSED");
  const at = toDate(ctx.now).toISOString();
  const next = { ...rec.states, [target.dimension]: target.from } as LifecycleStates;
  const entry: LifecycleEntry = {
    entryId: ctx.entryId, dimension: target.dimension, from: target.to, to: target.from, at, actorRef: ctx.actorRef, source: ctx.source,
    reason: ctx.reason, policyVersion: LIFECYCLE_POLICY_VERSION, reversalOf: entryId,
  };
  return append(rec, entry, next);
}

export interface LifecycleMetrics {
  distinctLocalRecords: number;
  uniquelyLinkedPersons: number;
  activatedAccounts: number;
  verifiedIdentities: number;
  portalActive: number;
  vaultActive: number;
  marketplaceOptedIn: number;
  firstBookings: number;
  repeatUsers: number;
  /** Counted separately so unlinked imports are never reported as unique patients. */
  importedNotActivated: number;
}

/** Derived metrics. People, accounts and local records are different denominators and are never merged into one number. */
export function deriveLifecycleMetrics(records: readonly LifecycleRecord[]): LifecycleMetrics {
  const m: LifecycleMetrics = {
    distinctLocalRecords: 0, uniquelyLinkedPersons: 0, activatedAccounts: 0, verifiedIdentities: 0, portalActive: 0, vaultActive: 0,
    marketplaceOptedIn: 0, firstBookings: 0, repeatUsers: 0, importedNotActivated: 0,
  };
  for (const r of records) {
    const s = r.states;
    if (s.localRegistration !== "NONE") m.distinctLocalRecords++;
    if (s.providerLinkage === "LINKED") m.uniquelyLinkedPersons++;
    if (s.account === "ACTIVATED") m.activatedAccounts++;
    if (r.assurance === "IA3" || r.assurance === "IA4") m.verifiedIdentities++;
    if (s.portal === "ACTIVE") m.portalActive++;
    if (s.vault === "ACTIVE") m.vaultActive++;
    if (s.marketplace === "OPTED_IN" || s.marketplace === "ACTIVE") m.marketplaceOptedIn++;
    if (s.engagement === "FIRST_BOOKING" || s.engagement === "REPEAT") m.firstBookings++;
    if (s.engagement === "REPEAT") m.repeatUsers++;
    if (s.localRegistration === "IMPORTED" && s.account === "NONE") m.importedNotActivated++;
  }
  return m;
}
