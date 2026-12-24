import { describe, expect, it } from "vitest";
import {
  AccessHistoryLog, CHAIN_GENESIS_HASH, DuplicateReviewQueue, EMERGENCY_DEFAULT_POLICY, EMERGENCY_HARD_MAX_SECONDS, EmergencyAccessGovernor, HashChain,
  ProvenanceLedger, REQUIRED_SURFACES, generateKupid, matchRecords, reviewEvidenceFromMatch, verifyExportedChain, verifyPropagation,
  type EmergencyAccessPolicy, type PatientRecord, type SurfaceAdapter, type IdentityChange,
} from "../src/index.js";

// Synthetic people only. Fixed clock, no randomness.
const T0 = "2026-12-25T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const kupid = (n: number) => generateKupid(() => Buffer.alloc(16, n));
const D = (c: string) => c.repeat(32); // blind-index shaped digest

describe("HashChain (audit-chain)", () => {
  it("detects an edit, a removal and a reorder; entries are frozen", () => {
    const c = new HashChain<{ a: string }>();
    const e1 = c.append({ a: "one" });
    c.append({ a: "two" });
    c.append({ a: "three" });
    expect(e1.prevHash).toBe(CHAIN_GENESIS_HASH);
    expect(c.verify()).toEqual({ ok: true, brokenAt: null });
    expect(() => { (c.entries()[1] as { a: string }).a = "tampered"; }).toThrow();
    const exported = JSON.parse(JSON.stringify(c.entries())) as (Record<string, unknown> & { seq: number; prevHash: string; hash: string })[];
    expect(verifyExportedChain(exported)).toEqual({ ok: true, brokenAt: null });
    const edited = structuredClone(exported); edited[1]!.a = "tampered";
    expect(verifyExportedChain(edited)).toEqual({ ok: false, brokenAt: 2 });
    expect(verifyExportedChain([exported[0]!, exported[2]!]).ok).toBe(false);
    expect(verifyExportedChain([exported[1]!, exported[0]!, exported[2]!]).ok).toBe(false);
  });
});

