/*
 * S16 identity scenarios on SYNTHETIC persons only (no real names, numbers or records), local, in memory, fixed clock.
 * Each `describe` is named with the requirement row it evidences. Every scenario runs the real engine modules end to end.
 */
import { describe, expect, it } from "vitest";
import {
  AccessHistoryLog, ClaimEngine, DuplicateReviewQueue, EmergencyAccessGovernor, EmpiInvariantError, EmpiRegistry, IdentifierRegistry,
  InMemoryEmpiPersistence, ProvenanceLedger, REQUIRED_SURFACES, RecoveryService, applyTransition, assessAssurance, assessRegistrationMode, blindIndex,
  canActFor, evaluateLinkingAuthorization, generateKupid, isMinor, matchRecords, newLifecycle, verifyPropagation,
  type HistoricalRecordInput, type PatientRecord, type Relationship, type SurfaceAdapter, EMERGENCY_DEFAULT_POLICY,
} from "../src/index.js";

const T0 = "2026-12-25T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const kupid = (n: number) => generateKupid(() => Buffer.alloc(16, n));
let counter = 0;
const newId = (prefix: string) => `${prefix}${(++counter).toString(36).padStart(10, "0")}AAAAAAAAAAAA`.slice(0, prefix.length + 22);
const KEY = "unit-test-blind-index-key-0123456789";
const dg = (value: string, purpose: string) => blindIndex(value, KEY, purpose)!;
const cleanAdapters = (): SurfaceAdapter[] => REQUIRED_SURFACES.map((surface) => ({ surface, apply: async () => {}, stillReferencesStale: async () => false }));

function claimWorld(rows: HistoricalRecordInput[]) {
  const ids = new IdentifierRegistry(newId);
  const eng = new ClaimEngine(ids, { blindKey: KEY, newId, maxAttempts: 5, windowSeconds: 3600 });
  eng.importHistoricalRecords("EG", "org_x", rows);
  return { ids, eng };
}
const claimIn = (claimId: string, claimantPersonRef: string, presented: object, over: object = {}) =>
  ({ claimId, claimantPersonRef, claimantAssurance: "IA3" as const, method: "INVITATION" as const, market: "EG", orgRef: "org_x", possessionVerified: true, presented, now: at(1), ...over });

const memberA: HistoricalRecordInput = { sourceRowId: "1", localNumber: "A1", nationalId: "29001011234567", mobile: "01012345678", dob: "1990-01-01", displayName: "Synthetic Person One" };

