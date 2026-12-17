import { describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS, ClaimEngine, IdentifierRegistry, RecoveryService, applyTransition, assertPublicSafe, deriveLifecycleMetrics, generateKupid,
  newLifecycle, reverseTransition, setAssurance, CONTACT_CHANGE_COOLING_SECONDS, LIFECYCLE_DIMENSIONS,
  type ClaimInput, type HistoricalRecordInput, type LifecycleRecord,
} from "../src/index.js";

// Deterministic fixtures: seeded PRNG, fixed clock, injected ids. No system clock, no randomness at test time.
function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const T0 = "2026-12-17T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
let counter = 0;
const newId = (prefix: string) => `${prefix}${(++counter).toString(36).padStart(10, "0")}AAAAAAAAAAAA`.slice(0, prefix.length + 22);
const kupid = (n: number) => generateKupid(() => Buffer.alloc(16, n));
const KEY = "unit-test-blind-index-key-0123456789";

const ctx = (n: number, reason = "test") => ({ entryId: `e${n}`, now: at(n), actorRef: "actor_1", source: "test", reason });

describe("lifecycle: independent dimensions with history and reversal", () => {
  it("a person can be an active portal user with the marketplace declined and a contact verified without identity proof", () => {
    let r = newLifecycle("subj");
    r = applyTransition(r, "localRegistration", "REGISTERED", ctx(1));
    r = applyTransition(r, "registration", "STARTED", ctx(2));
    r = applyTransition(r, "registration", "COMPLETED", ctx(3));
    r = applyTransition(r, "contact", "VERIFIED", ctx(4));
    r = applyTransition(r, "account", "ACTIVATED", ctx(5));
    r = applyTransition(r, "portal", "ACTIVE", ctx(6));
    r = applyTransition(r, "marketplace", "DECLINED", ctx(7));
    expect(r.states).toMatchObject({ portal: "ACTIVE", marketplace: "DECLINED", contact: "VERIFIED", account: "ACTIVATED" });
    expect(r.assurance).toBe("IA0"); // verified contact does not raise identity assurance
    expect(r.history).toHaveLength(7);
    expect(r.history.every((h) => h.actorRef && h.source && h.reason && h.policyVersion && h.at)).toBe(true);
  });

  it("refuses transitions outside the table, impossible combinations and reused entry ids", () => {
    let r = newLifecycle("s");
    expect(() => applyTransition(r, "account", "CLOSED", ctx(1))).toThrow("TRANSITION_NOT_ALLOWED");
    expect(() => applyTransition(r, "portal", "ACTIVE", ctx(1))).toThrow("ACCOUNT_NOT_ACTIVE");
    expect(() => applyTransition(r, "account", "ACTIVATED", ctx(1))).toThrow("REGISTRATION_NOT_COMPLETED");
    expect(() => applyTransition(r, "providerLinkage", "PENDING", { ...ctx(1), reason: " " })).toThrow("TRANSITION_CONTEXT_REQUIRED");
    r = applyTransition(r, "localRegistration", "IMPORTED", ctx(1));
    expect(() => applyTransition(r, "invitation", "ISSUED", ctx(1))).toThrow("ENTRY_ID_REUSED");
    // every dimension has a complete table row for each of its states
    for (const d of LIFECYCLE_DIMENSIONS) expect(Object.keys(ALLOWED_TRANSITIONS[d]).length).toBeGreaterThan(1);
  });

  it("reverses the latest transition with a compensating entry and keeps history append-only", () => {
    let r = newLifecycle("s");
    r = applyTransition(r, "invitation", "ISSUED", ctx(1));
    r = applyTransition(r, "invitation", "DECLINED", ctx(2));
    const rev = reverseTransition(r, "e2", ctx(3, "declined by mistake"));
    expect(rev.states.invitation).toBe("ISSUED");
    expect(rev.history).toHaveLength(3);
    expect(rev.history[2]).toMatchObject({ reversalOf: "e2", from: "DECLINED", to: "ISSUED" });
    expect(() => reverseTransition(rev, "e2", ctx(4))).toThrow("ALREADY_REVERSED");
    expect(() => reverseTransition(rev, "e1", ctx(5))).toThrow("NEWER_TRANSITION_EXISTS");
  });

  it("account closure keeps institutional history and reactivation does not restore marketing", () => {
    let r: LifecycleRecord = newLifecycle("s");
    for (const [i, [d, to]] of ([["localRegistration", "REGISTERED"], ["registration", "STARTED"], ["registration", "COMPLETED"], ["account", "ACTIVATED"], ["portal", "ACTIVE"], ["marketplace", "OPTED_IN"]] as const).entries()) r = applyTransition(r, d, to, ctx(i + 1));
    r = { ...r, marketingConsent: true };
    r = applyTransition(r, "account", "CLOSED", ctx(10));
    expect(r.states).toMatchObject({ account: "CLOSED", portal: "UNUSED", marketplace: "WITHDRAWN" });
    expect(r.institutionalHistoryRetained).toBe(true);
    expect(r.marketingConsent).toBe(false);
    r = applyTransition(r, "account", "ACTIVATED", ctx(11));
    expect(r.marketingConsent).toBe(false);
    expect(r.states.marketplace).toBe("WITHDRAWN");
  });

  it("metrics keep records, linked persons and activated accounts as different denominators", () => {
    const imported = applyTransition(newLifecycle("a"), "localRegistration", "IMPORTED", ctx(1));
    const active = ["localRegistration|REGISTERED", "registration|STARTED", "registration|COMPLETED", "account|ACTIVATED", "providerLinkage|PENDING", "providerLinkage|LINKED"]
      .reduce((acc, step, i) => { const [d, to] = step.split("|") as [never, string]; return applyTransition(acc, d, to, ctx(i + 1)); }, newLifecycle("b"));
    const m = deriveLifecycleMetrics([imported, setAssurance(active, "IA3")]);
    expect(m).toMatchObject({ distinctLocalRecords: 2, importedNotActivated: 1, activatedAccounts: 1, uniquelyLinkedPersons: 1, verifiedIdentities: 1 });
  });
});

