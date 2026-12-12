import { describe, expect, it } from "vitest";
import {
  DEFAULT_ONBOARDING_POLICIES, IdentityError, assessCompleteness, blindIndex, blockingKeys, canActFor, dependentTransitionDue, isMinor,
  isMinorForCountry, maskName, maskNationalId, maskPhone, type CompletenessRecord, type Relationship,
} from "../src/index.js";

const KEY = "0123456789abcdef0123456789abcdef";

describe("blindIndex", () => {
  it("is deterministic hex HMAC-SHA256 and purpose separated", () => {
    const a = blindIndex("29001011234567", KEY, "nid")!;
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(blindIndex("29001011234567", KEY, "nid")).toBe(a);
    expect(blindIndex("29001011234567", KEY, "mobile")).not.toBe(a);
    expect(blindIndex("29001011234567", "another-key-another-key-0000", "nid")).not.toBe(a);
  });
  it("normalises before hashing", () => {
    expect(blindIndex("٢٩٠٠١٠١١٢٣٤٥٦٧", KEY, "nid")).toBe(blindIndex("2900101 1234567", KEY, "nid"));
    expect(blindIndex("+201012345678", KEY, "mobile")).toBe(blindIndex("٠١٠١٢٣٤٥٦٧٨", KEY, "mobile"));
    expect(blindIndex("01012345678", KEY, "mobile")).toBe(blindIndex("0020 101 2345678", KEY, "mobile"));
    expect(blindIndex("a 1234-5678", KEY, "passport")).toBe(blindIndex("A12345678", KEY, "passport"));
  });
  it("returns null for empty values and rejects weak keys", () => {
    expect(blindIndex("", KEY, "nid")).toBeNull();
    expect(blindIndex("---", KEY, "nid")).toBeNull();
    expect(() => blindIndex("1", "short", "nid")).toThrow(IdentityError);
    try { blindIndex("29001011234567", "short", "nid"); } catch (e) { expect((e as IdentityError).code).toBe("KEY_TOO_SHORT"); expect(String(e)).not.toContain("2900101"); }
    expect(() => blindIndex("1", KEY, "")).toThrow(IdentityError);
  });
  it("accepts a Buffer key", () => {
    expect(blindIndex("x1", Buffer.alloc(32, 7), "mrn")).toMatch(/^[0-9a-f]{64}$/);
  });
  it("blockingKeys finds the same person across spellings and scripts but not other people", () => {
    const a = blockingKeys({ nationalId: "29001011234567", nationalIdCountry: "EG", mobileE164: "+201012345678", nameEn: "Mohamed Ali Hassan", dob: "1990-01-01" }, KEY);
    const b = blockingKeys({ nameAr: "محمد علي حسن", dob: "1990-05-05" }, KEY);
    const c = blockingKeys({ nameEn: "Muhammad Aly Hasan", dob: "1990-02-02" }, KEY);
    const other = blockingKeys({ nameEn: "Karim Sami Nabil", dob: "1990-02-02" }, KEY);
    expect(a.length).toBe(4); // 0.3.1 adds family + birth date
    expect(b.some((k) => a.includes(k))).toBe(true);
    expect(c.some((k) => a.includes(k))).toBe(true);
    expect(other.some((k) => a.includes(k))).toBe(false);
    expect(blockingKeys({}, KEY)).toEqual([]);
    expect(blockingKeys({ nameEn: "Solo" }, KEY)).toEqual([]);
  });
});

describe("masking", () => {
  it("national id shows last 4", () => {
    expect(maskNationalId("29001011234567")).toBe("**********4567");
    expect(maskNationalId("٢٩٠٠١٠١١٢٣٤٥٦٧")).toBe("**********4567");
    expect(maskNationalId("1234")).toBe("****");
    expect(maskNationalId("")).toBeNull();
    expect(maskNationalId(undefined)).toBeNull();
    expect(maskNationalId("29001011234567")).not.toContain("2900101");
  });
  it("phone keeps +20 and last 4", () => {
    expect(maskPhone("+201012345678")).toBe("+20******5678");
    expect(maskPhone("01012345678")).toBe("*******5678");
    expect(maskPhone("")).toBeNull();
    expect(maskPhone("123")).toBe("***");
  });
  it("name keeps the first letter of each token", () => {
    expect(maskName("Ahmed Ali")).toBe("A**** A**");
    expect(maskName("أحمد محمد")).toBe("أ*** م***");
    expect(maskName("  ")).toBeNull();
    expect(maskName("Al")).toBe("A*");
  });
});