describe("S16-R001 separation: authentication, person identity, roles, relationship and purpose are separate things", () => {
  it("an authenticated account is not a person, a person is not a role, a relationship grants nothing by itself, access needs a purpose-bound basis", () => {
    const ids = new IdentifierRegistry(newId);
    const P = kupid(1), Dep = kupid(2);
    // authentication: an issuer+subject binds to a person; the same subject string at another issuer is another account
    ids.bindAccount("issuer_a", "sub-1", P, T0);
    expect(ids.resolveAccount("issuer_b", "sub-1")).toBeNull();
    // one account manages two distinct persons: managing is not being
    ids.addManagedPerson("issuer_a", "sub-1", Dep);
    expect(ids.personsManagedBy("issuer_a", "sub-1").sort()).toEqual([P, Dep].sort());
    expect(ids.resolveAccount("issuer_a", "sub-1")).toBe(P);
    // lifecycle dimensions move independently: an active account does not imply a verified identity
    const ctx = (n: number) => ({ entryId: `e${n}`, now: at(n), actorRef: "system", source: "test", reason: "signup" });
    let rec = applyTransition(newLifecycle(P), "registration", "STARTED", ctx(1));
    rec = applyTransition(rec, "registration", "COMPLETED", ctx(2));
    rec = applyTransition(rec, "account", "ACTIVATED", ctx(3));
    expect(rec.states.account).toBe("ACTIVATED");
    expect(rec.states.providerLinkage).toBe("NONE"); // an account is not a clinical link
    expect(rec.assurance).toBe("IA0"); // and not an identity proof
    // relationship alone: a type with no grant allows nothing
    const rel: Relationship = { type: "LEGAL_GUARDIAN", patientId: Dep, relatedPersonId: P, grants: [] };
    expect(canActFor(rel, "VIEW_RECORDS", T0)).toEqual({ allowed: false, code: "SCOPE_NOT_GRANTED" });
    // identity link never grants clinical access
    const link = evaluateLinkingAuthorization({ matchOutcome: "VERIFIED_EXISTING", assurance: "IA4", linkingAuthorized: true, centralMatchingPermitted: true, clinicalAccessRequested: true });
    expect(link.mayGrantClinicalAccess).toBe(false);
    expect(link.blockers).toContain("clinical_access_requires_separate_authorization");
    // access: a read needs a basis and a purpose; without them it is a recorded denial, not an implicit allow
    const hist = new AccessHistoryLog();
    expect(() => hist.record({ accessId: "x", personRef: Dep, actorRef: "u1", actorRole: "CLINICIAN", orgRef: "org_x", purpose: "TREATMENT", channel: "VIEW", resourceKind: "REPORT", outcome: "ALLOWED", at: T0 })).toThrow("ALLOWED_ACCESS_NEEDS_A_BASIS");
    expect(() => hist.record({ accessId: "x", personRef: Dep, actorRef: "u1", actorRole: "CLINICIAN", orgRef: "org_x", purpose: "", channel: "VIEW", resourceKind: "REPORT", outcome: "DENIED", denialCode: "NO_GRANT", at: T0 })).toThrow("ACCESS_RECORD_INCOMPLETE");
  });
});

describe("S16-R029 recycled number", () => {
  it("a number reassigned to a stranger cannot claim, recover or merge the previous holder's identity", async () => {
    const { eng } = claimWorld([memberA]);
    const stranger = kupid(51);
    // 1. the stranger now owns the number and receives the invitation: possession plus the number alone never links
    eng.submitClaim(claimIn("r1", stranger, { mobile: "01012345678" }));
    expect(eng.claims.get("r1")!.status).toBe("REJECTED");
    eng.submitClaim(claimIn("r2", stranger, { mobile: "01012345678", dob: "1999-09-09" }));
    expect(eng.claims.get("r2")!.status).toBe("REJECTED"); // wrong date of birth is not a second factor
    expect(eng.getConfirmation("r2", stranger)).toBeNull();
    // 2. recovery through the recycled SIM: a contact reassignment is flagged, and OTP-level proof cannot recover the account
    const rec = new RecoveryService();
    const numberBlind = dg("01012345678", "mobile");
    expect(rec.contactReassignmentSuspected(numberBlind, ["acc_previous_holder", "acc_stranger"])).toBe(true);
    rec.openCase({ caseId: "rc1", accountRef: "acc_previous_holder", kind: "REASSIGNED_SIM", now: T0 });
    expect(rec.completeVerification("rc1", "IA2", true, null, T0).status).toBe("DENIED");
    expect(rec.state("acc_previous_holder").frozen).toBe(false);
    // 3. matching: same number, different person, never a candidate for merge
    const prev: PatientRecord = { id: "prev", nameEn: "Synthetic Person One", dob: "1990-01-01", sex: "female", mobileE164: "+201012345678", nationalId: "29001011234567", nationalIdCountry: "EG" };
    const newHolder: PatientRecord = { id: "new", nameEn: "Another Synthetic Holder", dob: "1999-09-09", sex: "male", mobileE164: "+201012345678" };
    const m = matchRecords(newHolder, prev);
    expect(m.outcome).toBe("NO_MATCH");
    expect(m.reasons.find((r) => r.attribute === "mobile")?.result).toBe("agree");
    const queue = new DuplicateReviewQueue();
    expect(() => queue.enqueue({ caseId: "dq", personA: kupid(52), personB: kupid(53), match: m, now: T0 })).toThrow("NOT_A_REVIEWABLE_MATCH");
  });
});