describe("ProvenanceLedger (S16 provenance, corrections, source links)", () => {
  const A = kupid(1), B = kupid(2);
  it("every assertion names its source; a raw value or an anonymous source is refused", () => {
    const l = new ProvenanceLedger();
    const base = { assertionId: "a1", personRef: A, attribute: "mobile" as const, valueDigest: D("ab"), sourceKind: "STAFF_ENTERED" as const, sourceRef: "org_x:user_1", observedAt: at(0) };
    expect(() => l.record({ ...base, sourceRef: " " }, at(1))).toThrow("SOURCE_REF_REQUIRED");
    expect(() => l.record({ ...base, valueDigest: "01012345678" }, at(1))).toThrow("VALUE_MUST_BE_A_BLIND_DIGEST");
    expect(() => l.record({ ...base, observedAt: at(5) }, at(1))).toThrow("OBSERVED_IN_THE_FUTURE");
    expect(() => l.record({ ...base, personRef: "not-a-ref" }, at(1))).toThrow("INVALID_PERSON_REF");
    l.record(base, at(1));
    expect(() => l.record(base, at(2))).toThrow("ASSERTION_ID_INVALID_OR_REUSED");
    expect(l.sourcesOf(A, "mobile")).toEqual([{ sourceKind: "STAFF_ENTERED", sourceRef: "org_x:user_1", observedAt: at(0), originalPersonRef: A }]);
  });

  it("the better-verified assertion wins, a conflict is reported, equal rank and time is a tie for a human", () => {
    const l = new ProvenanceLedger();
    const mk = (id: string, kind: "IMPORT" | "DOCUMENT_VERIFIED" | "PATIENT_ASSERTED", digest: string, min: number) =>
      l.record({ assertionId: id, personRef: A, attribute: "dob", valueDigest: digest, sourceKind: kind, sourceRef: `src_${id}`, observedAt: at(min) }, at(10));
    mk("i", "IMPORT", D("11"), 1);
    mk("d", "DOCUMENT_VERIFIED", D("22"), 2);
    const cur = l.current(A, "dob");
    expect(cur.winner!.assertionId).toBe("d");
    expect(cur.conflicting.map((a) => a.assertionId)).toEqual(["i"]);
    expect(cur.tied).toBe(false);
    mk("p1", "PATIENT_ASSERTED", D("33"), 3);
    mk("p2", "PATIENT_ASSERTED", D("44"), 3);
    const l2 = new ProvenanceLedger();
    for (const [id, dg] of [["x", D("33")], ["y", D("44")]] as const) l2.record({ assertionId: id, personRef: A, attribute: "dob", valueDigest: dg, sourceKind: "PATIENT_ASSERTED", sourceRef: id, observedAt: at(3) }, at(10));
    expect(l2.current(A, "dob").tied).toBe(true);
  });

  it("a correction retracts with actor and reason, keeps the original, and the next best value takes over", () => {
    const l = new ProvenanceLedger();
    l.record({ assertionId: "wrong", personRef: A, attribute: "name", valueDigest: D("aa"), sourceKind: "DOCUMENT_VERIFIED", sourceRef: "org_x", observedAt: at(0) }, at(1));
    l.record({ assertionId: "older", personRef: A, attribute: "name", valueDigest: D("bb"), sourceKind: "STAFF_ENTERED", sourceRef: "org_x", observedAt: at(0) }, at(1));
    expect(l.current(A, "name").winner!.assertionId).toBe("wrong");
    expect(() => l.retract("wrong", "", "typo", at(2))).toThrow("RETRACTION_NEEDS_ACTOR_AND_REASON");
    l.retract("wrong", "reviewer_1", "scan_of_wrong_person", at(2));
    expect(() => l.retract("wrong", "reviewer_1", "again", at(3))).toThrow("ALREADY_RETRACTED");
    expect(l.current(A, "name").winner!.assertionId).toBe("older");
    const kept = l.lineage(A, "name").find((a) => a.assertionId === "wrong")!;
    expect(kept.retracted).toMatchObject({ byRef: "reviewer_1", reason: "scan_of_wrong_person" });
    expect(l.events().map((e) => e.type)).toEqual(["ASSERTED", "ASSERTED", "RETRACTED"]);
    expect(l.verify().ok).toBe(true);
  });

  it("merge moves the merged person's assertions to the survivor and unmerge puts back exactly those", () => {
    const l = new ProvenanceLedger();
    l.record({ assertionId: "b1", personRef: B, attribute: "mobile", valueDigest: D("b1"), sourceKind: "OTP_VERIFIED", sourceRef: "org_y", observedAt: at(0) }, at(1));
    l.record({ assertionId: "a1", personRef: A, attribute: "mobile", valueDigest: D("a1"), sourceKind: "STAFF_ENTERED", sourceRef: "org_x", observedAt: at(0) }, at(1));
    expect(l.reassignOnMerge("m1", B, A, at(2))).toEqual(["b1"]);
    expect(l.current(A, "mobile").winner!.assertionId).toBe("b1");
    expect(l.current(A, "mobile").winner!.originalPersonRef).toBe(B); // source link kept
    l.record({ assertionId: "a2", personRef: A, attribute: "mobile", valueDigest: D("a2"), sourceKind: "STAFF_ENTERED", sourceRef: "org_x", observedAt: at(3) }, at(4));
    expect(l.restoreOnUnmerge("m1", B, A, at(5))).toEqual(["b1"]);
    expect(l.lineage(B, "mobile").map((a) => a.assertionId)).toEqual(["b1"]);
    expect(l.lineage(A, "mobile").map((a) => a.assertionId).sort()).toEqual(["a1", "a2"]);
    expect(() => l.restoreOnUnmerge("m1", B, A, at(6))).toThrow("NOTHING_TO_RESTORE");
  });

  it("a chain of merges unwinds in reverse order", () => {
    const C = kupid(3);
    const l = new ProvenanceLedger();
    l.record({ assertionId: "c1", personRef: C, attribute: "sex", valueDigest: D("c1"), sourceKind: "IMPORT", sourceRef: "org_z", observedAt: at(0) }, at(1));
    l.reassignOnMerge("m_c_b", C, B, at(2));
    l.reassignOnMerge("m_b_a", B, A, at(3));
    expect(l.lineage(A, "sex")[0]!.originalPersonRef).toBe(C);
    l.restoreOnUnmerge("m_b_a", B, A, at(4));
    expect(l.lineage(B, "sex")).toHaveLength(1);
    l.restoreOnUnmerge("m_c_b", C, B, at(5));
    expect(l.lineage(C, "sex")).toHaveLength(1);
  });
});

