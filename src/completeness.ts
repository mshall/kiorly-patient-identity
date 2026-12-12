import { parseIsoDate } from "./dates.js";
import type { PatientRecord } from "./matching.js";

/*
 * Registration levels:
 *  L1 QUICK     the minimum to serve the patient safely in this vertical
 *  L2 STANDARD  normal registration
 *  L3 VERIFIED  an identity document captured and a verified mobile (document capture is NOT government verification)
 *  L4 EXTENDED  address and emergency contact on top
 * Levels are cumulative: a record is at level N when it has every field required for L1..N.
 * `approxAgeYears` satisfies only the "dobOrApproxAge" requirement and never the "dob" requirement.
 */

export type RegistrationLevel = "L1" | "L2" | "L3" | "L4";
export type AchievedLevel = "NONE" | RegistrationLevel;
export type Vertical =
  | "clinic"
  | "pharmacy"
  | "lab"
  | "radiology"
  | "hospital"
  | "kiorly"
  | "kiorex" // deprecated alias of "kiorly", still accepted on input
  | "dental"
  | "nurse";

/**
 * Progressive registration modes (EMPI programme §10).
 * Mapped onto existing L1–L4 + workflow rules — do not duplicate policy engines.
 */
export type RegistrationMode =
  | "A_QUICK_LOCAL"
  | "B_STANDARD"
  | "C_HIGH_ASSURANCE"
  | "D_TEMPORARY_UNKNOWN"
  | "E_AUTHORIZED_REPRESENTATIVE"
  | "F_INTERNATIONAL"
  | "G_ANONYMOUS_RETAIL";

export type RequirementField =
  | "name" | "dob" | "dobOrApproxAge" | "sex" | "mobile" | "mobileVerified" | "identityDocument" | "address" | "emergencyContact"
  | "serviceLocation" | "representative" | "travelDocument";

export interface CompletenessRecord extends PatientRecord {
  address?: { governorate?: string; locality?: string; line?: string };
  emergencyContact?: { name?: string; phoneE164?: string };
}

export interface WorkflowRule {
  /** false = no patient record is needed at all (e.g. pharmacy retail OTC). Never blocking. */
  patientRequired: boolean;
  /** Level that must be reached for the workflow to proceed. Default L1. */
  requiredLevel?: RegistrationLevel;
  /** When set, replaces the level based requirement with exactly these fields. */
  requiredFields?: RequirementField[];
  /** Emergency style: never blocks; below the requirement the record is provisional. */
  neverBlocking?: boolean;
  /** Fields that make a provisional record usable (documentation only; emergency: sex + approximate age). */
  provisionalFields?: RequirementField[];
}

export interface VerticalOnboardingPolicy {
  vertical: Vertical;
  levels: Record<RegistrationLevel, RequirementField[]>;
  workflows: Record<string, WorkflowRule>;
  defaultWorkflow: string;
}

export interface CompletenessAssessment {
  level: AchievedLevel;
  /** Fields still missing for each higher level (cumulative from what is already missing). */
  missingFor: { L2: RequirementField[]; L3: RequirementField[]; L4: RequirementField[] };
  /** Fields missing for the workflow's own requirement. */
  missingRequired: RequirementField[];
  blocking: boolean;
  provisional: boolean;
  /** True when an explicit workflow is not defined in the policy: always blocking (no silent fallback). */
  unknownWorkflow?: boolean;
  /** True when the policy tried to make a patientless workflow outside pharmacy retail_otc: always blocking. */
  patientlessNotPermitted?: boolean;
}

const nonEmpty = (s?: string) => typeof s === "string" && s.trim().length > 0;

/** Attested reasons a patient legitimately has no mobile of their own. Never satisfies mobileVerified. */
export type NoMobileReason = "PATIENT_HAS_NONE" | "PATIENT_DECLINED" | "USES_CAREGIVER_PHONE";
const NO_MOBILE_REASONS: readonly string[] = ["PATIENT_HAS_NONE", "PATIENT_DECLINED", "USES_CAREGIVER_PHONE"];