describe("S16-R030 changed contact", () => {
  it("a person who changes phone stays the same identity: no conflict, cooled and announced recovery, new value recorded with its source, old kept", () => {
    // matching: same national id and name, new phone -> still verified, phone disagreement is not an identity conflict
    const before: PatientRecord = { id: "p", nationalId: "29001011234567", nationalIdCountry: "EG", nameEn: "Synthetic Person One", dob: "1990-01-01", mobileE164: "+201012345678" };
    const after: PatientRecord = { ...before, id: undefined, mobileE164: "+201112223399" };
    const m = matchRecords(after, before);
    expect(m.outcome).toBe("VERIFIED_EXISTING");
    // provenance: the phone history shows both values, the new one from a stronger source wins
    const P = kupid(61);
    const prov = new ProvenanceLedger();
    prov.record({ assertionId: "ph1", personRef: P, attribute: "mobile", valueDigest: dg("01012345678", "mobile"), sourceKind: "STAFF_ENTERED", sourceRef: "org_x:reception", observedAt: at(0) }, at(1));
    prov.record({ assertionId: "ph2", personRef: P, attribute: "mobile", valueDigest: dg("01112223399", "mobile"), sourceKind: "OTP_VERIFIED", sourceRef: "passport:otp", observedAt: at(10) }, at(11));
    expect(prov.current(P, "mobile").winner!.assertionId).toBe("ph2");
    expect(prov.lineage(P, "mobile")).toHaveLength(2);
    // recovery: independent evidence, 72 h cooling, old contact told, nothing can be shared meanwhile
    const rec = new RecoveryService();
    rec.openCase({ caseId: "cc1", accountRef: "acc_1", kind: "CHANGED_PHONE", now: T0 });
    expect(rec.completeVerification("cc1", "IA3", true, dg("01112223399", "mobile"), T0).status).toBe("COOLING");
    expect(rec.notices.find((n) => n.template === "CONTACT_CHANGE_STARTED")).toMatchObject({ includeOldContact: true, containsPhi: false });
    expect(() => rec.assertMayShare("acc_1", at(60))).toThrow("CONTACT_CHANGE_COOLING");
    // the account binding to the person is unchanged by a contact change
    const ids = new IdentifierRegistry(newId);
    ids.bindAccount("issuer_a", "sub-9", P, T0);
    expect(ids.resolveAccount("issuer_a", "sub-9")).toBe(P);
  });
});

describe("S16-R031 minor without phone", () => {
  it("a child with no phone is registered under a representative, matched without a phone, and the record needs review before a claim links it", () => {
    const now = "2026-12-25T00:00:00Z";
    expect(isMinor("2016-09-01", now)).toBe(true);
    // registration: guardian_dependent needs name, age and representative, not a mobile number
    const child = { nameEn: "Synthetic Child One", dob: "2016-09-01", representative: { name: "Synthetic Guardian", relationship: "PARENT" } };
    const a = assessRegistrationMode(child, "clinic", "E_AUTHORIZED_REPRESENTATIVE");
    expect(a.blocking).toBe(false);
    expect(a.missingRequired).toEqual([]);
    const noRep = assessRegistrationMode({ nameEn: "Synthetic Child One", dob: "2016-09-01" }, "clinic", "E_AUTHORIZED_REPRESENTATIVE");
    expect(noRep.missingRequired).toContain("representative");
    // matching works on name and date of birth, and without a strong identifier it can never be verified
    const m = matchRecords({ nameEn: "Synthetic Child One", dob: "2016-09-01", sex: "male" }, { id: "c", nameEn: "Synthetic Child One", dob: "2016-09-01", sex: "male" });
    expect(m.outcome).not.toBe("VERIFIED_EXISTING");
    // the guardian acts only inside explicit grants
    const rel: Relationship = { type: "PARENT", patientId: kupid(71), relatedPersonId: kupid(72), grants: [{ scope: "BOOK_APPOINTMENTS" }] };
    expect(canActFor(rel, "BOOK_APPOINTMENTS", now).allowed).toBe(true);
    expect(canActFor(rel, "VIEW_RECORDS", now)).toEqual({ allowed: false, code: "SCOPE_NOT_GRANTED" });
    // a sensitive (minor's) file claimed without a verified document goes to restricted review, never straight to a link
    const { eng } = claimWorld([{ sourceRowId: "9", localNumber: "C9", nationalId: "31609011234567", dob: "2016-09-01", displayName: "Synthetic Child One", sensitive: true }]);
    eng.submitClaim(claimIn("m1", kupid(73), { nationalId: "31609011234567", dob: "2016-09-01" }));
    expect(eng.claims.get("m1")!.status).toBe("UNDER_REVIEW");
    expect(eng.claims.get("m1")!.reviewReason).toBe("SENSITIVE_RECORD_NEEDS_DOCUMENT");
  });
});

