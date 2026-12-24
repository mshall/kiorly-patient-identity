/*
 * Human duplicate review (S16: "human duplicate review", "no phone-only automatic merge", corrections, full review history).
 *
 * The matcher only ever PROPOSES. A pair of person refs enters the queue with the matcher's evidence (attributes and results,
 * never values). Two DIFFERENT reviewers must agree for a decision; if they disagree a third distinct reviewer adjudicates.
 * An approved MERGE produces the maker-checker approval object that `EmpiRegistry.mergeMasters` already requires, so there is
 * no path from a score to a merge. Phone-only evidence, and evidence containing a conflicting strong identifier, can never be
 * approved as a merge. A final decision can be CORRECTED: the original stays in the history, the case reopens for two fresh
 * votes, and when a merge was already executed the case says an unmerge is required (it never unmerges by itself).
 *
 * Every step is an entry in a tamper-evident chain: the full review history is the chain filtered by case.
 * Pure and in-memory: refs and evidence attribute names only, no patient values.
 */
import { HashChain, type Chained } from "./audit-chain.js";
import type { EmpiMergeApproval } from "./empi-registry.js";
import { isKupid } from "./kupid.js";
import type { MatchOutcome, MatchReason, MatchResult } from "./matching.js";
import { IdentityError, toDate, type NowInput } from "./util.js";

export type ReviewDecision = "MERGE" | "NOT_DUPLICATE";
export type DuplicateCaseStatus = "OPEN" | "IN_REVIEW" | "NEEDS_INFO" | "ESCALATED" | "MERGE_APPROVED" | "MERGED" | "NOT_DUPLICATE" | "REOPENED";

export interface ReviewEvidence {
  outcome: MatchOutcome;
  score: number;
  /** Attribute and result only; never the compared values. */
  reasons: { attribute: string; result: MatchReason["result"]; weight: number }[];
  /** Only the mobile number agrees (shared household or recycled number looks the same): merge is forbidden. */
  phoneOnly: boolean;
  /** A strong identifier on both sides differs: these are different people or a data error, never a merge. */
  conflictingStrongIdentifier: boolean;
}

export interface Vote { reviewerRef: string; decision: ReviewDecision; reason: string; at: string }

export interface DuplicateCase {
  caseId: string;
  personA: string;
  personB: string;
  status: DuplicateCaseStatus;
  evidence: ReviewEvidence;
  /** Votes of the current round (a correction starts a new round; earlier rounds stay in the history). */
  votes: Vote[];
  round: number;
  mergeId?: string;
  /** Set by a correction after a merge was executed: the product must unmerge through the registry (maker-checker). */
  unmergeRequired?: string;
}

type Entry = { caseId: string; at: string; actorRef: string; action: string; round: number; note?: string; decision?: ReviewDecision; mergeId?: string };

const STRONG = new Set(["nationalId", "passport", "externalId"]);
const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/** Reads only the structure of a match result. */
export function reviewEvidenceFromMatch(m: MatchResult): ReviewEvidence {
  const agree = m.reasons.filter((r) => r.result === "agree" || r.result === "partial");
  const phoneOnly = agree.length > 0 && agree.every((r) => r.attribute === "mobile");
  const conflicting = m.reasons.some((r) => r.result === "disagree" && STRONG.has(r.attribute));
  return {
    outcome: m.outcome, score: m.score, phoneOnly, conflictingStrongIdentifier: conflicting,
    reasons: m.reasons.map((r) => ({ attribute: r.attribute, result: r.result, weight: r.weight })),
  };
}

export class DuplicateReviewQueue {
  private readonly chain = new HashChain<Entry>();
  private readonly cases = new Map<string, DuplicateCase>();
  private readonly byPair = new Map<string, string[]>();