describe("completeness", () => {
  const rec = (o: Partial<CompletenessRecord>): CompletenessRecord => o;
  const clinic = DEFAULT_ONBOARDING_POLICIES.clinic;
  it("exports a default policy for every vertical", () => {
    expect(Object.keys(DEFAULT_ONBOARDING_POLICIES).sort()).toEqual([
      "clinic", "dental", "hospital", "kiorex", "kiorly", "lab", "nurse", "pharmacy", "radiology",
    ]);
  });
  it("achieves levels cumulatively", () => {
    expect(assessCompleteness(rec({}), clinic).level).toBe("NONE");
    expect(assessCompleteness(rec({ nameAr: "أحمد", mobileE164: "+201012345678" }), clinic).level).toBe("L1");
    const l2 = rec({ nameAr: "أحمد", mobileE164: "+201012345678", dob: "1990-01-01", sex: "male" });
    expect(assessCompleteness(l2, clinic).level).toBe("L2");
    const l3 = { ...l2, nationalId: "29001011234567", nationalIdCountry: "EG", mobileVerified: true };
    expect(assessCompleteness(l3, clinic).level).toBe("L3");
    const l4: CompletenessRecord = { ...l3, address: { governorate: "Cairo" }, emergencyContact: { phoneE164: "+201111111111" } };
    const a = assessCompleteness(l4, clinic);
    expect(a.level).toBe("L4");
    expect(a.missingFor).toEqual({ L2: [], L3: [], L4: [] });
  });
  it("lists what is missing for each higher level", () => {
    const a = assessCompleteness(rec({ nameAr: "أحمد", mobileE164: "+201012345678" }), clinic);
    expect(a.missingFor.L2).toEqual(["dob", "sex"]);
    expect(a.missingFor.L3).toEqual(["dob", "sex", "identityDocument", "mobileVerified"]);
    expect(a.missingFor.L4).toEqual(["dob", "sex", "identityDocument", "mobileVerified", "address", "emergencyContact"]);
    expect(a.blocking).toBe(false);
  });
  it("blocks when L1 is not met in a normal workflow", () => {
    const a = assessCompleteness(rec({ nameAr: "أحمد" }), clinic);
    expect(a.blocking).toBe(true);
    expect(a.missingRequired).toEqual(["mobile"]);
    expect(a.provisional).toBe(false);
  });
  it("unverified mobile does not satisfy mobileVerified; passport counts as identity document", () => {
    const r = rec({ nameAr: "أحمد", mobileE164: "+201012345678", mobileVerified: false, dob: "1990-01-01", sex: "male", passportNo: "A12345678", passportCountry: "EG" });
    expect(assessCompleteness(r, clinic).level).toBe("L2");
    expect(assessCompleteness({ ...r, mobileVerified: true }, clinic).level).toBe("L3");
  });
  it("pharmacy retail OTC needs no patient at all and never blocks", () => {
    const a = assessCompleteness(rec({}), DEFAULT_ONBOARDING_POLICIES.pharmacy, "retail_otc");
    expect(a).toMatchObject({ blocking: false, provisional: false, level: "NONE", missingRequired: [] });
    expect(assessCompleteness(rec({}), DEFAULT_ONBOARDING_POLICIES.pharmacy, "prescription_dispense").blocking).toBe(true);
  });
  it("radiology needs dob and sex at L1; approximate age is not enough", () => {
    const rad = DEFAULT_ONBOARDING_POLICIES.radiology;
    expect(assessCompleteness(rec({ nameEn: "A B", approxAgeYears: 40, sex: "male" }), rad)).toMatchObject({ blocking: true, level: "NONE" });
    expect(assessCompleteness(rec({ nameEn: "A B", dob: "1980-01-01", sex: "male" }), rad)).toMatchObject({ blocking: false, level: "L1" });
  });
  it("lab and hospital accept approximate age at L1", () => {
    expect(assessCompleteness(rec({ nameEn: "A B", approxAgeYears: 40, sex: "male" }), DEFAULT_ONBOARDING_POLICIES.lab).level).toBe("L1");
    expect(assessCompleteness(rec({ nameEn: "A B", approxAgeYears: 40, sex: "male" }), DEFAULT_ONBOARDING_POLICIES.hospital).level).toBe("L1");
    expect(assessCompleteness(rec({ nameEn: "A B", approxAgeYears: 400, sex: "male" }), DEFAULT_ONBOARDING_POLICIES.lab).level).toBe("NONE");
  });
  it("emergency is never blocking: provisional with only sex and approximate age", () => {
    for (const v of ["clinic", "hospital", "pharmacy", "lab", "radiology", "kiorly", "kiorex"] as const) {
      const none = assessCompleteness(rec({}), DEFAULT_ONBOARDING_POLICIES[v], "emergency");
      expect(none.blocking, v).toBe(false);
      expect(none.provisional, v).toBe(true);
      const ok = assessCompleteness(rec({ sex: "female", approxAgeYears: 30 }), DEFAULT_ONBOARDING_POLICIES[v], "emergency");
      expect(ok).toMatchObject({ blocking: false, provisional: false, missingRequired: [] });
    }
  });
  it("unknown workflow falls back to the default workflow", () => {
    expect(assessCompleteness(rec({}), clinic, "nope").blocking).toBe(true);
  });
  it("sex 'unknown' and an impossible dob do not count", () => {
    expect(assessCompleteness(rec({ nameAr: "أ", mobileE164: "+201012345678", dob: "1990-02-30", sex: "unknown" }), clinic).level).toBe("L1");
  });
});