describe("S16-R032 missing identity documents", () => {
  it("care is never blocked; the record stays provisional and unlinked until a document at IA3 binds it", async () => {
    const r = assessRegistrationMode({ sex: "unknown" }, "clinic", "D_TEMPORARY_UNKNOWN");
    expect(r.blocking).toBe(false);
    expect(r.provisional).toBe(true);
    // without documents the assurance cannot reach IA3, so linking is refused
    const low = assessAssurance({ evidence: ["contact_otp", "self_reported"] });
    expect(["IA0", "IA1", "IA2"]).toContain(low.level);
    const gate = evaluateLinkingAuthorization({ matchOutcome: "VERIFIED_EXISTING", assurance: low.level, linkingAuthorized: true, centralMatchingPermitted: true });
    expect(gate.mayCreateProviderPatientLink).toBe(false);
    expect(gate.blockers).toContain("verified_match_requires_ia3_for_cross_provider_link");
    // registry: binding an authoritative document without IA3 evidence is refused
    const reg = new EmpiRegistry(new InMemoryEmpiPersistence());
    const master = await reg.createMaster(T0);
    const doc = { documentId: "d1", kupid: master.kupid, namespace: "EG:NATIONAL_ID", valueBlindIndex: dg("29001011234567", "nid"), boundAt: T0 };
    await expect(reg.bindAuthoritativeDocument(doc as never, low, T0)).rejects.toMatchObject({ code: "DOCUMENT_ASSURANCE_TOO_LOW" });
    // once real document evidence exists the same person can be linked
    const strong = assessAssurance({
      evidence: [], asOf: T0, expectedSubjectRef: master.kupid,
      evidenceRecords: ["document_examined", "holder_verified_in_person", "fraud_controls_passed"].map((kind) => ({
        kind, subjectRef: master.kupid, source: "org_x:desk", verifiedAt: at(-60), holderBound: true, recordId: `rec_${kind}`,
      })) as never,
    });
    expect(["IA3", "IA4"]).toContain(strong.level);
    const ok = evaluateLinkingAuthorization({ matchOutcome: "VERIFIED_EXISTING", assurance: strong.level, linkingAuthorized: true, centralMatchingPermitted: true });
    expect(ok.mayCreateProviderPatientLink).toBe(true);
    expect(ok.mayGrantClinicalAccess).toBe(false);
  });
});