describe("identifiers: scoped, opaque, never confused", () => {
  it("identical local numbers in two organizations are two records; one account manages several distinct people", () => {
    const reg = new IdentifierRegistry(newId);
    const a = reg.registerLocalRecord({ market: "EG", orgRef: "org_a", localNumber: "10045", origin: "IMPORT" });
    const b = reg.registerLocalRecord({ market: "EG", orgRef: "org_b", localNumber: "10045", origin: "REGISTRATION" });
    expect(a.mappingRef).not.toBe(b.mappingRef);
    expect(() => reg.registerLocalRecord({ market: "EG", orgRef: "org_a", localNumber: "10045", origin: "IMPORT" })).toThrow("LOCAL_RECORD_EXISTS");
    const parent = kupid(1), child = kupid(2);
    reg.bindAccount("issuer-1", "sub-1", parent, T0);
    reg.addManagedPerson("issuer-1", "sub-1", child);
    expect(reg.personsManagedBy("issuer-1", "sub-1").sort()).toEqual([parent, child].sort());
    // the same subject string from another issuer is a different account
    expect(reg.resolveAccount("issuer-2", "sub-1")).toBeNull();
    expect(() => reg.bindAccount("issuer-1", "sub-1", child, T0)).toThrow("ACCOUNT_ALREADY_BOUND");
  });

  it("rebinding needs a recovery reference and keeps the superseded binding", () => {
    const reg = new IdentifierRegistry(newId);
    reg.bindAccount("i", "s", kupid(1), T0);
    expect(() => reg.rebindAccount("i", "s", kupid(2), "", at(1))).toThrow("RECOVERY_REFERENCE_REQUIRED");
    const nb = reg.rebindAccount("i", "s", kupid(2), "case_1", at(1));
    expect(nb.recoveryRef).toBe("case_1");
    expect(reg.resolveAccount("i", "s")).toBe(kupid(2));
  });

  it("rotating aliases stop resolving after the grace period and never carry the internal id", () => {
    const reg = new IdentifierRegistry(newId);
    const p = kupid(3);
    const first = reg.rotateAlias(p, T0, 600);
    const second = reg.rotateAlias(p, at(5), 600);
    expect(reg.resolveAlias(first.alias, at(6))).toBe(p); // still inside grace
    expect(reg.resolveAlias(first.alias, at(16))).toBeNull();
    expect(reg.resolveAlias(second.alias, at(16))).toBe(p);
    expect(() => assertPublicSafe(`https://x.test/p/${p}`)).toThrow("INTERNAL_ID_IN_PUBLIC_VALUE");
    expect(() => assertPublicSafe(`https://x.test/p/${second.alias}`)).not.toThrow();
    expect(reg.retireAllAliases(p, at(20))).toBe(1);
    expect(reg.resolveAlias(second.alias, at(21))).toBeNull();
  });

  it("unlinking keeps the previous person in history", () => {
    const reg = new IdentifierRegistry(newId);
    const r = reg.registerLocalRecord({ market: "EG", orgRef: "o", localNumber: "1", origin: "IMPORT" });
    reg.linkLocalRecord(r.mappingRef, kupid(4), 0.9, T0);
    expect(() => reg.linkLocalRecord(r.mappingRef, kupid(5), 0.9, T0)).toThrow("LOCAL_RECORD_ALREADY_LINKED");
    const u = reg.unlinkLocalRecord(r.mappingRef, at(1));
    expect(u.personRef).toBeNull();
    expect(u.previousPersonRefs).toEqual([kupid(4)]);
  });
});

