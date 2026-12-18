import { describe, expect, it } from "vitest";
import {
  assessCompleteness, assessRegistrationMode, DEFAULT_ONBOARDING_POLICIES, isAnonymousRetailEligible, withRegistrationModes,
  type Vertical,
} from "../src/completeness.js";
import { deriveEligibleRegistrationModes, resolveRegistrationPolicy, type RegistrationPolicySlice } from "../src/registration-catalogue.js";

const VERTICALS = Object.keys(DEFAULT_ONBOARDING_POLICIES) as Vertical[];
const ASOF = "2026-12-09T00:00:00Z";
const slice = (o: Partial<RegistrationPolicySlice>): RegistrationPolicySlice => ({ version: "1", effectiveFrom: "2026-01-01", layer: "VERTICAL", ...o });

describe("B3 retail_otc leakage", () => {
  it("withRegistrationModes adds retail_otc only for pharmacy", () => {
    for (const v of VERTICALS) {
      const p = withRegistrationModes(DEFAULT_ONBOARDING_POLICIES[v]);
      expect(Boolean(p.workflows.retail_otc), v).toBe(v === "pharmacy");
    }
  });
  it("direct completeness call with retail_otc on a non-pharmacy policy blocks", () => {
    for (const v of VERTICALS.filter((x) => x !== "pharmacy")) {
      const a = assessCompleteness({}, withRegistrationModes(DEFAULT_ONBOARDING_POLICIES[v]), "retail_otc");
      expect(a.blocking, v).toBe(true);
    }
  });
  it("a tampered non-pharmacy policy declaring patientRequired:false is rejected", () => {
    const p = { ...DEFAULT_ONBOARDING_POLICIES.clinic, workflows: { ...DEFAULT_ONBOARDING_POLICIES.clinic.workflows, x: { patientRequired: false } } };
    expect(assessCompleteness({}, p, "x").blocking).toBe(true);
  });
  it("pharmacy prescription_dispense can never be patientless", () => {
    const p = { ...DEFAULT_ONBOARDING_POLICIES.pharmacy, workflows: { ...DEFAULT_ONBOARDING_POLICIES.pharmacy.workflows, prescription_dispense: { patientRequired: false } } };
    expect(assessCompleteness({}, p, "prescription_dispense").blocking).toBe(true);
  });
  it("mode G outside pharmacy blocks even with a full record", () => {
    const rec = { nameEn: "A B", mobileE164: "+201000000000", dob: "1990-01-01", sex: "male" as const };
    expect(assessRegistrationMode(rec, "clinic", "G_ANONYMOUS_RETAIL").blocking).toBe(true);
  });
});

describe("B3 missing/unknown workflow", () => {
  it("anonymous retail eligibility requires explicit workflow", () => {
    expect(isAnonymousRetailEligible("pharmacy")).toBe(false);
    expect(isAnonymousRetailEligible("pharmacy", "")).toBe(false);
    expect(isAnonymousRetailEligible("pharmacy", "prescription_dispense")).toBe(false);
    expect(isAnonymousRetailEligible("pharmacy", "retail_otc")).toBe(true);
  });
  it("unknown explicit workflow blocks rather than silently using the default", () => {
    const a = assessCompleteness({}, DEFAULT_ONBOARDING_POLICIES.pharmacy, "nonexistent_flow");
    expect(a.blocking).toBe(true);
    expect(a.unknownWorkflow).toBe(true);
  });
  it("resolve policy rejects unknown workflow for vertical", () => {
    expect(() => resolveRegistrationPolicy({ vertical: "clinic", workflow: "retail_otc", asOf: ASOF, slices: [] })).toThrow(/UNKNOWN_WORKFLOW/);
  });
});