describe("S16-R033 similar names", () => {
  it("twins and siblings are never merged on name; a spelling variant of one person reaches two human reviewers, who may then merge through maker-checker", async () => {
    // twins: same surname, dob and phone, different given names and national ids -> NO_MATCH, never queued
    const t1: PatientRecord = { id: "t1", nationalId: "30301011234561", nationalIdCountry: "EG", nameEn: "Adam Karim Mohamed Saeed", dob: "2003-01-01", mobileE164: "+201112223334" };
    const t2: PatientRecord = { id: "t2", nationalId: "30301011234572", nationalIdCountry: "EG", nameEn: "Yassin Karim Mohamed Saeed", dob: "2003-01-01", mobileE164: "+201112223334" };
    const twins = matchRecords(t1, t2);
    expect(twins.outcome).toBe("NO_MATCH");
    const q = new DuplicateReviewQueue();
    expect(() => q.enqueue({ caseId: "tw", personA: kupid(81), personB: kupid(82), match: twins, now: T0 })).toThrow("NOT_A_REVIEWABLE_MATCH");
    // the same person typed two ways: a candidate, not a merge
    const a: PatientRecord = { id: "a", nameEn: "Mona Ibrahim Said Omar", dob: "1988-04-10", sex: "female", mobileE164: "+201112223334" };
    const b: PatientRecord = { id: "b", nameEn: "Mona Ibraheem Saeed Omar", dob: "1988-04-10", sex: "female", mobileE164: "+201112223334" };
    const variant = matchRecords(b, a);
    expect(variant.outcome).not.toBe("NO_MATCH");
    const [pa, pb] = [kupid(83), kupid(84)];
    q.enqueue({ caseId: "mv", personA: pa, personB: pb, match: variant, now: T0 });
    q.vote("mv", "reviewer_1", "MERGE", "same birth date and phone, spelling variant", at(1));
    q.vote("mv", "reviewer_2", "MERGE", "checked the record", at(2));
    // the merge runs through the registry with exactly the approval the review produced
    const reg = new EmpiRegistry(new InMemoryEmpiPersistence());
    const m1 = await reg.createMaster(T0), m2 = await reg.createMaster(T0);
    const mergeId = await reg.mergeMasters(m2.kupid, m1.kupid, at(3), q.approvalFor("mv"));
    q.markMerged("mv", mergeId, at(3));
    expect(await reg.resolveSurvivor(m2.kupid)).toBe(m1.kupid);
    await expect(reg.mergeMasters(m1.kupid, m2.kupid, at(4), { operatorRef: "reviewer_1", approverRef: "reviewer_1", reason: "x" })).rejects.toMatchObject({ code: "MAKER_CHECKER_REQUIRED" });
  });
});

