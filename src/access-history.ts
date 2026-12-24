/*
 * Access history (S16: "access history", purpose-bound access, a common identity confers no blanket access).
 *
 * An append-only, hash-chained record of every access decision about a person's data: who (opaque actor ref, role,
 * organisation, facility), why (purpose), through what (channel), on what basis (grant, care relationship, delegation,
 * emergency) and the outcome. DENIED attempts are recorded too, with a code and no basis: a denial is part of the story the
 * person is entitled to see. Two views over the same chain:
 *  - the person's own view: every organisation, actor refs withheld (organisation, facility and role only);
 *  - a staff view: only the staff member's own organisation (tenant isolation), actor refs included.
 * Merged identities: the caller passes every person ref that resolves to the same survivor.
 *
 * Pure and in-memory; the product persists the chain.
 */
import { HashChain, type Chained } from "./audit-chain.js";
import { isKupid } from "./kupid.js";
import { IdentityError, toDate, type NowInput } from "./util.js";

export const ACCESS_CHANNELS = ["VIEW", "DOWNLOAD", "EXPORT", "SEARCH_HIT", "IMAGE", "SYNC"] as const;
export type AccessChannel = (typeof ACCESS_CHANNELS)[number];
export const ACCESS_BASES = ["GRANT", "CARE_RELATIONSHIP", "DELEGATION", "EMERGENCY"] as const;
export type AccessBasis = (typeof ACCESS_BASES)[number];

export interface AccessRecordInput {
  accessId: string;
  personRef: string;
  actorRef: string;
  actorRole: string;
  orgRef: string;
  facilityRef?: string;
  purpose: string;
  channel: AccessChannel;
  resourceKind: string;
  outcome: "ALLOWED" | "DENIED";
  /** Required when ALLOWED; absent when DENIED. */
  basis?: AccessBasis;
  /** Grant, delegation or emergency request ref (required for those bases). */
  basisRef?: string;
  /** Required when DENIED. */
  denialCode?: string;
  at: NowInput;
}

type Entry = Omit<AccessRecordInput, "at"> & { at: string };

export interface PersonViewRow {
  at: string;
  orgRef: string;
  facilityRef?: string;
  actorRole: string;
  purpose: string;
  channel: AccessChannel;
  resourceKind: string;
  outcome: "ALLOWED" | "DENIED";
  basis?: AccessBasis;
  denialCode?: string;
}

export interface PersonView { rows: PersonViewRow[]; allowed: number; denied: number; emergency: number }

const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export class AccessHistoryLog {
  private readonly chain = new HashChain<Entry>();
  private readonly ids = new Set<string>();

  record(input: AccessRecordInput): Chained<Entry> {
    if (!isKupid(input.personRef)) throw new IdentityError("INVALID_PERSON_REF");
    for (const f of [input.accessId, input.actorRef, input.actorRole, input.orgRef, input.purpose, input.resourceKind]) if (!nonBlank(f)) throw new IdentityError("ACCESS_RECORD_INCOMPLETE");
    if (this.ids.has(input.accessId)) throw new IdentityError("ACCESS_ID_REUSED");
    if (!ACCESS_CHANNELS.includes(input.channel)) throw new IdentityError("UNKNOWN_CHANNEL");
    if (input.outcome === "DENIED") {
      if (!nonBlank(input.denialCode) || input.basis) throw new IdentityError("DENIAL_NEEDS_CODE_AND_NO_BASIS");
    } else {
      if (!input.basis || !ACCESS_BASES.includes(input.basis)) throw new IdentityError("ALLOWED_ACCESS_NEEDS_A_BASIS");
      if (input.basis !== "CARE_RELATIONSHIP" && !nonBlank(input.basisRef)) throw new IdentityError("BASIS_REF_REQUIRED");
      if (input.denialCode) throw new IdentityError("DENIAL_CODE_ON_ALLOWED_ACCESS");
    }
    this.ids.add(input.accessId);
    return this.chain.append({ ...input, at: toDate(input.at).toISOString() });
  }

  /** The person's own history: every organisation, newest first, actor refs withheld. `personRefs` = the person plus merged aliases. */
  personView(personRefs: readonly string[], range: { from?: NowInput; to?: NowInput } = {}): PersonView {
    const set = new Set(personRefs);
    const from = range.from ? toDate(range.from).toISOString() : null;
    const to = range.to ? toDate(range.to).toISOString() : null;
    const rows: PersonViewRow[] = this.chain.entries()
      .filter((e) => set.has(e.personRef) && (!from || e.at >= from) && (!to || e.at <= to))
      .map((e) => ({
        at: e.at, orgRef: e.orgRef, ...(e.facilityRef ? { facilityRef: e.facilityRef } : {}), actorRole: e.actorRole, purpose: e.purpose,
        channel: e.channel, resourceKind: e.resourceKind, outcome: e.outcome, ...(e.basis ? { basis: e.basis } : {}), ...(e.denialCode ? { denialCode: e.denialCode } : {}),
      }))
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    return { rows, allowed: rows.filter((r) => r.outcome === "ALLOWED").length, denied: rows.filter((r) => r.outcome === "DENIED").length, emergency: rows.filter((r) => r.basis === "EMERGENCY").length };
  }

  /** A staff member sees only entries of their own organisation: another organisation's access is never visible. */
  staffView(orgRef: string, personRefs: readonly string[]): readonly Chained<Entry>[] {
    if (!nonBlank(orgRef)) throw new IdentityError("ORG_REQUIRED");
    const set = new Set(personRefs);
    return this.chain.entries().filter((e) => e.orgRef === orgRef && set.has(e.personRef));
  }

  /** What one actor looked at (misuse review). Scoped to the actor's organisation by the caller's authorisation. */
  forActor(orgRef: string, actorRef: string): readonly Chained<Entry>[] {
    return this.chain.entries().filter((e) => e.orgRef === orgRef && e.actorRef === actorRef);
  }

  verify(): { ok: boolean; brokenAt: number | null } {
    return this.chain.verify();
  }

  get length(): number {
    return this.chain.length;
  }
}