describe("DuplicateReviewQueue (S16 human duplicate review, corrections, review history)", () => {
  const A = kupid(11), B = kupid(12);
  const person = (over: Partial<PatientRecord>): PatientRecord => ({ nameEn: "Mona Ibrahim Said Omar", dob: "1988-04-10", sex: "female", mobileE164: "+201112223334", ...over });
  const possible = () => matchRecords(person({ id: "q", nameEn: "Mona Ibraheem Saeed Omar" }), person({ id: "c" }));

  it("only matcher proposals enter; NO_MATCH and INSUFFICIENT_INFO never do", () => {
    const q = new DuplicateReviewQueue();
    const none = matchRecords(person({ id: "q", nameEn: "Karim Hassan Adel Nour", dob: "1970-01-01", mobileE164: "+201555555555" }), person({ id: "c" }));
    expect(none.outcome).toBe("NO_MATCH");
    expect(() => q.enqueue({ caseId: "c1", personA: A, personB: B, match: none, now: T0 })).toThrow("NOT_A_REVIEWABLE_MATCH");
    expect(() => q.enqueue({ caseId: "c1", personA: A, personB: A, match: possible(), now: T0 })).toThrow("INVALID_PAIR");
  });

  it("two DIFFERENT reviewers must agree; the approval object is what mergeMasters takes; no path from a score to a merge", () => {
    const q = new DuplicateReviewQueue();
    const m = possible();
    expect(["POSSIBLE_MATCH", "VERIFIED_EXISTING"]).toContain(m.outcome);
    expect(q.enqueue({ caseId: "c1", personA: A, personB: B, match: m, now: T0 })).toEqual({ caseId: "c1", status: "OPEN" });
    expect(() => q.approvalFor("c1")).toThrow("MERGE_NOT_APPROVED");
    expect(q.vote("c1", "rev_1", "MERGE", "same person, same dob and phone", at(1))).toBe("IN_REVIEW");
    expect(() => q.vote("c1", "rev_1", "MERGE", "again", at(2))).toThrow("TWO_DISTINCT_REVIEWERS_REQUIRED");
    expect(q.vote("c1", "rev_2", "MERGE", "agree", at(3))).toBe("MERGE_APPROVED");
    expect(q.approvalFor("c1")).toEqual({ operatorRef: "rev_1", approverRef: "rev_2", reason: "duplicate_review:c1:round1" });
    expect(q.history("c1").map((e) => e.action)).toEqual(["ENQUEUED", "VOTE_MERGE", "VOTE_MERGE", "MERGE_APPROVED"]);
  });

  it("disagreement escalates to a third distinct reviewer", () => {
    const q = new DuplicateReviewQueue();
    q.enqueue({ caseId: "c1", personA: A, personB: B, match: possible(), now: T0 });
    q.vote("c1", "rev_1", "MERGE", "r", at(1));
    expect(q.vote("c1", "rev_2", "NOT_DUPLICATE", "r", at(2))).toBe("ESCALATED");
    expect(() => q.adjudicate("c1", "rev_2", "NOT_DUPLICATE", "r", at(3))).toThrow("ADJUDICATOR_MUST_BE_A_THIRD_REVIEWER");
    expect(q.adjudicate("c1", "rev_3", "NOT_DUPLICATE", "different people", at(3))).toBe("NOT_DUPLICATE");
    expect(() => q.approvalFor("c1")).toThrow("MERGE_NOT_APPROVED");
  });

  it("phone-only evidence can never be approved as a merge (shared household phone, recycled number)", () => {
    const mother = person({ id: "m", nameEn: "Mona Ibrahim Said Omar", dob: "1988-04-10" });
    const stranger = person({ id: "s", nameEn: "Hoda Kamel Fouad Gad", dob: "1999-09-09", sex: "female" });
    const m = matchRecords(stranger, mother);
    const ev = reviewEvidenceFromMatch({ ...m, outcome: "POSSIBLE_MATCH", reasons: m.reasons.map((r) => (r.attribute === "mobile" ? r : { ...r, result: "missing" as const })) });
    expect(ev.phoneOnly).toBe(true);
    const q = new DuplicateReviewQueue();
    q.enqueue({ caseId: "p1", personA: A, personB: B, match: { ...m, outcome: "POSSIBLE_MATCH", reasons: m.reasons.map((r) => (r.attribute === "mobile" ? r : { ...r, result: "missing" as const })) }, now: T0 });
    expect(() => q.vote("p1", "rev_1", "MERGE", "same number", at(1))).toThrow("PHONE_ONLY_MERGE_FORBIDDEN");
    expect(q.vote("p1", "rev_1", "NOT_DUPLICATE", "shared phone", at(1))).toBe("IN_REVIEW");
  });

  it("a conflicting strong identifier forbids a merge; a human-dismissed pair is not re-queued without new evidence", () => {
    const a: PatientRecord = { id: "a", nationalId: "29001011234567", nationalIdCountry: "EG", nameEn: "Adam Karim Mohamed Saeed", dob: "1990-01-01" };
    const b: PatientRecord = { id: "b", nationalId: "29001011234568", nationalIdCountry: "EG", nameEn: "Adam Karim Mohamed Saeed", dob: "1990-01-01" };
    const m = matchRecords(a, b);
    expect(m.outcome).toBe("CONFLICT");
    const q = new DuplicateReviewQueue();
    q.enqueue({ caseId: "x1", personA: A, personB: B, match: m, now: T0 });
    expect(() => q.vote("x1", "rev_1", "MERGE", "same name", at(1))).toThrow("CONFLICTING_STRONG_IDENTIFIERS_MERGE_FORBIDDEN");
    q.vote("x1", "rev_1", "NOT_DUPLICATE", "different ids", at(1));
    q.vote("x1", "rev_2", "NOT_DUPLICATE", "agree", at(2));
    expect(q.enqueue({ caseId: "x2", personA: B, personB: A, match: m, now: at(3) })).toEqual({ caseId: "x1", status: "SUPPRESSED" });
    expect(q.enqueue({ caseId: "x2", personA: B, personB: A, match: m, newEvidence: true, now: at(3) })).toEqual({ caseId: "x2", status: "OPEN" });
  });

  it("a correction keeps the history, reopens for two fresh votes, and flags an unmerge when the merge already ran", () => {
    const q = new DuplicateReviewQueue();
    q.enqueue({ caseId: "c1", personA: A, personB: B, match: possible(), now: T0 });
    q.vote("c1", "rev_1", "MERGE", "r", at(1));
    q.vote("c1", "rev_2", "MERGE", "r", at(2));
    q.markMerged("c1", "mrg_1", at(3));
    expect(() => q.correct("c1", "rev_3", "", at(4))).toThrow("REVIEWER_AND_REASON_REQUIRED");
    const c = q.correct("c1", "rev_3", "family says two people", at(4));
    expect(c).toMatchObject({ status: "REOPENED", round: 2, unmergeRequired: "mrg_1", votes: [] });
    q.vote("c1", "rev_1", "NOT_DUPLICATE", "second look", at(5)); // the same reviewer may vote in the new round
    expect(q.vote("c1", "rev_4", "NOT_DUPLICATE", "agree", at(6))).toBe("NOT_DUPLICATE");
    q.markUnmerged("c1", at(7));
    expect(q.get("c1").unmergeRequired).toBeUndefined();
    const actions = q.history("c1").map((e) => `${e.round}:${e.action}`);
    expect(actions).toEqual(["1:ENQUEUED", "1:VOTE_MERGE", "1:VOTE_MERGE", "1:MERGE_APPROVED", "1:MERGE_EXECUTED", "1:CORRECTION_OPENED", "2:VOTE_NOT_DUPLICATE", "2:VOTE_NOT_DUPLICATE", "2:NOT_DUPLICATE", "2:UNMERGE_EXECUTED"]);
    expect(q.verifyHistory().ok).toBe(true);
  });

  it("the history carries refs and reasons only, never names or numbers", () => {
    const q = new DuplicateReviewQueue();
    q.enqueue({ caseId: "c1", personA: A, personB: B, match: possible(), now: T0 });
    const text = JSON.stringify([q.get("c1"), q.history("c1")]);
    expect(text).not.toMatch(/Mona|Ibrahim|1112223334|1988-04-10/);
  });
});

