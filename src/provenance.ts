/*
 * Attribute provenance (S16: "Implement provenance", multiple attributes, corrections kept).
 *
 * Every identity attribute value a person carries is an ASSERTION: who or what said it, how it was verified, when it was
 * observed and when it was recorded. Nothing is overwritten. A correction retracts an assertion (it stays in the history with
 * who retracted it and why) and a better assertion wins by precedence, then by recency. The current value is derived, never
 * stored. Values appear only as blind-index digests (hex), never as clear text, so the ledger itself holds no patient data.
 *
 * Merge keeps source links: assertions of the merged person are re-pointed to the survivor and remember their original person
 * and the merge id, so an unmerge puts exactly those assertions back (assertions recorded on the survivor are left alone).
 *
 * Pure and in-memory (the product persists the events); every state change is an event in a tamper-evident chain.
 */
import { HashChain, type Chained } from "./audit-chain.js";
import { isKupid } from "./kupid.js";
import { IdentityError, toDate, type NowInput } from "./util.js";

export const PROVENANCE_ATTRIBUTES = ["name", "dob", "sex", "mobile", "email", "nationalId", "passport", "address"] as const;
export type ProvenanceAttribute = (typeof PROVENANCE_ATTRIBUTES)[number];

/** Highest precedence first. A phone-verified or staff-typed value never outranks a document-verified one. */
export const PROVENANCE_SOURCES = ["AUTHORITATIVE_REGISTRY", "DOCUMENT_VERIFIED", "OTP_VERIFIED", "PATIENT_ASSERTED", "STAFF_ENTERED", "IMPORT"] as const;
export type ProvenanceSource = (typeof PROVENANCE_SOURCES)[number];

const RANK: Record<ProvenanceSource, number> = {
  AUTHORITATIVE_REGISTRY: 6, DOCUMENT_VERIFIED: 5, OTP_VERIFIED: 4, PATIENT_ASSERTED: 3, STAFF_ENTERED: 2, IMPORT: 1,
};

export interface AssertionInput {
  assertionId: string;
  personRef: string;
  attribute: ProvenanceAttribute;
  /** Blind-index digest of the normalised value (lower-case hex). Never the value. */
  valueDigest: string;
  sourceKind: ProvenanceSource;
  /** Opaque ref of the organisation, system or user that supplied it. Required: no anonymous assertions. */
  sourceRef: string;
  observedAt: string;
}

export interface Assertion extends AssertionInput {
  recordedAt: string;
  /** The person the assertion was first recorded for (differs from `personRef` after a merge). */
  originalPersonRef: string;
  /** Every merge that moved this assertion, newest last (a chain of merges unwinds in reverse order). */
  trail: { mergeId: string; fromPersonRef: string }[];
  retracted?: { at: string; byRef: string; reason: string };
}

type Event =
  | { type: "ASSERTED"; at: string; assertion: AssertionInput }
  | { type: "RETRACTED"; at: string; assertionId: string; byRef: string; reason: string }
  | { type: "REASSIGNED"; at: string; mergeId: string; fromPersonRef: string; toPersonRef: string; assertionIds: string[] }
  | { type: "RESTORED"; at: string; mergeId: string; fromPersonRef: string; toPersonRef: string; assertionIds: string[] };

export interface CurrentValue {
  winner: Assertion | null;
  /** Other live assertions of the same attribute that disagree with the winner (different digest). */
  conflicting: Assertion[];
  /** True when a live assertion of equal rank disagrees: a human decides, the ledger does not pick. */
  tied: boolean;
}