// ── 20,000-record synthetic claim run with before/after reconciliation ───────────────────────────────────────────
function syntheticSource(total: number) {
  const rnd = mulberry32(20261217);
  const rows: HistoricalRecordInput[] = [];
  const attachments: { attachmentId: string; sourceRowId: string }[] = [];
  const nid = (i: number) => String(29000000000000 + i * 7).padStart(14, "0");
  const mobile = (i: number) => `010${String(10_000_000 + (i % 15_000)).padStart(8, "0")}`; // shared household phones
  const dob = (i: number) => `19${60 + (i % 40)}-0${1 + (i % 9)}-1${i % 9}`;
  let expectedRejected = 0, expectedDupGroups = 0;
  for (let i = 0; i < total; i++) {
    if (i % 100 === 99) { rows.push({ sourceRowId: `r${i}`, localNumber: "" }); expectedRejected++; continue; } // blank number
    if (i % 200 === 150) { rows.push({ sourceRowId: `r${i}`, localNumber: `N${i - 1}`, nationalId: nid(i) }); expectedRejected++; continue; } // repeats the previous number
    const dupOf = i % 70 === 0 && i >= 70 ? i - 70 : null; // same person filed twice under different numbers
    if (dupOf !== null) expectedDupGroups++;
    rows.push({
      sourceRowId: `r${i}`, localNumber: `N${i}`, nationalId: nid(dupOf ?? i), mobile: mobile(i), dob: dob(dupOf ?? i),
      displayName: `Patient ${i}`, sensitive: i % 500 === 7, attachmentCount: rnd() < 0.2 ? 1 : 0,
    });
    if (rows[rows.length - 1]!.attachmentCount) attachments.push({ attachmentId: `a${i}`, sourceRowId: `r${i}` });
  }
  for (let k = 0; k < 200; k++) attachments.push({ attachmentId: `orphan${k}`, sourceRowId: `missing${k}` });
  return { rows, attachments, expectedRejected, expectedDupGroups };
}

function engine() {
  const ids = new IdentifierRegistry(newId);
  return { ids, eng: new ClaimEngine(ids, { blindKey: KEY, newId, maxAttempts: 5, windowSeconds: 3600 }) };
}

function claim(over: Partial<ClaimInput> & Pick<ClaimInput, "claimId" | "claimantPersonRef">): ClaimInput {
  return {
    claimantAssurance: "IA3", method: "INVITATION", market: "EG", orgRef: "org_x", possessionVerified: true,
    presented: {}, now: at(1), ...over,
  };
}