  /**
   * Queue a pair the matcher proposed. Only POSSIBLE_MATCH, CONFLICT and VERIFIED_EXISTING enter (even a verified match is a
   * human decision here). A pair already open returns the open case; a pair a human already decided NOT_DUPLICATE is not
   * re-queued unless the caller says new evidence exists.
   */
  enqueue(input: { caseId: string; personA: string; personB: string; match: MatchResult; newEvidence?: boolean; now: NowInput }): { caseId: string; status: DuplicateCaseStatus | "SUPPRESSED" } {
    if (!isKupid(input.personA) || !isKupid(input.personB) || input.personA === input.personB) throw new IdentityError("INVALID_PAIR");
    if (!["POSSIBLE_MATCH", "CONFLICT", "VERIFIED_EXISTING"].includes(input.match.outcome)) throw new IdentityError("NOT_A_REVIEWABLE_MATCH");
    if (!nonBlank(input.caseId) || this.cases.has(input.caseId)) throw new IdentityError("CASE_ID_INVALID_OR_REUSED");
    const key = pairKey(input.personA, input.personB);
    const prior = (this.byPair.get(key) ?? []).map((id) => this.cases.get(id)!);
    const open = prior.find((c) => !["NOT_DUPLICATE", "MERGED"].includes(c.status));
    if (open) return { caseId: open.caseId, status: open.status };
    const dismissed = prior.find((c) => c.status === "NOT_DUPLICATE");
    if (dismissed && !input.newEvidence) return { caseId: dismissed.caseId, status: "SUPPRESSED" };
    const c: DuplicateCase = {
      caseId: input.caseId, personA: input.personA, personB: input.personB, status: "OPEN",
      evidence: reviewEvidenceFromMatch(input.match), votes: [], round: 1,
    };
    this.cases.set(c.caseId, c);
    this.byPair.set(key, [...(this.byPair.get(key) ?? []), c.caseId]);
    this.log(c, "system", "ENQUEUED", input.now, `${c.evidence.outcome}${dismissedNote(dismissed)}`);
    return { caseId: c.caseId, status: c.status };
  }

  /** A reviewer's vote. The second distinct reviewer either completes the decision or sends the case to adjudication. */
  vote(caseId: string, reviewerRef: string, decision: ReviewDecision, reason: string, now: NowInput): DuplicateCaseStatus {
    const c = this.mustGet(caseId);
    if (!["OPEN", "IN_REVIEW", "NEEDS_INFO", "REOPENED"].includes(c.status)) throw new IdentityError("CASE_NOT_VOTABLE");
    if (!nonBlank(reviewerRef) || !nonBlank(reason)) throw new IdentityError("REVIEWER_AND_REASON_REQUIRED");
    if (c.votes.some((v) => v.reviewerRef === reviewerRef)) throw new IdentityError("TWO_DISTINCT_REVIEWERS_REQUIRED");
    this.assertMayDecide(c, decision);
    const at = toDate(now).toISOString();
    c.votes.push({ reviewerRef, decision, reason, at });
    this.log(c, reviewerRef, `VOTE_${decision}`, now, reason, decision);
    if (c.votes.length === 1) c.status = "IN_REVIEW";
    else if (c.votes[0]!.decision === c.votes[1]!.decision) this.finalise(c, decision, now);
    else { c.status = "ESCALATED"; this.log(c, "system", "ESCALATED", now, "reviewers_disagree"); }
    return c.status;
  }

  /** Third, distinct reviewer settles a disagreement. */
  adjudicate(caseId: string, reviewerRef: string, decision: ReviewDecision, reason: string, now: NowInput): DuplicateCaseStatus {
    const c = this.mustGet(caseId);
    if (c.status !== "ESCALATED") throw new IdentityError("NOT_ESCALATED");
    if (!nonBlank(reviewerRef) || !nonBlank(reason)) throw new IdentityError("REVIEWER_AND_REASON_REQUIRED");
    if (c.votes.some((v) => v.reviewerRef === reviewerRef)) throw new IdentityError("ADJUDICATOR_MUST_BE_A_THIRD_REVIEWER");
    this.assertMayDecide(c, decision);
    c.votes.push({ reviewerRef, decision, reason, at: toDate(now).toISOString() });
    this.log(c, reviewerRef, `ADJUDICATE_${decision}`, now, reason, decision);
    this.finalise(c, decision, now);
    return c.status;
  }

  /** The reviewer needs something else (a document, a call). No decision is taken and no vote is cleared. */
  requestInfo(caseId: string, reviewerRef: string, note: string, now: NowInput): void {
    const c = this.mustGet(caseId);
    if (!["OPEN", "IN_REVIEW", "NEEDS_INFO", "REOPENED"].includes(c.status)) throw new IdentityError("CASE_NOT_VOTABLE");
    if (!nonBlank(reviewerRef) || !nonBlank(note)) throw new IdentityError("REVIEWER_AND_REASON_REQUIRED");
    c.status = "NEEDS_INFO";
    this.log(c, reviewerRef, "NEEDS_INFO", now, note);
  }

