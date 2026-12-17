/*
 * Stable identifiers (PASSPORT_SCALE_01 section 04).
 *
 * Seven kinds that must never be confused:
 *   PERSON             internal opaque person id (KUPID). Never in public URLs.
 *   ACCOUNT_BINDING    (issuer, subject) of an authentication account bound to one person; recovery rebinding is explicit.
 *   ROTATING_ALIAS     shareable alias that rotates; old aliases stop resolving after a grace period.
 *   LOCAL_RECORD       record number scoped to one organization: the same number in two organizations is two records.
 *   RELATIONSHIP / DELEGATION ids, and EPHEMERAL tokens (never stored here).
 *
 * A global concept does not mean a central clinical database: mappings carry a market and linkage is separately authorized.
 * Origin, confidence, merge history and source record versions are preserved on every mapping.
 *
 * Pure: ids come from an injected generator, time from the caller.
 */
import { isKupid, KUPID_PREFIX } from "./kupid.js";
import { IdentityError, toDate, type NowInput } from "./util.js";

export type IdentifierKind = "PERSON" | "ACCOUNT_BINDING" | "ROTATING_ALIAS" | "LOCAL_RECORD" | "RELATIONSHIP" | "DELEGATION" | "EPHEMERAL";

export interface AccountBinding {
  issuer: string;
  subject: string;
  personRef: string;
  boundAt: string;
  /** Present when the binding replaced an earlier one through an approved recovery. */
  recoveryRef?: string;
  supersededAt?: string;
}

export interface LocalRecordMapping {
  mappingRef: string;
  market: string;
  orgRef: string;
  /** Organization-owned number: unique only inside the organization. */
  localNumber: string;
  personRef: string | null;
  origin: "REGISTRATION" | "IMPORT" | "PASSPORT_QR" | "PATIENT_CLAIM" | "STAFF_LINK";
  /** 0..1, how sure the linkage is; null while unlinked. */
  confidence: number | null;
  sourceRecordVersion: number;
  mergedFrom: string[];
  /** Persons this record was linked to before an unlink or correction (history is never erased). */
  previousPersonRefs: string[];
  linkedAt?: string;
  unlinkedAt?: string;
}

export interface RotatingAlias {
  alias: string;
  personRef: string;
  issuedAt: string;
  /** After this instant the alias no longer resolves. */
  validUntil: string;
  retiredAt?: string;
}

export type IdFactory = (prefix: string) => string;

export const ALIAS_PREFIX = "kxal_";
export const DEFAULT_ALIAS_GRACE_SECONDS = 600;
export const MAX_ALIAS_GRACE_SECONDS = 86_400;

/** Public-safe: fails when a value that would go into a URL or QR carries an internal person id. */
export function assertPublicSafe(publicValue: string): void {
  if (publicValue.includes(KUPID_PREFIX)) throw new IdentityError("INTERNAL_ID_IN_PUBLIC_VALUE");
  for (const part of publicValue.split(/[^A-Za-z0-9_-]+/)) if (isKupid(part)) throw new IdentityError("INTERNAL_ID_IN_PUBLIC_VALUE");
}

const key = (...p: string[]) => p.join("\u0000");

export class IdentifierRegistry {
  private readonly bindings = new Map<string, AccountBinding[]>();
  private readonly locals = new Map<string, LocalRecordMapping>();
  private readonly localsByRef = new Map<string, LocalRecordMapping>();
  private readonly aliases = new Map<string, RotatingAlias>();
  private readonly accountPersons = new Map<string, Set<string>>();

  constructor(private readonly newId: IdFactory) {}

  // ── account subjects ──────────────────────────────────────────────────────────────────────────────────────────
  bindAccount(issuer: string, subject: string, personRef: string, now: NowInput): AccountBinding {
    if (!issuer || !subject) throw new IdentityError("ISSUER_AND_SUBJECT_REQUIRED");
    if (!isKupid(personRef)) throw new IdentityError("INVALID_PERSON_REF");
    const k = key(issuer, subject);
    const current = this.activeBinding(issuer, subject);
    if (current) throw new IdentityError("ACCOUNT_ALREADY_BOUND");
    const b: AccountBinding = { issuer, subject, personRef, boundAt: toDate(now).toISOString() };
    this.bindings.set(k, [...(this.bindings.get(k) ?? []), b]);
    this.addAccountPerson(issuer, subject, personRef);
    return b;
  }

  activeBinding(issuer: string, subject: string): AccountBinding | null {
    const list = this.bindings.get(key(issuer, subject)) ?? [];
    return list.find((b) => !b.supersededAt) ?? null;
  }

  /** Subject strings from different issuers are different accounts even when equal. */
  resolveAccount(issuer: string, subject: string): string | null {
    return this.activeBinding(issuer, subject)?.personRef ?? null;
  }

  /** Recovery rebinding requires an approved recovery reference; the old binding is superseded, never deleted. */
  rebindAccount(issuer: string, subject: string, newPersonRef: string, recoveryRef: string, now: NowInput): AccountBinding {
    if (!recoveryRef) throw new IdentityError("RECOVERY_REFERENCE_REQUIRED");
    const current = this.activeBinding(issuer, subject);
    if (!current) throw new IdentityError("ACCOUNT_NOT_BOUND");
    if (!isKupid(newPersonRef)) throw new IdentityError("INVALID_PERSON_REF");
    const at = toDate(now).toISOString();
    current.supersededAt = at;
    const b: AccountBinding = { issuer, subject, personRef: newPersonRef, boundAt: at, recoveryRef };
    this.bindings.get(key(issuer, subject))!.push(b);
    this.addAccountPerson(issuer, subject, newPersonRef);
    return b;
  }