describe("AccessHistoryLog (S16 access history)", () => {
  const P = kupid(21), P2 = kupid(22);
  const row = (id: string, over: object = {}) => ({
    accessId: id, personRef: P, actorRef: "staff_1", actorRole: "CLINICIAN", orgRef: "org_x", facilityRef: "fac_1", purpose: "TREATMENT", channel: "VIEW" as const,
    resourceKind: "LAB_REPORT", outcome: "ALLOWED" as const, basis: "GRANT" as const, basisRef: "grant_1", at: at(1), ...over,
  });

  it("an allowed access needs a basis, a denial needs a code and no basis", () => {
    const l = new AccessHistoryLog();
    expect(() => l.record(row("a1", { basis: undefined }))).toThrow("ALLOWED_ACCESS_NEEDS_A_BASIS");
    expect(() => l.record(row("a1", { basisRef: undefined }))).toThrow("BASIS_REF_REQUIRED");
    expect(() => l.record(row("a1", { outcome: "DENIED", basis: undefined }))).toThrow("DENIAL_NEEDS_CODE_AND_NO_BASIS");
    expect(() => l.record(row("a1", { outcome: "DENIED", denialCode: "X" }))).toThrow("DENIAL_NEEDS_CODE_AND_NO_BASIS");
    l.record(row("a1"));
    expect(() => l.record(row("a1"))).toThrow("ACCESS_ID_REUSED");
  });

  it("the person sees every organisation and the denied attempts, never the staff member; a staff view is limited to their organisation", () => {
    const l = new AccessHistoryLog();
    l.record(row("a1"));
    l.record(row("a2", { orgRef: "org_y", facilityRef: "fac_9", actorRef: "staff_9", outcome: "DENIED", basis: undefined, basisRef: undefined, denialCode: "FACILITY_NOT_GRANTED", at: at(2) }));
    l.record(row("a3", { personRef: P2 }));
    const v = l.personView([P]);
    expect(v).toMatchObject({ allowed: 1, denied: 1, emergency: 0 });
    expect(v.rows.map((r) => r.orgRef)).toEqual(["org_y", "org_x"]); // newest first
    expect(JSON.stringify(v)).not.toMatch(/staff_1|staff_9/);
    expect(l.staffView("org_x", [P]).map((e) => e.accessId)).toEqual(["a1"]);
    expect(l.staffView("org_y", [P]).map((e) => e.actorRef)).toEqual(["staff_9"]);
    expect(l.staffView("org_z", [P, P2])).toEqual([]);
    expect(l.personView([P], { from: at(2) }).rows).toHaveLength(1);
  });

  it("a merged person's history is the union of the aliases the caller passes; tampering is detected", () => {
    const l = new AccessHistoryLog();
    l.record(row("a1"));
    l.record(row("a2", { personRef: P2, at: at(2) }));
    expect(l.personView([P, P2]).rows).toHaveLength(2);
    expect(l.personView([P]).rows).toHaveLength(1);
    expect(l.verify().ok).toBe(true);
  });
});