describe("S16-R034 disputed merge", () => {
  it("a dispute reopens the review, the merge is undone by two people, history and source links survive, shares are queued for revalidation", async () => {
    const reg = new EmpiRegistry(new InMemoryEmpiPersistence());
    const survivor = await reg.createMaster(T0), merged = await reg.createMaster(T0);
    const prov = new ProvenanceLedger();
    prov.record({ assertionId: "n1", personRef: merged.kupid, attribute: "name", valueDigest: dg("synthetic name b", "namekey"), sourceKind: "STAFF_ENTERED", sourceRef: "org_y", observedAt: at(0) }, at(1));
    const q = new DuplicateReviewQueue();
    const match = matchRecords({ id: "q", nameEn: "Mona Ibraheem Saeed Omar", dob: "1988-04-10", sex: "female" }, { id: "c", nameEn: "Mona Ibrahim Said Omar", dob: "1988-04-10", sex: "female" });
    q.enqueue({ caseId: "dm", personA: survivor.kupid, personB: merged.kupid, match, now: T0 });
    q.vote("dm", "rev_1", "MERGE", "r", at(1));
    q.vote("dm", "rev_2", "MERGE", "r", at(2));
    const mergeId = await reg.mergeMasters(merged.kupid, survivor.kupid, at(3), q.approvalFor("dm"));
    q.markMerged("dm", mergeId, at(3));
    prov.reassignOnMerge(mergeId, merged.kupid, survivor.kupid, at(3));
    expect(prov.current(survivor.kupid, "name").winner!.originalPersonRef).toBe(merged.kupid);
    // dispute: the family says these are two people
    const c = q.correct("dm", "rev_3", "dispute raised by the family", at(10));
    expect(c.unmergeRequired).toBe(mergeId);
    await reg.unmergeMasters(mergeId, at(11), { operatorRef: "rev_3", approverRef: "rev_4", reason: "family dispute upheld" });
    q.markUnmerged("dm", at(11));
    prov.restoreOnUnmerge(mergeId, merged.kupid, survivor.kupid, at(11));
    expect(await reg.resolveSurvivor(merged.kupid)).toBe(merged.kupid);
    expect(prov.lineage(merged.kupid, "name")).toHaveLength(1);
    await expect(reg.unmergeMasters(mergeId, at(12), { operatorRef: "rev_3", approverRef: "rev_4", reason: "again" })).rejects.toBeInstanceOf(EmpiInvariantError);
    // every active share of both people is queued for revalidation, not left silently valid
    const rec = new RecoveryService();
    expect(rec.queueRevalidation([{ grantRef: "g1", personRef: survivor.kupid, recipientRef: "r1" }, { grantRef: "g2", personRef: merged.kupid, recipientRef: "r2" }])).toBe(2);
    // the review history keeps both rounds and verifies
    const actions = q.history("dm").map((e) => `${e.round}:${e.action}`);
    expect(actions).toEqual(expect.arrayContaining(["1:MERGE_APPROVED", "1:MERGE_EXECUTED", "1:CORRECTION_OPENED", "1:UNMERGE_EXECUTED"].map((s) => s.replace("1:UNMERGE_EXECUTED", "2:UNMERGE_EXECUTED"))));
    expect(q.verifyHistory().ok && prov.verify().ok).toBe(true);
  });
});

describe("S16-R035 mistaken linkage", () => {
  it("a wrong link is unlinked with a revocation on every surface, the old person stays in history, and the propagation is verified or reported as a leak", async () => {
    const { eng, ids } = claimWorld([memberA]);
    const wrongPerson = kupid(91);
    eng.submitClaim(claimIn("w1", wrongPerson, { nationalId: "29001011234567", dob: "1990-01-01" }));
    const { linkRef } = eng.confirmLink("w1", wrongPerson, true, at(2));
    expect(ids.getLocalRecord(linkRef!)!.personRef).toBe(wrongPerson);
    // a restricted recovery case opens for the wrong linkage: no automatic fix
    const rec = new RecoveryService();
    expect(rec.openCase({ caseId: "wl", accountRef: "acc_x", kind: "WRONG_LINKAGE", now: at(3) })).toMatchObject({ status: "ESCALATED", restricted: true });
    expect(() => rec.completeVerification("wl", "IA4", true, null, at(3))).toThrow("RESTRICTED_CASE_MANUAL_ONLY");
    expect(rec.resolveEscalated("wl", "rev_1", "rev_2", true, at(4)).status).toBe("COMPLETED");
    // unlink: record returns to unlinked, previous person kept, every surface revoked, owner told safely
    const order = eng.unlink("w1", at(5));
    expect(ids.getLocalRecord(linkRef!)!.personRef).toBeNull();
    expect(ids.getLocalRecord(linkRef!)!.previousPersonRefs).toEqual([wrongPerson]);
    expect(order.surfaces).toEqual(["SESSIONS", "SHARES", "DOWNLOADS", "CACHES", "EXPORTS", "BACKGROUND_JOBS"]);
    expect(eng.notifications.at(-1)).toMatchObject({ template: "LINK_REMOVED", containsPhi: false });
    // verification across search, images, downloads and downstream services
    const change = { changeId: "chg_w1", kind: "UNLINK" as const, personRef: wrongPerson, staleRef: linkRef! };
    expect((await verifyPropagation(change, cleanAdapters(), at(6))).ok).toBe(true);
    const leaky = cleanAdapters().map((a): SurfaceAdapter => (a.surface === "IMAGES" ? { ...a, stillReferencesStale: async () => true } : a));
    const bad = await verifyPropagation(change, leaky, at(6));
    expect(bad.ok).toBe(false);
    expect(bad.failing).toEqual(["IMAGES"]);
    // the correct person can claim the record afterwards through a new claim, not by editing the old one
    eng.submitClaim(claimIn("w2", kupid(92), { nationalId: "29001011234567", dob: "1990-01-01" }, { now: at(7) }));
    expect(["CONFIRMABLE", "UNDER_REVIEW"]).toContain(eng.claims.get("w2")!.status);
  });
});