export interface CompletenessRecordExtended extends CompletenessRecord {
  noMobileReason?: NoMobileReason;
  serviceLocation?: { country?: string; line?: string; locality?: string };
  representative?: { name?: string; relationship?: string; authorityType?: string };
  travelDocument?: { type?: string; number?: string; issuingCountry?: string };
}

const CHECKS: Record<RequirementField, (r: CompletenessRecordExtended) => boolean> = {
  name: (r) => nonEmpty(r.nameAr) || nonEmpty(r.nameEn),
  dob: (r) => parseIsoDate(r.dob) !== null,
  dobOrApproxAge: (r) => parseIsoDate(r.dob) !== null || (typeof r.approxAgeYears === "number" && r.approxAgeYears >= 0 && r.approxAgeYears <= 120),
  sex: (r) => r.sex === "male" || r.sex === "female" || r.sex === "other",
  mobile: (r) => nonEmpty(r.mobileE164) || (typeof r.noMobileReason === "string" && NO_MOBILE_REASONS.includes(r.noMobileReason)),
  mobileVerified: (r) => nonEmpty(r.mobileE164) && r.mobileVerified === true,
  identityDocument: (r) => (nonEmpty(r.nationalId) && nonEmpty(r.nationalIdCountry)) || (nonEmpty(r.passportNo) && nonEmpty(r.passportCountry)),
  address: (r) => !!r.address && (nonEmpty(r.address.governorate) || nonEmpty(r.address.locality) || nonEmpty(r.address.line)),
  emergencyContact: (r) => !!r.emergencyContact && (nonEmpty(r.emergencyContact.phoneE164) || nonEmpty(r.emergencyContact.name)),
  serviceLocation: (r) => !!r.serviceLocation && (nonEmpty(r.serviceLocation.line) || nonEmpty(r.serviceLocation.locality)),
  representative: (r) => !!r.representative && nonEmpty(r.representative.name) && nonEmpty(r.representative.relationship),
  travelDocument: (r) => !!r.travelDocument && nonEmpty(r.travelDocument.number) && nonEmpty(r.travelDocument.issuingCountry),
};

export function hasField(r: CompletenessRecordExtended, f: RequirementField): boolean {
  return CHECKS[f](r);
}

const missing = (r: CompletenessRecordExtended, fields: RequirementField[]) => [...new Set(fields)].filter((f) => !CHECKS[f](r));

const LEVEL_ORDER: RegistrationLevel[] = ["L1", "L2", "L3", "L4"];

function cumulative(policy: VerticalOnboardingPolicy, upTo: RegistrationLevel): RequirementField[] {
  const out: RequirementField[] = [];
  for (const l of LEVEL_ORDER) { out.push(...policy.levels[l]); if (l === upTo) break; }
  return out;
}

const STANDARD_WORKFLOWS: Record<string, WorkflowRule> = {
  standard: { patientRequired: true },
  emergency: { patientRequired: true, neverBlocking: true, requiredFields: ["sex", "dobOrApproxAge"], provisionalFields: ["sex", "dobOrApproxAge"] },
};