describe("claim: import creates local records only; 20,000 synthetic source rows reconcile", () => {
  const N = 20_000;
  const src = syntheticSource(N);
  const { ids, eng } = engine();
  const report = eng.importHistoricalRecords("EG", "org_x", src.rows, src.attachments);

  it("reconciles counts and activates nothing", () => {
    expect(report.sourceRecords).toBe(N);
    expect(report.imported + report.rejectedRows).toBe(N);
    expect(report.rejectedRows).toBe(src.expectedRejected);
    expect(report.imported).toBe(eng.records.size);
    expect(report.accountsActivated).toBe(0);
    expect(report.marketingAudiencesCreated).toBe(0);
    expect(report.personsLinked).toBe(0);
    expect([...eng.records.keys()].every((ref) => ids.getLocalRecord(ref)!.personRef === null)).toBe(true);
    expect(report.orphanAttachments).toBe(200);
    expect(report.attachmentsKept + report.orphanAttachments).toBe(src.attachments.length);
    expect(report.sharedMobileRecords).toBeGreaterThan(0); // households share numbers; they are never merged
    expect(report.duplicateGroups).toBeGreaterThan(0);
    expect(report.recordsInDuplicateGroups).toBeGreaterThanOrEqual(report.duplicateGroups * 2);
  });

  it("the same imported population is identical before and after claims except for the claimed records", () => {
    const before = eng.counts();
    const p1 = kupid(11);
    const rowI = 1234; // plain record: not sensitive, not duplicated
    const row = src.rows[rowI]!;
    eng.submitClaim(claim({ claimId: "c-ok", claimantPersonRef: p1, presented: { localNumber: row.localNumber, nationalId: row.nationalId, dob: row.dob }, now: at(2) }));
    expect(eng.counts().records).toBe(before.records);
    const conf = eng.getConfirmation("c-ok", p1);
    expect(conf).not.toBeNull();
    expect(conf!.maskedName).toMatch(/^P\*+ \d\*+|^P\*+ \*/);
    expect(JSON.stringify(conf)).not.toContain(row.nationalId!);
    expect(eng.confirmLink("c-ok", p1, true, at(3)).linked).toBe(true);
    const after = eng.counts();
    expect(after.records).toBe(before.records);
    expect(after.byStatus.LINKED).toBe(1);
    expect([...eng.records.keys()].filter((ref) => ids.getLocalRecord(ref)!.personRef).length).toBe(1);
  });
});

