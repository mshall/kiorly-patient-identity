import { randomBytes } from "node:crypto";

/*
 * KUPID — Kiorly Universal Patient Identifier.
 *
 * Opaque, internally generated, never encodes nationality / DOB / sex / national ID / phone / account id.
 * Stable for the legitimate identity lifecycle; never reassigned (callers own uniqueness persistence).
 *
 * Naming reconciliation (EMPI programme 2026-12-08):
 *  - KUPID (`kupid_…`) = internal master identity within the authorized EMPI domain (this module).
 *  - Passport subject (`sub`) = authenticated account / person registry in Passport — NOT a patient master id.
 *  - Dependant id = a dependent person under a guardian account — separate patient identity when clinical.
 *  - the Passport pairwise patient ref (`kxpr_…`) = pairwise, provider-scoped pseudonym (HMAC of person + org + product).
 *    Prefer exposing `kxpr_` to providers; keep raw KUPID inside the identity domain.
 */

export const KUPID_PREFIX = "kupid_";
export const KUPID_VERSION = 1;

/** 128 bits of CSPRNG entropy, base64url, prefixed. */
export function generateKupid(random: () => Buffer = () => randomBytes(16)): string {
  const buf = random();
  if (buf.length < 16) throw new Error("KUPID_ENTROPY_TOO_SHORT");
  return KUPID_PREFIX + buf.subarray(0, 16).toString("base64url");
}

export function isKupid(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!value.startsWith(KUPID_PREFIX)) return false;
  const body = value.slice(KUPID_PREFIX.length);
  // 16 bytes → 22 base64url chars (no padding)
  return /^[A-Za-z0-9_-]{22}$/.test(body);
}

/**
 * Pairwise provider-scoped reference from a master KUPID.
 * Distinct from Passport the Passport pairwise patient ref (which keys off account `sub`); this keys off KUPID.
 * Callers supply the HMAC key material; this package never reads env.
 */
export function providerScopedPatientRef(
  kupid: string,
  providerOrgId: string,
  providerProduct: string,
  hmac: (data: string) => Buffer,
): string {
  if (!isKupid(kupid)) throw new Error("INVALID_KUPID");
  if (!providerOrgId || !providerProduct) throw new Error("PROVIDER_SCOPE_REQUIRED");
  const digest = hmac(`${providerProduct}|${providerOrgId}|${kupid}`);
  return "kxpl_" + digest.subarray(0, 24).toString("base64url");
}