describe("S16-R036 guardian change", () => {
  it("the old guardian stops at the change, the new guardian has only what was explicitly granted, and the attempt after the change is a recorded denial", async () => {
    const child = kupid(101), g1 = kupid(102), g2 = kupid(103);
    const full = (guardian: string, extra: Partial<Relationship> = {}): Relationship => ({
      type: "LEGAL_GUARDIAN", patientId: child, relatedPersonId: guardian, grants: [{ scope: "VIEW_RECORDS" }, { scope: "BOOK_APPOINTMENTS" }], ...extra,
    });
    const before = full(g1);
    expect(canActFor(before, "VIEW_RECORDS", at(0)).allowed).toBe(true);
    const changeAt = at(30);
    const old = full(g1, { revokedAt: changeAt });
    const next = full(g2, { startsAt: changeAt, grants: [{ scope: "BOOK_APPOINTMENTS" }] }); // not inherited: only what was granted
    expect(canActFor(old, "VIEW_RECORDS", at(31))).toEqual({ allowed: false, code: "REVOKED" });
    expect(canActFor(next, "BOOK_APPOINTMENTS", at(29))).toEqual({ allowed: false, code: "NOT_STARTED" });
    expect(canActFor(next, "BOOK_APPOINTMENTS", at(31)).allowed).toBe(true);
    expect(canActFor(next, "VIEW_RECORDS", at(31))).toEqual({ allowed: false, code: "SCOPE_NOT_GRANTED" });
    const hist = new AccessHistoryLog();
    const decide = (id: string, rel: Relationship, scope: "VIEW_RECORDS" | "BOOK_APPOINTMENTS", min: number) => {
      const d = canActFor(rel, scope, at(min));
      hist.record({
        accessId: id, personRef: child, actorRef: rel.relatedPersonId, actorRole: "GUARDIAN", orgRef: "org_x", purpose: "FAMILY_ACCESS", channel: "VIEW", resourceKind: scope, at: at(min),
        ...(d.allowed ? { outcome: "ALLOWED" as const, basis: "DELEGATION" as const, basisRef: `${rel.relatedPersonId}:${scope}` } : { outcome: "DENIED" as const, denialCode: d.code }),
      });
    };
    decide("h1", before, "VIEW_RECORDS", 5);
    decide("h2", old, "VIEW_RECORDS", 31);
    decide("h3", next, "VIEW_RECORDS", 31);
    expect(hist.personView([child]).rows.map((r) => `${r.outcome}:${r.denialCode ?? r.basis}`).sort()).toEqual(["ALLOWED:DELEGATION", "DENIED:REVOKED", "DENIED:SCOPE_NOT_GRANTED"]);
    // sessions, shares, downloads and downstream services drop the old guardian's reach
    const r = await verifyPropagation({ changeId: "chg_g", kind: "GUARDIAN_CHANGE", personRef: child, staleRef: `delegation:${g1}` }, cleanAdapters(), at(32));
    expect(r.ok).toBe(true);
  });
});