export const DEFAULT_ONBOARDING_POLICIES: Record<Vertical, VerticalOnboardingPolicy> = {
  clinic: {
    vertical: "clinic", defaultWorkflow: "standard",
    levels: { L1: ["name", "mobile"], L2: ["dob", "sex"], L3: ["identityDocument", "mobileVerified"], L4: ["address", "emergencyContact"] },
    workflows: { ...STANDARD_WORKFLOWS, walk_in_quick: { patientRequired: true, requiredFields: ["name"] } },
  },
  pharmacy: {
    vertical: "pharmacy", defaultWorkflow: "prescription_dispense",
    levels: { L1: ["name"], L2: ["mobile", "dobOrApproxAge", "sex"], L3: ["identityDocument", "mobileVerified", "dob"], L4: ["address", "emergencyContact"] },
    workflows: {
      // Retail OTC sale: no patient needed at all.
      retail_otc: { patientRequired: false },
      prescription_dispense: { patientRequired: true, requiredLevel: "L1" },
      emergency: STANDARD_WORKFLOWS.emergency!,
    },
  },
  lab: {
    vertical: "lab", defaultWorkflow: "standard",
    // Reference ranges depend on age and sex: both are needed even for a quick registration.
    levels: { L1: ["name", "sex", "dobOrApproxAge"], L2: ["dob", "mobile"], L3: ["identityDocument", "mobileVerified"], L4: ["address", "emergencyContact"] },
    workflows: { ...STANDARD_WORKFLOWS },
  },
  radiology: {
    vertical: "radiology", defaultWorkflow: "standard",
    // Study identity (DICOM patient name, birth date, sex) needs a real date of birth at L1: an approximate age is not enough.
    levels: { L1: ["name", "dob", "sex"], L2: ["mobile"], L3: ["identityDocument", "mobileVerified"], L4: ["address", "emergencyContact"] },
    workflows: { ...STANDARD_WORKFLOWS },
  },
  hospital: {
    vertical: "hospital", defaultWorkflow: "standard",
    levels: { L1: ["name", "sex", "dobOrApproxAge"], L2: ["dob", "mobile"], L3: ["identityDocument", "mobileVerified"], L4: ["address", "emergencyContact"] },
    workflows: { ...STANDARD_WORKFLOWS },
  },
  kiorly: {
    vertical: "kiorly", defaultWorkflow: "standard",
    levels: { L1: ["name", "mobile"], L2: ["dob", "sex"], L3: ["identityDocument", "mobileVerified"], L4: ["address", "emergencyContact"] },
    workflows: { ...STANDARD_WORKFLOWS },
  },
  kiorex: {  // deprecated alias, same policy as kiorly
    vertical: "kiorex", defaultWorkflow: "standard",
    levels: { L1: ["name", "mobile"], L2: ["dob", "sex"], L3: ["identityDocument", "mobileVerified"], L4: ["address", "emergencyContact"] },
    workflows: { ...STANDARD_WORKFLOWS },
  },
  dental: {
    vertical: "dental", defaultWorkflow: "standard",
    levels: { L1: ["name", "mobile"], L2: ["dob", "sex"], L3: ["identityDocument", "mobileVerified"], L4: ["address", "emergencyContact"] },
    workflows: {
      ...STANDARD_WORKFLOWS,
      walk_in_quick: { patientRequired: true, requiredFields: ["name"] },
      guardian_dependent: { patientRequired: true, requiredFields: ["name", "dobOrApproxAge", "representative"] },
    },
  },
  nurse: {
    vertical: "nurse", defaultWorkflow: "home_visit",
    levels: { L1: ["name", "dobOrApproxAge", "serviceLocation"], L2: ["mobile", "sex"], L3: ["identityDocument", "mobileVerified", "emergencyContact"], L4: ["address"] },
    workflows: {
      ...STANDARD_WORKFLOWS,
      home_visit: { patientRequired: true, requiredFields: ["name", "dobOrApproxAge", "serviceLocation"] },
      guardian_dependent: { patientRequired: true, requiredFields: ["name", "dobOrApproxAge", "representative", "serviceLocation"] },
    },
  },
};

/** Mode → workflow hint for assessCompleteness. */
export const REGISTRATION_MODE_WORKFLOW: Record<RegistrationMode, string> = {
  A_QUICK_LOCAL: "walk_in_quick",
  B_STANDARD: "standard",
  C_HIGH_ASSURANCE: "high_assurance",
  D_TEMPORARY_UNKNOWN: "emergency",
  E_AUTHORIZED_REPRESENTATIVE: "guardian_dependent",
  F_INTERNATIONAL: "international",
  G_ANONYMOUS_RETAIL: "retail_otc",
};

/** Attach high-assurance / international workflows onto a policy without mutating the default table. */
export function withRegistrationModes(policy: VerticalOnboardingPolicy): VerticalOnboardingPolicy {
  return {
    ...policy,
    workflows: {
      ...policy.workflows,
      // Quick local registration never requires a phone: L1 minus mobile (clinical minimums like sex/age stay).
      walk_in_quick: policy.workflows.walk_in_quick ?? {
        patientRequired: true,
        requiredFields: policy.levels.L1.filter((f) => f !== "mobile"),
      },
      high_assurance: { patientRequired: true, requiredLevel: "L3" },
      international: { patientRequired: true, requiredFields: ["name", "dob", "travelDocument"] },
      guardian_dependent: policy.workflows.guardian_dependent ?? {
        patientRequired: true,
        requiredFields: ["name", "dobOrApproxAge", "representative"],
      },
      // Anonymous retail exists ONLY in the pharmacy policy. Never added for other verticals.
      ...(policy.vertical === "pharmacy" ? { retail_otc: policy.workflows.retail_otc ?? { patientRequired: false } } : {}),
      emergency: policy.workflows.emergency ?? STANDARD_WORKFLOWS.emergency!,
    },
  };
}