describe("relationships", () => {
  const NOW = "2026-11-30T10:00:00Z";
  const rel = (o: Partial<Relationship> = {}): Relationship => ({ type: "PARENT", patientId: "pat-1", relatedPersonId: "per-1", grants: [{ scope: "BOOK_APPOINTMENTS" }, { scope: "PAY", expiresAt: "2027-01-01T00:00:00Z" }], ...o });
  it("allows only explicit, live grants", () => {
    expect(canActFor(rel(), "BOOK_APPOINTMENTS", NOW)).toEqual({ allowed: true, code: "OK" });
    expect(canActFor(rel(), "PAY", NOW).allowed).toBe(true);
    expect(canActFor(rel(), "VIEW_RECORDS", NOW)).toEqual({ allowed: false, code: "SCOPE_NOT_GRANTED" });
  });
  it("a relationship type implies nothing", () => {
    expect(canActFor(rel({ type: "LEGAL_GUARDIAN", grants: [] }), "VIEW_RECORDS", NOW).allowed).toBe(false);
  });
  it("expired scope, revoked, not started, ended, invalid", () => {
    expect(canActFor(rel(), "PAY", "2027-01-01T00:00:00Z")).toEqual({ allowed: false, code: "SCOPE_EXPIRED" });
    expect(canActFor(rel({ revokedAt: "2026-11-01T00:00:00Z" }), "BOOK_APPOINTMENTS", NOW).code).toBe("REVOKED");
    expect(canActFor(rel({ startsAt: "2026-12-01T00:00:00Z" }), "BOOK_APPOINTMENTS", NOW).code).toBe("NOT_STARTED");
    expect(canActFor(rel({ endsAt: "2026-11-30T09:00:00Z" }), "BOOK_APPOINTMENTS", NOW).code).toBe("ENDED");
    expect(canActFor(rel({ type: "NEIGHBOUR" as never }), "PAY", NOW).code).toBe("INVALID_RELATIONSHIP");
    expect(canActFor(rel({ relatedPersonId: "" }), "PAY", NOW).code).toBe("INVALID_RELATIONSHIP");
    expect(canActFor(rel({ startsAt: "garbage" }), "PAY", NOW).code).toBe("NOT_STARTED");
  });
  it("a revocation dated in the future is not yet in force", () => {
    expect(canActFor(rel({ revokedAt: "2026-12-31T00:00:00Z" }), "BOOK_APPOINTMENTS", NOW).allowed).toBe(true);
  });
  it("minor detection", () => {
    expect(isMinor("2010-01-01", NOW)).toBe(true);
    expect(isMinor("2008-11-30", NOW)).toBe(false);
    expect(isMinor("2008-12-01", NOW)).toBe(true);
    expect(isMinor(undefined, NOW)).toBeNull();
    expect(isMinor("not-a-date", NOW)).toBeNull();
    expect(isMinor("2000-01-01", NOW, 21)).toBe(false);
    expect(isMinor("2007-01-01", NOW, 21)).toBe(true);
  });
  it("age of majority comes from the country adapter, unknown country is null", () => {
    expect(isMinorForCountry("2010-01-01", NOW, "EG")).toBe(true);
    expect(isMinorForCountry("2005-01-01", NOW, "eg")).toBe(false);
    expect(isMinorForCountry("2010-01-01", NOW, "ZZ")).toBeNull();
  });
  it("dependent transition", () => {
    expect(dependentTransitionDue("2008-12-15", NOW)).toEqual({ due: false, transitionDate: "2026-12-15", daysUntil: 15 });
    expect(dependentTransitionDue("2008-11-30", NOW)).toMatchObject({ due: true, daysUntil: 0 });
    expect(dependentTransitionDue("2000-01-01", NOW)).toMatchObject({ due: true });
    expect(dependentTransitionDue("2008-02-29", "2026-02-01T00:00:00Z")?.transitionDate).toBe("2026-03-01");
    expect(dependentTransitionDue("junk", NOW)).toBeNull();
    expect(() => dependentTransitionDue("2008-01-01", NOW, 0)).toThrow(IdentityError);
  });
});