describe("claim: wrong identity, weak evidence, competing claims, duplicates, refusal and throttling", () => {
  function seeded() {
    const { ids, eng } = engine();
    const rows: HistoricalRecordInput[] = [
      { sourceRowId: "1", localNumber: "A1", nationalId: "29001011234567", mobile: "01012345678", dob: "1990-01-01", displayName: "Ahmed Mohamed Ali" },
      { sourceRowId: "2", localNumber: "A2", nationalId: "29505051234567", mobile: "01012345678", dob: "1995-05-05", displayName: "Sara Ali Hassan" },
      { sourceRowId: "3", localNumber: "A3", nationalId: "29101011111111", mobile: "01155555555", dob: "1991-01-01", displayName: "Omar Samy", sensitive: true },
      { sourceRowId: "4", localNumber: "A4", nationalId: "28801011222222", mobile: "01166666666", dob: "1988-01-01", displayName: "Dup One" },
      { sourceRowId: "5", localNumber: "A5", nationalId: "28801011222222", mobile: "01177777777", dob: "1988-01-01", displayName: "Dup One" },
    ];
    eng.importHistoricalRecords("EG", "org_x", rows);
    return { ids, eng };
  }
  const NEUTRAL = { received: true, message: "CLAIM_RECEIVED" };
  const strip = (r: { received: true; message: string }) => ({ received: r.received, message: r.message });

  it("always answers with the same neutral response, whatever the outcome", () => {
    const { eng } = seeded();
    const ok = eng.submitClaim(claim({ claimId: "n1", claimantPersonRef: kupid(21), presented: { nationalId: "29001011234567", dob: "1990-01-01" } }));
    const wrong = eng.submitClaim(claim({ claimId: "n2", claimantPersonRef: kupid(22), presented: { nationalId: "29999999999999", dob: "2000-01-01" } }));
    const none = eng.submitClaim(claim({ claimId: "n3", claimantPersonRef: kupid(23), orgRef: "no_such_org", presented: { nationalId: "29001011234567" } }));
    expect([ok, wrong, none].map(strip)).toEqual([NEUTRAL, NEUTRAL, NEUTRAL]);
    expect(eng.claims.get("n1")!.status).toBe("CONFIRMABLE");
    expect(eng.claims.get("n2")!.status).toBe("REJECTED");
    expect(eng.claims.get("n3")!.status).toBe("REJECTED");
    // a wrong claimant never gets a confirmation, not even for another person's claim id
    expect(eng.getConfirmation("n1", kupid(22))).toBeNull();
    expect(eng.getConfirmation("n2", kupid(22))).toBeNull();
  });

  it("phone or name similarity alone never links, and possessing the message alone is not enough", () => {
    const { eng } = seeded();
    eng.submitClaim(claim({ claimId: "p1", claimantPersonRef: kupid(31), presented: { mobile: "01155555555" } }));
    expect(eng.claims.get("p1")!.status).toBe("REJECTED");
    eng.submitClaim(claim({ claimId: "p2", claimantPersonRef: kupid(32), presented: { mobile: "01012345678", dob: "1990-01-01" } }));
    expect(eng.claims.get("p2")!.status).toBe("UNDER_REVIEW"); // two factors, no national id, no record number: restricted review
    eng.submitClaim(claim({ claimId: "p3", claimantPersonRef: kupid(33), possessionVerified: false, presented: { nationalId: "29001011234567", dob: "1990-01-01" } }));
    expect(eng.claims.get("p3")!.status).not.toBe("CONFIRMABLE");
  });

  it("competing claims on the same record both go to restricted review and the owner is told through a safe channel", () => {
    const { eng } = seeded();
    const a = kupid(41), b = kupid(42);
    eng.submitClaim(claim({ claimId: "k1", claimantPersonRef: a, presented: { nationalId: "29505051234567", dob: "1995-05-05" } }));
    expect(eng.claims.get("k1")!.status).toBe("CONFIRMABLE");
    eng.submitClaim(claim({ claimId: "k2", claimantPersonRef: b, presented: { nationalId: "29505051234567", dob: "1995-05-05" } }));
    expect(eng.claims.get("k1")!.status).toBe("UNDER_REVIEW");
    expect(eng.claims.get("k2")!.status).toBe("UNDER_REVIEW");
    expect(eng.notifications.some((n) => n.template === "CLAIM_COMPETING" && n.toPersonRef === a && n.containsPhi === false)).toBe(true);
    expect(() => eng.resolveReview("k1", "rev_1", "rev_1", true, at(5))).toThrow("TWO_DISTINCT_REVIEWERS_REQUIRED");
    expect(eng.resolveReview("k1", "rev_1", "rev_2", true, at(5))).toBe("REJECTED"); // competing claims are never auto-approved by one review
    expect(eng.confirmLink("k1", a, true, at(6)).linked).toBe(false);
  });

  it("duplicate files and sensitive records go to restricted review", () => {
    const { eng } = seeded();
    eng.submitClaim(claim({ claimId: "d1", claimantPersonRef: kupid(51), presented: { nationalId: "28801011222222", dob: "1988-01-01" } }));
    expect(eng.claims.get("d1")!.status).toBe("UNDER_REVIEW");
    eng.submitClaim(claim({ claimId: "s1", claimantPersonRef: kupid(52), presented: { nationalId: "29101011111111", dob: "1991-01-01" } }));
    expect(eng.claims.get("s1")!.status).toBe("UNDER_REVIEW");
    // an earlier claim on the same record would make a second claimant a competitor, so verify the document path on a fresh engine
    const fresh = seeded().eng;
    fresh.submitClaim(claim({ claimId: "s2", claimantPersonRef: kupid(53), documentVerified: true, presented: { nationalId: "29101011111111", dob: "1991-01-01" } }));
    expect(fresh.claims.get("s2")!.status).toBe("CONFIRMABLE");
  });

  it("refusal and low assurance never link", () => {
    const { eng, ids } = seeded();
    const p = kupid(61);
    eng.submitClaim(claim({ claimId: "r1", claimantPersonRef: p, presented: { nationalId: "29001011234567", dob: "1990-01-01" } }));
    expect(eng.confirmLink("r1", p, false, at(2)).linked).toBe(false);
    expect(eng.claims.get("r1")!.status).toBe("WITHDRAWN");
    eng.submitClaim(claim({ claimId: "r2", claimantPersonRef: kupid(62), claimantAssurance: "IA1", presented: { nationalId: "29001011234567", dob: "1990-01-01" } }));
    expect(eng.claims.get("r2")!.status).toBe("NEEDS_ASSURANCE");
    expect([...eng.records.keys()].every((r) => ids.getLocalRecord(r)!.personRef === null)).toBe(true);
  });

  it("throttles repeated attempts without changing the response", () => {
    const { eng } = seeded();
    const p = kupid(71);
    const out = Array.from({ length: 7 }, (_, i) => eng.submitClaim(claim({ claimId: `t${i}`, claimantPersonRef: p, presented: { nationalId: "29999999999999" }, now: at(i) })));
    expect(new Set(out.map((o) => `${o.received}${o.message}`)).size).toBe(1);
    expect(eng.claims.get("t6")!.status).toBe("THROTTLED");
  });

  it("dispute, freeze and unlink revoke every downstream surface, notify safely, and are reversible by two reviewers", () => {
    const { eng, ids } = seeded();
    const p = kupid(81);
    eng.submitClaim(claim({ claimId: "u1", claimantPersonRef: p, presented: { nationalId: "29001011234567", dob: "1990-01-01" } }));
    const { linkRef } = eng.confirmLink("u1", p, true, at(2));
    const o1 = eng.freeze("u1", at(3));
    expect(o1.surfaces).toEqual(["SESSIONS", "SHARES", "DOWNLOADS", "CACHES", "EXPORTS", "BACKGROUND_JOBS"]);
    expect(eng.claims.get("u1")!.status).toBe("FROZEN");
    expect(eng.restore("u1", "m1", "c1", at(4))).toBe("LINKED");
    eng.dispute("u1", at(5));
    expect(eng.claims.get("u1")!.status).toBe("DISPUTED");
    eng.unlink("u1", at(6));
    expect(ids.getLocalRecord(linkRef!)!.personRef).toBeNull();
    expect(ids.getLocalRecord(linkRef!)!.previousPersonRefs).toEqual([p]);
    expect(() => eng.restore("u1", "m1", "m1", at(7))).toThrow("TWO_DISTINCT_REVIEWERS_REQUIRED");
    expect(eng.restore("u1", "m1", "c1", at(7))).toBe("LINKED");
    expect(eng.revocations).toHaveLength(3);
    expect(eng.notifications.every((n) => n.containsPhi === false && n.channel === "APPROVED_SAFE_CHANNEL")).toBe(true);
    expect(() => eng.freeze("none", at(8))).toThrow("NO_ACTIVE_LINK");
  });
});