/**
 * Server-side registration mode assessment.
 * Mode G (anonymous retail) is eligible only for pharmacy; other verticals cannot use it as a bypass.
 * Callers must not treat a client-chosen mode as authoritative without this check.
 */
export function assessRegistrationMode(
  record: CompletenessRecordExtended,
  vertical: Vertical,
  mode: RegistrationMode,
): CompletenessAssessment {
  if (mode === "G_ANONYMOUS_RETAIL" && vertical !== "pharmacy") {
    const base = DEFAULT_ONBOARDING_POLICIES[vertical];
    const policy = withRegistrationModes(base);
    const denied = assessCompleteness(record, policy, "standard");
    return {
      ...denied,
      blocking: true,
      provisional: false,
      missingRequired: denied.missingRequired.length
        ? denied.missingRequired
        : (["name"] as RequirementField[]),
    };
  }
  const base = DEFAULT_ONBOARDING_POLICIES[vertical];
  const policy = withRegistrationModes(base);
  return assessCompleteness(record, policy, REGISTRATION_MODE_WORKFLOW[mode]);
}

/** True when Mode G may be offered for this product/workflow (pharmacy OTC only). */
export function isAnonymousRetailEligible(vertical: Vertical, workflow?: string): boolean {
  if (vertical !== "pharmacy") return false;
  if (!workflow) return false;
  return workflow === "retail_otc" || workflow === REGISTRATION_MODE_WORKFLOW.G_ANONYMOUS_RETAIL;
}

/**
 * Assesses a record against a vertical policy and workflow.
 * `blocking` = the workflow cannot proceed. It is false when no patient is required, and ALWAYS false for `neverBlocking` workflows (emergency).
 * `provisional` = a patient is needed but the requirement is not yet met and the workflow allows proceeding anyway.
 */
export function assessCompleteness(record: CompletenessRecordExtended, policy: VerticalOnboardingPolicy, workflow?: string): CompletenessAssessment {
  let level: AchievedLevel = "NONE";
  for (const l of LEVEL_ORDER) {
    if (missing(record, cumulative(policy, l)).length === 0) level = l; else break;
  }
  const missingFor = {
    L2: missing(record, cumulative(policy, "L2")),
    L3: missing(record, cumulative(policy, "L3")),
    L4: missing(record, cumulative(policy, "L4")),
  };
  const name = workflow ?? policy.defaultWorkflow;
  const found = Object.prototype.hasOwnProperty.call(policy.workflows, name) ? policy.workflows[name] : undefined;
  if (!found) {
    // No silent fallback to the default workflow for an explicit unknown name.
    return { level, missingFor, missingRequired: missing(record, cumulative(policy, "L1")), blocking: true, provisional: false, unknownWorkflow: true };
  }
  const rule: WorkflowRule = found;
  if (!rule.patientRequired && !(policy.vertical === "pharmacy" && name === REGISTRATION_MODE_WORKFLOW.G_ANONYMOUS_RETAIL)) {
    return { level, missingFor, missingRequired: missing(record, cumulative(policy, "L1")), blocking: true, provisional: false, patientlessNotPermitted: true };
  }
  if (!rule.patientRequired) return { level, missingFor, missingRequired: [], blocking: false, provisional: false };
  const need = rule.requiredFields ?? cumulative(policy, rule.requiredLevel ?? "L1");
  const missingRequired = missing(record, need);
  const unmet = missingRequired.length > 0;
  if (rule.neverBlocking) return { level, missingFor, missingRequired, blocking: false, provisional: unmet };
  return { level, missingFor, missingRequired, blocking: unmet, provisional: false };
}