  /** The approval object `EmpiRegistry.mergeMasters` takes. Only an approved merge has one. */
  approvalFor(caseId: string): EmpiMergeApproval {
    const c = this.mustGet(caseId);
    if (c.status !== "MERGE_APPROVED") throw new IdentityError("MERGE_NOT_APPROVED");
    const merges = c.votes.filter((v) => v.decision === "MERGE");
    return { operatorRef: merges[0]!.reviewerRef, approverRef: merges[1]!.reviewerRef, reason: `duplicate_review:${c.caseId}:round${c.round}` };
  }

  /** Record that the registry executed the merge for an approved case. */
  markMerged(caseId: string, mergeId: string, now: NowInput): void {
    const c = this.mustGet(caseId);
    if (c.status !== "MERGE_APPROVED") throw new IdentityError("MERGE_NOT_APPROVED");
    if (!nonBlank(mergeId)) throw new IdentityError("MERGE_ID_REQUIRED");
    c.status = "MERGED";
    c.mergeId = mergeId;
    this.log(c, "system", "MERGE_EXECUTED", now, undefined, undefined, mergeId);
  }

  /**
   * Correct a final decision. History is kept, the case reopens for two fresh votes. If the merge had been executed the case
   * is flagged `unmergeRequired`: the reviewers then use the registry's own maker-checker unmerge.
   */
  correct(caseId: string, reviewerRef: string, reason: string, now: NowInput): DuplicateCase {
    const c = this.mustGet(caseId);
    if (!["MERGE_APPROVED", "MERGED", "NOT_DUPLICATE"].includes(c.status)) throw new IdentityError("NOTHING_TO_CORRECT");
    if (!nonBlank(reviewerRef) || !nonBlank(reason)) throw new IdentityError("REVIEWER_AND_REASON_REQUIRED");
    if (c.status === "MERGED") c.unmergeRequired = c.mergeId;
    this.log(c, reviewerRef, "CORRECTION_OPENED", now, reason, undefined, c.mergeId);
    c.round += 1;
    c.votes = [];
    c.status = "REOPENED";
    return this.snapshot(c);
  }

  /** The unmerge happened in the registry: the flag clears, the correction round goes on. */
  markUnmerged(caseId: string, now: NowInput): void {
    const c = this.mustGet(caseId);
    if (!c.unmergeRequired) throw new IdentityError("NO_UNMERGE_PENDING");
    this.log(c, "system", "UNMERGE_EXECUTED", now, undefined, undefined, c.unmergeRequired);
    delete c.unmergeRequired;
    delete c.mergeId;
  }

  get(caseId: string): DuplicateCase {
    return this.snapshot(this.mustGet(caseId));
  }

  openCases(): DuplicateCase[] {
    return [...this.cases.values()].filter((c) => !["NOT_DUPLICATE", "MERGED"].includes(c.status)).map((c) => this.snapshot(c));
  }

  /** Full review history of one case, oldest first, every round included. */
  history(caseId: string): readonly Chained<Entry>[] {
    this.mustGet(caseId);
    return this.chain.entries().filter((e) => e.caseId === caseId);
  }

  verifyHistory(): { ok: boolean; brokenAt: number | null } {
    return this.chain.verify();
  }

  private assertMayDecide(c: DuplicateCase, decision: ReviewDecision): void {
    if (decision !== "MERGE") return;
    if (c.evidence.phoneOnly) throw new IdentityError("PHONE_ONLY_MERGE_FORBIDDEN");
    if (c.evidence.conflictingStrongIdentifier) throw new IdentityError("CONFLICTING_STRONG_IDENTIFIERS_MERGE_FORBIDDEN");
  }

  private finalise(c: DuplicateCase, decision: ReviewDecision, now: NowInput): void {
    c.status = decision === "MERGE" ? "MERGE_APPROVED" : "NOT_DUPLICATE";
    this.log(c, "system", c.status, now, undefined, decision);
  }

  private mustGet(caseId: string): DuplicateCase {
    const c = this.cases.get(caseId);
    if (!c) throw new IdentityError("CASE_NOT_FOUND");
    return c;
  }

  private snapshot(c: DuplicateCase): DuplicateCase {
    return structuredClone(c);
  }

  private log(c: DuplicateCase, actorRef: string, action: string, now: NowInput, note?: string, decision?: ReviewDecision, mergeId?: string): void {
    this.chain.append({ caseId: c.caseId, at: toDate(now).toISOString(), actorRef, action, round: c.round, ...(note ? { note } : {}), ...(decision ? { decision } : {}), ...(mergeId ? { mergeId } : {}) });
  }
}

function dismissedNote(d: DuplicateCase | undefined): string {
  return d ? `;new_evidence_after:${d.caseId}` : "";
}