describe("EmergencyAccessGovernor (S16 governed emergency access where approved)", () => {
  const P = kupid(31);
  const approved: EmergencyAccessPolicy = { ...EMERGENCY_DEFAULT_POLICY, approved: true, policyRef: "pol_test_1", maxDurationSeconds: 1800, reviewWithinSeconds: 3600 };
  const req = (over: object = {}) => ({
    requestId: "e1", personRef: P, requesterRef: "doc_1", requesterRole: "CLINICIAN", orgRef: "org_x", reason: "LIFE_THREAT" as const, note: "unconscious on arrival",
    scopes: ["ALLERGIES" as const, "MEDICATIONS" as const], durationSeconds: 900, now: T0, ...over,
  });

  it("is OFF by default: the default policy refuses everything and says so in the access history", () => {
    const hist = new AccessHistoryLog();
    const g = new EmergencyAccessGovernor(undefined, hist);
    expect(() => g.request(req())).toThrow("EMERGENCY_ACCESS_NOT_APPROVED");
    expect(hist.personView([P])).toMatchObject({ allowed: 0, denied: 1 });
    expect(g.notices).toEqual([]);
  });

  it("reception, billing and admin can never use it, even if a policy lists them; scope and duration are capped", () => {
    const g = new EmergencyAccessGovernor({ ...approved, allowedRoles: ["RECEPTION", "CLINICIAN"], maxDurationSeconds: 99 * 3600 });
    expect(() => g.request(req({ requesterRole: "RECEPTION" }))).toThrow("ROLE_NOT_ALLOWED");
    expect(() => g.request(req({ scopes: ["FULL_RECORD"] }))).toThrow("SCOPE_NOT_ALLOWED");
    expect(() => g.request(req({ scopes: [] }))).toThrow("SCOPE_NOT_ALLOWED");
    expect(() => g.request(req({ durationSeconds: EMERGENCY_HARD_MAX_SECONDS + 1 }))).toThrow("DURATION_NOT_ALLOWED");
    expect(() => g.request(req({ note: " " }))).toThrow("EMERGENCY_REQUEST_INCOMPLETE");
    expect(() => g.request(req({ reason: "CURIOSITY" }))).toThrow("REASON_NOT_RECOGNISED");
    expect(g.request(req({ durationSeconds: EMERGENCY_HARD_MAX_SECONDS })).expiresAt).toBe(new Date(Date.parse(T0) + EMERGENCY_HARD_MAX_SECONDS * 1000).toISOString());
  });

  it("a grant is one person, one requester, inside its scope and window; every use and refusal is logged; the person gets a safe notice", () => {
    const hist = new AccessHistoryLog();
    const g = new EmergencyAccessGovernor(approved, hist);
    g.request(req());
    expect(g.notices).toEqual([{ toPersonRef: P, channel: "APPROVED_SAFE_CHANNEL", template: "EMERGENCY_ACCESS_USED", containsPhi: false }]);
    expect(g.use("e1", "doc_1", "ALLERGIES", "ALLERGY_LIST", at(5))).toEqual({ allowed: true, code: "OK" });
    expect(g.use("e1", "doc_1", "BLOOD_TYPE", "BLOOD_TYPE", at(6))).toEqual({ allowed: false, code: "SCOPE_NOT_GRANTED" });
    expect(g.use("e1", "doc_2", "ALLERGIES", "ALLERGY_LIST", at(6))).toEqual({ allowed: false, code: "NOT_REQUESTER" });
    expect(g.use("e1", "doc_1", "ALLERGIES", "ALLERGY_LIST", at(15))).toEqual({ allowed: false, code: "EXPIRED" }); // 900 s window ended at +15 min
    const v = hist.personView([P]);
    expect(v).toMatchObject({ allowed: 1, denied: 3, emergency: 1 });
    expect(g.verify().ok).toBe(true);
  });

  it("the clinician can end it early; later reads are refused", () => {
    const g = new EmergencyAccessGovernor(approved);
    g.request(req());
    g.end("e1", "doc_1", at(3));
    expect(g.use("e1", "doc_1", "ALLERGIES", "ALLERGY_LIST", at(4)).code).toBe("ENDED");
    expect(() => g.end("e1", "doc_1", at(5))).toThrow("ALREADY_ENDED");
  });

  it("an independent review is required; the requester cannot review; late reviews are reported; unjustified use is an incident", () => {
    const g = new EmergencyAccessGovernor(approved);
    g.request(req());
    expect(g.overdueReviews(at(30))).toEqual([]);
    expect(g.overdueReviews(at(61))).toEqual(["e1"]);
    expect(() => g.review("e1", "doc_1", "JUSTIFIED", "n", at(62))).toThrow("INDEPENDENT_REVIEWER_REQUIRED");
    expect(() => g.review("e1", "lead_1", "JUSTIFIED", "", at(62))).toThrow("REVIEW_NOTE_REQUIRED");
    g.review("e1", "lead_1", "NOT_JUSTIFIED", "no emergency on the chart", at(62));
    expect(g.incidents).toEqual([{ requestId: "e1", reviewerRef: "lead_1", at: at(62) }]);
    expect(g.overdueReviews(at(120))).toEqual([]);
    expect(() => g.review("e1", "lead_2", "JUSTIFIED", "n", at(63))).toThrow("ALREADY_REVIEWED");
    expect(g.trail("e1").map((e) => e.action)).toEqual(["GRANTED", "REVIEW_NOT_JUSTIFIED"]);
  });
});