describe("B3 policy layering", () => {
  it("later layer cannot broaden accepted documents", () => {
    const r = resolveRegistrationPolicy({
      vertical: "clinic", workflow: "standard", asOf: ASOF,
      slices: [
        slice({ layer: "REGULATORY_CLINICAL_SAFETY", acceptedDocumentTypes: ["NATIONAL_ID"] }),
        slice({ layer: "ORGANIZATION", acceptedDocumentTypes: ["NATIONAL_ID", "PASSPORT", "DRIVING_LICENCE"] }),
      ],
    });
    expect(r.acceptedDocumentTypes).toEqual(["NATIONAL_ID"]);
  });
  it("later layer may narrow accepted documents", () => {
    const r = resolveRegistrationPolicy({
      vertical: "clinic", workflow: "standard", asOf: ASOF,
      slices: [slice({ layer: "MARKET", acceptedDocumentTypes: ["NATIONAL_ID", "PASSPORT"] }), slice({ layer: "BRANCH", acceptedDocumentTypes: ["PASSPORT"] })],
    });
    expect(r.acceptedDocumentTypes).toEqual(["PASSPORT"]);
  });
  it("slices not yet effective are ignored; stale draft cannot bypass", () => {
    const r = resolveRegistrationPolicy({
      vertical: "clinic", workflow: "standard", asOf: ASOF,
      slices: [
        slice({ layer: "MARKET", version: "1", effectiveFrom: "2026-01-01", requiredFields: ["legalName"] }),
        slice({ layer: "MARKET", version: "2", effectiveFrom: "2026-12-01", requiredFields: ["legalName", "dateOfBirth"] }),
        slice({ layer: "MARKET", version: "3", effectiveFrom: "2027-06-01", requiredFields: ["legalName", "dateOfBirth", "email"] }),
      ],
    });
    expect(r.requiredFields).toContain("dateOfBirth");
    expect(r.requiredFields).not.toContain("email");
    expect(r.version).toContain("MARKET@2");
  });
  it("invalid effectiveFrom throws", () => {
    expect(() => resolveRegistrationPolicy({ vertical: "clinic", workflow: "standard", asOf: ASOF, slices: [slice({ effectiveFrom: "soon" })] })).toThrow(/POLICY_SLICE_INVALID/);
  });
  it("missing or invalid asOf throws", () => {
    expect(() => resolveRegistrationPolicy({ vertical: "clinic", workflow: "standard", asOf: "" as string, slices: [] })).toThrow(/POLICY_AS_OF_INVALID/);
  });
  it("same-layer same-effectiveFrom duplicates are ambiguous and rejected regardless of order", () => {
    const a = slice({ layer: "ORGANIZATION", version: "a", requiredFields: ["email"] });
    const b = slice({ layer: "ORGANIZATION", version: "b", requiredFields: [] });
    expect(() => resolveRegistrationPolicy({ vertical: "clinic", workflow: "standard", asOf: ASOF, slices: [a, b] })).toThrow(/POLICY_AMBIGUOUS/);
    expect(() => resolveRegistrationPolicy({ vertical: "clinic", workflow: "standard", asOf: ASOF, slices: [b, a] })).toThrow(/POLICY_AMBIGUOUS/);
  });
  it("expired slice (effectiveUntil) is ignored", () => {
    const r = resolveRegistrationPolicy({
      vertical: "clinic", workflow: "standard", asOf: ASOF,
      slices: [slice({ layer: "ORGANIZATION", effectiveUntil: "2026-06-01", requiredFields: ["email"] })],
    });
    expect(r.requiredFields).not.toContain("email");
  });
  it("derive re-checks context: forged policy with Mode G for clinic is rejected", () => {
    const forged = { version: "x", layers: [], allowedModes: ["G_ANONYMOUS_RETAIL" as const, "B_STANDARD" as const], requiredFields: [], visibleFields: [], acceptedDocumentTypes: [], fieldVisibility: {} } as never;
    const d = deriveEligibleRegistrationModes({ vertical: "clinic", workflow: "standard", policy: forged, requestedMode: "G_ANONYMOUS_RETAIL" });
    expect(d.selected).toBeNull();
    expect(d.eligible).not.toContain("G_ANONYMOUS_RETAIL");
  });
  it("derive: pharmacy prescription workflow never offers Mode G even if policy says so", () => {
    const forged = { version: "x", layers: [], allowedModes: ["G_ANONYMOUS_RETAIL" as const], requiredFields: [], visibleFields: [], acceptedDocumentTypes: [], fieldVisibility: {} } as never;
    const d = deriveEligibleRegistrationModes({ vertical: "pharmacy", workflow: "prescription_dispense", policy: forged });
    expect(d.eligible).toEqual([]);
  });
  it("derive: garbage mode strings are dropped", () => {
    const forged = { version: "x", layers: [], allowedModes: ["Z_ROOT" as never, "B_STANDARD" as const], requiredFields: [], visibleFields: [], acceptedDocumentTypes: [], fieldVisibility: {} } as never;
    expect(deriveEligibleRegistrationModes({ vertical: "clinic", workflow: "standard", policy: forged }).eligible).toEqual(["B_STANDARD"]);
  });
});

describe("B3 no-phone registration", () => {
  const nameOnly = { nameEn: "Mona Ali" };
  for (const v of ["clinic", "dental", "kiorly"] as Vertical[]) {
    it(`quick registration without a phone is allowed (${v})`, () => {
      const a = assessRegistrationMode(nameOnly, v, "A_QUICK_LOCAL");
      expect(a.blocking).toBe(false);
      expect(a.missingRequired).not.toContain("mobile");
    });
  }
  it("standard workflow accepts an attested no-phone reason but not an arbitrary string", () => {
    const rec = { nameEn: "Mona Ali", noMobileReason: "PATIENT_HAS_NONE" as const };
    expect(assessCompleteness(rec, DEFAULT_ONBOARDING_POLICIES.clinic, "standard").missingRequired).not.toContain("mobile");
    expect(assessCompleteness({ nameEn: "x", noMobileReason: "whatever" as never }, DEFAULT_ONBOARDING_POLICIES.clinic, "standard").missingRequired).toContain("mobile");
  });
  it("no-phone reason never satisfies mobileVerified (L3)", () => {
    const rec = { nameEn: "Mona", noMobileReason: "PATIENT_HAS_NONE" as const, nationalId: "1", nationalIdCountry: "EG" };
    expect(assessCompleteness(rec, DEFAULT_ONBOARDING_POLICIES.clinic, "high_assurance").blocking).toBe(true);
  });
  it("lab and radiology keep their clinical minimum in quick mode", () => {
    expect(assessRegistrationMode(nameOnly, "lab", "A_QUICK_LOCAL").missingRequired).toEqual(expect.arrayContaining(["sex", "dobOrApproxAge"]));
    expect(assessRegistrationMode(nameOnly, "radiology", "A_QUICK_LOCAL").missingRequired).toEqual(expect.arrayContaining(["dob", "sex"]));
  });
});