describe("S16-R037 denied facility", () => {
  it("a facility without a grant is refused and recorded, other organisations never see it, local numbers stay per organisation, and emergency access is not a back door", () => {
    const P = kupid(111);
    const hist = new AccessHistoryLog();
    const base = { personRef: P, purpose: "TREATMENT", channel: "VIEW" as const, resourceKind: "REPORT", at: at(1) };
    hist.record({ ...base, accessId: "f1", actorRef: "doc_1", actorRole: "CLINICIAN", orgRef: "org_x", facilityRef: "fac_granted", outcome: "ALLOWED", basis: "GRANT", basisRef: "grant_1" });
    hist.record({ ...base, accessId: "f2", actorRef: "doc_2", actorRole: "CLINICIAN", orgRef: "org_y", facilityRef: "fac_denied", outcome: "DENIED", denialCode: "FACILITY_NOT_GRANTED", at: at(2) });
    const mine = hist.personView([P]);
    expect(mine.rows.find((r) => r.facilityRef === "fac_denied")).toMatchObject({ outcome: "DENIED", denialCode: "FACILITY_NOT_GRANTED" });
    expect(JSON.stringify(mine)).not.toMatch(/doc_1|doc_2/);
    expect(hist.staffView("org_x", [P]).map((e) => e.accessId)).toEqual(["f1"]); // org_x never sees org_y's attempt
    // the same local record number in two organisations is two records, so a number can't be walked across facilities
    const ids = new IdentifierRegistry(newId);
    const x = ids.registerLocalRecord({ market: "EG", orgRef: "org_x", localNumber: "1001", origin: "REGISTRATION" });
    const y = ids.registerLocalRecord({ market: "EG", orgRef: "org_y", localNumber: "1001", origin: "REGISTRATION" });
    expect(x.mappingRef).not.toBe(y.mappingRef);
    expect(ids.findLocalRecord("EG", "org_y", "1001")!.mappingRef).toBe(y.mappingRef);
    // emergency access: off by default, and never available to reception even where approved
    const gov = new EmergencyAccessGovernor(EMERGENCY_DEFAULT_POLICY, hist);
    const req = { requestId: "em1", personRef: P, requesterRef: "desk_1", requesterRole: "RECEPTION", orgRef: "org_y", reason: "LIFE_THREAT" as const, note: "n", scopes: ["ALLERGIES" as const], durationSeconds: 600, now: at(3) };
    expect(() => gov.request(req)).toThrow("EMERGENCY_ACCESS_NOT_APPROVED");
    const approved = new EmergencyAccessGovernor({ ...EMERGENCY_DEFAULT_POLICY, approved: true, policyRef: "pol_test", allowedRoles: ["CLINICIAN", "RECEPTION"] }, hist);
    expect(() => approved.request({ ...req, requestId: "em2" })).toThrow("ROLE_NOT_ALLOWED");
    expect(hist.personView([P]).denied).toBe(3);
  });
});

describe("S16-R012/R014/R018/R019 provenance and review history survive a full review-correct-review cycle", () => {
  it("history is append-only and tamper-evident end to end", () => {
    const q = new DuplicateReviewQueue();
    const match = matchRecords({ id: "q", nameEn: "Mona Ibraheem Saeed Omar", dob: "1988-04-10", sex: "female" }, { id: "c", nameEn: "Mona Ibrahim Said Omar", dob: "1988-04-10", sex: "female" });
    q.enqueue({ caseId: "h", personA: kupid(121), personB: kupid(122), match, now: T0 });
    q.vote("h", "r1", "NOT_DUPLICATE", "different guardians", at(1));
    q.vote("h", "r2", "NOT_DUPLICATE", "agree", at(2));
    q.correct("h", "r3", "new document shows the same person", at(3));
    q.vote("h", "r1", "MERGE", "document matches", at(4));
    q.vote("h", "r4", "MERGE", "agree", at(5));
    expect(q.get("h")).toMatchObject({ status: "MERGE_APPROVED", round: 2 });
    expect(q.history("h").map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(q.verifyHistory().ok).toBe(true);
  });
});