describe("recovery and exceptions", () => {
  it("a lost device ends its sessions at once and tells the owner", () => {
    const rec = new RecoveryService();
    rec.trustDevice("acc", "dev1", "phone", T0);
    rec.openSession("acc", "s1", "dev1", T0);
    rec.openSession("acc", "s2", "dev2", T0);
    expect(rec.revokeDevice("acc", "dev1", at(1))).toEqual(["s1"]);
    expect(rec.state("acc").activeSessions.size).toBe(1);
    expect(rec.notices.some((n) => n.template === "DEVICE_REVOKED")).toBe(true);
  });

  it("a contact reset cannot take an account over: independent evidence, cooling period, old contact notified, owner can cancel", () => {
    const rec = new RecoveryService();
    rec.openCase({ caseId: "c1", accountRef: "acc", kind: "REASSIGNED_SIM", now: T0 });
    expect(rec.completeVerification("c1", "IA1", true, "blind_new", T0).status).toBe("DENIED");
    rec.openCase({ caseId: "c2", accountRef: "acc", kind: "CHANGED_PHONE", now: T0 });
    expect(rec.completeVerification("c2", "IA4", false, "blind_new", T0).status).toBe("DENIED"); // evidence came from the contact being replaced
    rec.openCase({ caseId: "c3", accountRef: "acc", kind: "CHANGED_PHONE", now: T0 });
    const cooling = rec.completeVerification("c3", "IA3", true, "blind_new", T0);
    expect(cooling.status).toBe("COOLING");
    expect(rec.notices.find((n) => n.template === "CONTACT_CHANGE_STARTED")!.includeOldContact).toBe(true);
    expect(() => rec.assertMayShare("acc", at(60))).toThrow("CONTACT_CHANGE_COOLING");
    expect(() => rec.finishCooling("c3", at(60))).toThrow("COOLING_NOT_ELAPSED");
    const after = new Date(Date.parse(T0) + (CONTACT_CHANGE_COOLING_SECONDS + 1) * 1000).toISOString();
    expect(rec.finishCooling("c3", after).status).toBe("COMPLETED");
    expect(() => rec.assertMayShare("acc", after)).not.toThrow();
  });

  it("the owner cancels a pending reset", () => {
    const rec = new RecoveryService();
    rec.openCase({ caseId: "c", accountRef: "a", kind: "CHANGED_PHONE", now: T0 });
    rec.completeVerification("c", "IA3", true, "blind_new", T0);
    expect(rec.cancelCooling("c", at(5)).status).toBe("DENIED");
    expect(() => rec.assertMayShare("a", at(6))).not.toThrow();
  });

  it("frozen accounts refuse sessions and sharing but never block local assisted care; unfreeze needs a completed recovery", () => {
    const rec = new RecoveryService();
    rec.openSession("acc", "s1", "d1", T0);
    expect(rec.freezeAccount("acc", at(1))).toEqual(["s1"]);
    expect(() => rec.openSession("acc", "s2", "d1", at(2))).toThrow("ACCOUNT_FROZEN");
    expect(() => rec.assertMayShare("acc", at(2))).toThrow("ACCOUNT_FROZEN");
    expect(rec.assistedCareAllowed("acc")).toBe(true);
    rec.openCase({ caseId: "r", accountRef: "acc", kind: "DUPLICATE_ACCOUNT", now: at(3) });
    expect(() => rec.unfreezeAccount("acc", "r", at(4))).toThrow("COMPLETED_RECOVERY_REQUIRED");
    rec.completeVerification("r", "IA3", true, null, at(4));
    rec.unfreezeAccount("acc", "r", at(5));
    expect(rec.state("acc").frozen).toBe(false);
  });

  it("deceased and contested cases are restricted manual cases with no automatic inheritance", () => {
    const rec = new RecoveryService();
    const d = rec.openCase({ caseId: "d", accountRef: "acc", kind: "DECEASED_REQUEST", now: T0 });
    expect(d).toMatchObject({ status: "ESCALATED", restricted: true });
    expect(() => rec.completeVerification("d", "IA4", true, null, T0)).toThrow("RESTRICTED_CASE_MANUAL_ONLY");
    expect(() => rec.resolveEscalated("d", "m", "m", true, T0)).toThrow("TWO_DISTINCT_REVIEWERS_REQUIRED");
    const out = rec.resolveEscalated("d", "m", "c", true, T0);
    expect(out.status).toBe("DENIED");
    expect(out.notes).toContain("closed_without_transfer");
  });

  it("recovery and unmerge queue every active share for revalidation", () => {
    const rec = new RecoveryService();
    expect(rec.queueRevalidation([{ grantRef: "g1", personRef: "p", recipientRef: "r" }, { grantRef: "g2", personRef: "p", recipientRef: "r2" }])).toBe(2);
    expect(rec.revalidationQueue).toHaveLength(2);
  });
});