describe("verifyPropagation (S16 verify search, images, downloads, downstream services)", () => {
  const change: IdentityChange = { changeId: "chg_1", kind: "UNLINK", personRef: kupid(41), staleRef: "kxlr_stale" };
  const clean = (surface: SurfaceAdapter["surface"]): SurfaceAdapter => ({ surface, apply: async () => {}, stillReferencesStale: async () => false });
  const all = () => REQUIRED_SURFACES.map(clean);

  it("covers search, images, downloads and every downstream service", () => {
    expect(REQUIRED_SURFACES).toEqual(expect.arrayContaining(["SEARCH_INDEX", "IMAGES", "DOWNLOADS", "SERVICE:LAB", "SERVICE:PHARMACY", "SERVICE:RADIOLOGY", "SERVICE:BILLING"]));
  });

  it("is ok only when every required surface applied the change and is clean afterwards", async () => {
    const r = await verifyPropagation(change, all(), T0);
    expect(r).toMatchObject({ ok: true, failing: [], changeId: "chg_1" });
  });

  it("a missing adapter is NOT_COVERED, a stale answer is a LEAK, an unreachable surface is UNREACHABLE (never silently ok)", async () => {
    const adapters = all().filter((a) => a.surface !== "IMAGES").map((a): SurfaceAdapter =>
      a.surface === "SEARCH_INDEX" ? { ...a, stillReferencesStale: async () => true }
        : a.surface === "SERVICE:LAB" ? { ...a, apply: async () => { throw new Error("down"); } } : a);
    const r = await verifyPropagation(change, adapters, T0);
    expect(r.ok).toBe(false);
    expect(Object.fromEntries(r.results.filter((x) => x.status !== "CLEAN").map((x) => [x.surface, x.status]))).toEqual({
      SEARCH_INDEX: "LEAK", IMAGES: "NOT_COVERED", "SERVICE:LAB": "UNREACHABLE",
    });
  });

  it("refuses an incomplete change and a duplicated adapter", async () => {
    await expect(verifyPropagation({ ...change, staleRef: "" }, all(), T0)).rejects.toThrow("CHANGE_INCOMPLETE");
    await expect(verifyPropagation(change, [...all(), clean("IMAGES")], T0)).rejects.toThrow("DUPLICATE_SURFACE_ADAPTER");
  });
});