const HEX = /^[0-9a-f]{16,128}$/;
const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export class ProvenanceLedger {
  private readonly chain = new HashChain<Event>();
  private readonly byId = new Map<string, Assertion>();

  record(input: AssertionInput, now: NowInput): Chained<Event> {
    if (!isKupid(input.personRef)) throw new IdentityError("INVALID_PERSON_REF");
    if (!nonBlank(input.assertionId) || this.byId.has(input.assertionId)) throw new IdentityError("ASSERTION_ID_INVALID_OR_REUSED");
    if (!PROVENANCE_ATTRIBUTES.includes(input.attribute)) throw new IdentityError("UNKNOWN_ATTRIBUTE");
    if (!PROVENANCE_SOURCES.includes(input.sourceKind)) throw new IdentityError("UNKNOWN_SOURCE_KIND");
    if (!nonBlank(input.sourceRef)) throw new IdentityError("SOURCE_REF_REQUIRED");
    if (!HEX.test(input.valueDigest)) throw new IdentityError("VALUE_MUST_BE_A_BLIND_DIGEST");
    const at = toDate(now).toISOString();
    const observed = toDate(input.observedAt).toISOString();
    if (observed > at) throw new IdentityError("OBSERVED_IN_THE_FUTURE");
    const ev = this.chain.append({ type: "ASSERTED", at, assertion: { ...input, observedAt: observed } });
    this.apply(ev);
    return ev;
  }

  /** A correction. The assertion stays in the history, flagged with who retracted it and why. */
  retract(assertionId: string, byRef: string, reason: string, now: NowInput): Chained<Event> {
    const a = this.byId.get(assertionId);
    if (!a) throw new IdentityError("ASSERTION_NOT_FOUND");
    if (a.retracted) throw new IdentityError("ALREADY_RETRACTED");
    if (!nonBlank(byRef) || !nonBlank(reason)) throw new IdentityError("RETRACTION_NEEDS_ACTOR_AND_REASON");
    const ev = this.chain.append({ type: "RETRACTED", at: toDate(now).toISOString(), assertionId, byRef, reason });
    this.apply(ev);
    return ev;
  }

  /** Merge: the merged person's assertions follow the survivor, remembering where they came from. Returns the moved ids. */
  reassignOnMerge(mergeId: string, fromPersonRef: string, toPersonRef: string, now: NowInput): string[] {
    if (!isKupid(fromPersonRef) || !isKupid(toPersonRef) || fromPersonRef === toPersonRef) throw new IdentityError("INVALID_MERGE_PARTIES");
    if (!nonBlank(mergeId)) throw new IdentityError("MERGE_ID_REQUIRED");
    const ids = [...this.byId.values()].filter((a) => a.personRef === fromPersonRef).map((a) => a.assertionId);
    this.apply(this.chain.append({ type: "REASSIGNED", at: toDate(now).toISOString(), mergeId, fromPersonRef, toPersonRef, assertionIds: ids }));
    return ids;
  }

  /** Unmerge: only the assertions that this merge moved go back; later assertions on the survivor stay where they are. */
  restoreOnUnmerge(mergeId: string, fromPersonRef: string, toPersonRef: string, now: NowInput): string[] {
    const ids = [...this.byId.values()].filter((a) => a.personRef === toPersonRef && a.trail.at(-1)?.mergeId === mergeId && a.trail.at(-1)?.fromPersonRef === fromPersonRef).map((a) => a.assertionId);
    if (!ids.length) throw new IdentityError("NOTHING_TO_RESTORE");
    this.apply(this.chain.append({ type: "RESTORED", at: toDate(now).toISOString(), mergeId, fromPersonRef, toPersonRef, assertionIds: ids }));
    return ids;
  }

  current(personRef: string, attribute: ProvenanceAttribute): CurrentValue {
    const live = this.lineage(personRef, attribute).filter((a) => !a.retracted);
    if (!live.length) return { winner: null, conflicting: [], tied: false };
    const sorted = [...live].sort((x, y) => RANK[y.sourceKind] - RANK[x.sourceKind] || (y.observedAt > x.observedAt ? 1 : y.observedAt < x.observedAt ? -1 : 0));
    const winner = sorted[0]!;
    const conflicting = sorted.filter((a) => a.valueDigest !== winner.valueDigest);
    const tied = conflicting.some((a) => RANK[a.sourceKind] === RANK[winner.sourceKind] && a.observedAt === winner.observedAt);
    return { winner, conflicting, tied };
  }

  /** Full history of one attribute of one person, retractions included, oldest first. */
  lineage(personRef: string, attribute: ProvenanceAttribute): Assertion[] {
    return [...this.byId.values()].filter((a) => a.personRef === personRef && a.attribute === attribute).map((a) => structuredClone(a));
  }

  /** Where did this attribute come from: sources of the live assertions, never the values. */
  sourcesOf(personRef: string, attribute: ProvenanceAttribute): { sourceKind: ProvenanceSource; sourceRef: string; observedAt: string; originalPersonRef: string }[] {
    return this.lineage(personRef, attribute).filter((a) => !a.retracted).map((a) => ({ sourceKind: a.sourceKind, sourceRef: a.sourceRef, observedAt: a.observedAt, originalPersonRef: a.originalPersonRef }));
  }

  events(): readonly Chained<Event>[] {
    return this.chain.entries();
  }

  verify(): { ok: boolean; brokenAt: number | null } {
    return this.chain.verify();
  }

  private apply(ev: Chained<Event>): void {
    if (ev.type === "ASSERTED") {
      this.byId.set(ev.assertion.assertionId, { ...ev.assertion, recordedAt: ev.at, originalPersonRef: ev.assertion.personRef, trail: [] });
    } else if (ev.type === "RETRACTED") {
      this.byId.get(ev.assertionId)!.retracted = { at: ev.at, byRef: ev.byRef, reason: ev.reason };
    } else if (ev.type === "REASSIGNED") {
      for (const id of ev.assertionIds) { const a = this.byId.get(id)!; a.trail.push({ mergeId: ev.mergeId, fromPersonRef: ev.fromPersonRef }); a.personRef = ev.toPersonRef; }
    } else {
      for (const id of ev.assertionIds) { const a = this.byId.get(id)!; a.trail.pop(); a.personRef = ev.fromPersonRef; }
    }
  }
}
