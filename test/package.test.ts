import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";

describe("package surface", () => {
  it("exports the version and every module's main functions", () => {
    expect(api.PATIENT_IDENTITY_VERSION).toBe("0.8.0");
    const required = [
      "toAsciiDigits", "stripNonDigits", "normalizeArabicName", "tokenizeName", "normalizeLatinName", "transliterationKeys", "arabicToLatinKey",
      "normalizeEgyptianMobile", "normalizePhone", "getCountryAdapter", "registerCountryAdapter", "EG_GOVERNORATES", "rankCandidates", "matchRecords",
      "matchToFhirParameters", "toFhirPatient", "DEFAULT_MATCH_POLICY", "blindIndex", "maskNationalId", "maskPhone", "maskName",
      "assessCompleteness", "DEFAULT_ONBOARDING_POLICIES", "extractFromSpeechTranscript", "extractFromEgyptianIdOcr", "extractFromInsuranceCardOcr",
      "issuePassportToken", "verifyPassportToken", "issueRegistrationLink", "verifyRegistrationLink", "suggestColumnMapping", "validateImportRow",
      "planImport", "assertNoPii", "EVENT_SCHEMAS", "canActFor", "isMinor", "dependentTransitionDue",
      "generateKupid", "isKupid", "assessAssurance", "evaluateLinkingAuthorization", "assessRegistrationMode", "resolutionStateFromMatch",
      "EmpiRegistry", "assessAssuranceNow", "InMemoryEmpiPersistence", "EmpiInvariantError", "REGISTRATION_FIELD_CATALOGUE", "resolveRegistrationPolicy", "deriveEligibleRegistrationModes",
      "HashChain", "ProvenanceLedger", "DuplicateReviewQueue", "AccessHistoryLog", "EmergencyAccessGovernor", "verifyPropagation",
    ];
    for (const name of required) expect(api, name).toHaveProperty(name);
  });
  it("is pure: the source imports no network, fs or process.env", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    for (const f of readdirSync(new URL("../src", import.meta.url))) {
      const text = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
      expect(text, f).not.toMatch(/from "node:(fs|http|https|net|child_process|dns|os)"|process\.env|fetch\(|Date\.now\(|new Date\(\)|Math\.random/);
    }
  });
  it("the CommonJS require path is resolvable from the source package manifest", () => {
    const req = createRequire(import.meta.url);
    expect(req("../package.json").name).toBe("@kiorly/patient-identity");
  });
});