  /** One account may manage several distinct people; each person stays a separate record. */
  addManagedPerson(issuer: string, subject: string, personRef: string): void {
    if (!this.activeBinding(issuer, subject)) throw new IdentityError("ACCOUNT_NOT_BOUND");
    if (!isKupid(personRef)) throw new IdentityError("INVALID_PERSON_REF");
    this.addAccountPerson(issuer, subject, personRef);
  }

  personsManagedBy(issuer: string, subject: string): string[] {
    return [...(this.accountPersons.get(key(issuer, subject)) ?? [])];
  }

  private addAccountPerson(issuer: string, subject: string, personRef: string): void {
    const k = key(issuer, subject);
    const s = this.accountPersons.get(k) ?? new Set<string>();
    s.add(personRef);
    this.accountPersons.set(k, s);
  }

  // ── local record numbers (scoped to an organization) ─────────────────────────────────────────────────────────
  registerLocalRecord(input: {
    market: string; orgRef: string; localNumber: string; origin: LocalRecordMapping["origin"]; sourceRecordVersion?: number;
  }): LocalRecordMapping {
    const { market, orgRef, localNumber } = input;
    if (!market || !orgRef || !localNumber) throw new IdentityError("LOCAL_RECORD_SCOPE_REQUIRED");
    const k = key(market, orgRef, localNumber);
    if (this.locals.has(k)) throw new IdentityError("LOCAL_RECORD_EXISTS");
    const row: LocalRecordMapping = {
      mappingRef: this.newId("kxlr_"), market, orgRef, localNumber, personRef: null, origin: input.origin, confidence: null,
      sourceRecordVersion: input.sourceRecordVersion ?? 1, mergedFrom: [], previousPersonRefs: [],
    };
    this.locals.set(k, row);
    this.localsByRef.set(row.mappingRef, row);
    return row;
  }

  findLocalRecord(market: string, orgRef: string, localNumber: string): LocalRecordMapping | null {
    return this.locals.get(key(market, orgRef, localNumber)) ?? null;
  }

  getLocalRecord(mappingRef: string): LocalRecordMapping | null {
    return this.localsByRef.get(mappingRef) ?? null;
  }

  linkLocalRecord(mappingRef: string, personRef: string, confidence: number, now: NowInput): LocalRecordMapping {
    const row = this.localsByRef.get(mappingRef);
    if (!row) throw new IdentityError("LOCAL_RECORD_NOT_FOUND");
    if (!isKupid(personRef)) throw new IdentityError("INVALID_PERSON_REF");
    if (row.personRef && row.personRef !== personRef) throw new IdentityError("LOCAL_RECORD_ALREADY_LINKED");
    if (!(confidence >= 0 && confidence <= 1)) throw new IdentityError("CONFIDENCE_OUT_OF_RANGE");
    row.personRef = personRef;
    row.confidence = confidence;
    row.linkedAt = toDate(now).toISOString();
    delete row.unlinkedAt;
    return row;
  }

  unlinkLocalRecord(mappingRef: string, now: NowInput): LocalRecordMapping {
    const row = this.localsByRef.get(mappingRef);
    if (!row) throw new IdentityError("LOCAL_RECORD_NOT_FOUND");
    if (!row.personRef) throw new IdentityError("LOCAL_RECORD_NOT_LINKED");
    row.previousPersonRefs = [...row.previousPersonRefs, row.personRef];
    row.personRef = null;
    row.confidence = null;
    row.unlinkedAt = toDate(now).toISOString();
    return row;
  }

  recordsForPerson(personRef: string): LocalRecordMapping[] {
    return [...this.localsByRef.values()].filter((r) => r.personRef === personRef);
  }

  // ── rotating shareable aliases ───────────────────────────────────────────────────────────────────────────────
  /** Issue a new alias and retire the previous ones after a grace period (default 10 minutes). */
  rotateAlias(personRef: string, now: NowInput, graceSeconds = DEFAULT_ALIAS_GRACE_SECONDS, ttlSeconds = 86_400): RotatingAlias {
    if (!isKupid(personRef)) throw new IdentityError("INVALID_PERSON_REF");
    if (graceSeconds < 0 || graceSeconds > MAX_ALIAS_GRACE_SECONDS) throw new IdentityError("GRACE_OUT_OF_RANGE");
    const at = toDate(now);
    for (const a of this.aliases.values()) {
      if (a.personRef === personRef && !a.retiredAt) {
        a.retiredAt = at.toISOString();
        const limit = new Date(at.getTime() + graceSeconds * 1000).toISOString();
        if (a.validUntil > limit) a.validUntil = limit;
      }
    }
    const alias = this.newId(ALIAS_PREFIX);
    assertPublicSafe(alias);
    const row: RotatingAlias = {
      alias, personRef, issuedAt: at.toISOString(), validUntil: new Date(at.getTime() + ttlSeconds * 1000).toISOString(),
    };
    this.aliases.set(alias, row);
    return row;
  }

  resolveAlias(alias: string, now: NowInput): string | null {
    const a = this.aliases.get(alias);
    if (!a) return null;
    return toDate(now).toISOString() < a.validUntil ? a.personRef : null;
  }

  /** Stop all aliases of a person at once (freeze, dispute). */
  retireAllAliases(personRef: string, now: NowInput): number {
    const at = toDate(now).toISOString();
    let n = 0;
    for (const a of this.aliases.values()) {
      if (a.personRef === personRef && a.validUntil > at) {
        a.validUntil = at;
        a.retiredAt = a.retiredAt ?? at;
        n++;
      }
    }
    return n;
  }
}
