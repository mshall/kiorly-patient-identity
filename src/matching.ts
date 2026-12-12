import {
  arabicSkeletonTokens, hasArabicLetters, latinSkeletonTokens, normalizeArabicName, tokenizeName, transliterationKeys,
} from "./arabic.js";
import { stripNonDigits } from "./digits.js";
import { ageInYears } from "./dates.js";
import { clamp01, round, type NowInput } from "./util.js";

/*
 * Patient matcher. Deterministic, explainable, conservative.
 *
 * HARD RULES (enforced by construction and by tests):
 *  - VERIFIED_EXISTING is reachable ONLY through an agreeing strong identifier (national id / passport / external id, per policy).
 *    Name, date of birth and phone, alone or in any combination, can never produce it. A shared household phone never merges people.
 *  - Approximate age is compared separately and is never turned into a date of birth.
 *  - Missing data is "missing", never a guess. Reasons carry attribute names and results only, never patient values.
 *  - Thresholds in DEFAULT_MATCH_POLICY are UNCALIBRATED starting points (see README: calibrate on a representative synthetic set).
 */

export type SexValue = "male" | "female" | "other" | "unknown";

export interface ExternalId { system: string; value: string }

export interface PatientRecord {
  /** Caller's opaque id for this record (becomes `candidateId`). */
  id?: string;
  nationalId?: string;
  nationalIdCountry?: string;
  passportNo?: string;
  passportCountry?: string;
  mobileE164?: string;
  mobileVerified?: boolean;
  /** YYYY-MM-DD (YYYY-MM or YYYY allowed as a partial date). Never derived from approxAgeYears. */
  dob?: string;
  approxAgeYears?: number;
  sex?: SexValue;
  nameAr?: string;
  nameEn?: string;
  previousNames?: string[];
  mrn?: string;
  externalIds?: ExternalId[];
}

export type MatchOutcome = "VERIFIED_EXISTING" | "POSSIBLE_MATCH" | "CONFLICT" | "NO_MATCH" | "INSUFFICIENT_INFO";
export type ReasonResult = "agree" | "disagree" | "partial" | "missing";
export type StrongIdentifier = "nationalId" | "passport" | "externalId" | "mrn";

export interface MatchReason {
  attribute: string;
  result: ReasonResult;
  weight: number;
  /** Similarity 0..1 when the attribute is compared fuzzily (names). */
  similarity?: number;
}

export interface MatchResult {
  candidateId: string;
  outcome: MatchOutcome;
  score: number;
  reasons: MatchReason[];
}

export interface MatchPolicy {
  weights: {
    nationalId: number; passport: number; externalId: number; mrn: number;
    mobile: number; mobileVerifiedBonus: number; dob: number; sex: number; name: number; approxAge: number;
  };
  /** Identifiers whose agreement is strong evidence. mrn is OFF by default: MRNs are only unique inside one tenant. */
  strongIdentifiers: StrongIdentifier[];
  /** Strong identifiers whose DISAGREEMENT (both present, different) counts as a conflicting identity claim. Passports are renewable, so not here. */
  conflictOnDisagree: StrongIdentifier[];
  /** Score floor given by an agreeing strong identifier before supporting evidence is added. */
  strongBaseScore: number;
  /** Without an agreeing strong identifier the score is capped here, so it can never look "verified". */
  maxScoreWithoutStrongIdentifier: number;
  /** Cap when name is missing on either side (dob plus phone only is weak). */
  maxScoreWithoutName: number;
  /** Cap when the given (first) name clearly differs but the rest of the name looks alike and no strong identifier agrees: siblings and twins share a surname, dob and phone. */
  maxScoreOnGivenNameMismatch: number;
  thresholds: { possible: number; probable: number };
  name: {
    agreeAtLeast: number; partialAtLeast: number; conflictBelow: number;
    /** Given name (first token) similarity below this caps the name result at partial: twins and siblings share surnames. */
    firstNameFloor: number; partialCap: number; minTokensToAgree: number;
    /** Multiplier on similarities found through cross-script consonant skeletons (weaker evidence). */
    skeletonFactor: number; previousNameFactor: number;
  };
  approxAgeToleranceYears: number;
  disagreePenalty: { dob: number; sex: number; name: number; approxAge: number };
  /** Minimum informative attributes among name, dob, mobile when the query has no strong identifier. */
  minInformativeAttributes: number;
}

export const DEFAULT_MATCH_POLICY: MatchPolicy = {
  weights: { nationalId: 0.9, passport: 0.85, externalId: 0.8, mrn: 0.3, mobile: 0.15, mobileVerifiedBonus: 0.05, dob: 0.25, sex: 0.05, name: 0.4, approxAge: 0.1 },
  strongIdentifiers: ["nationalId", "passport", "externalId"],
  conflictOnDisagree: ["nationalId", "externalId"],
  strongBaseScore: 0.9,
  maxScoreWithoutStrongIdentifier: 0.89,
  maxScoreWithoutName: 0.79,
  maxScoreOnGivenNameMismatch: 0.59,
  thresholds: { possible: 0.6, probable: 0.8 },
  name: { agreeAtLeast: 0.9, partialAtLeast: 0.75, conflictBelow: 0.7, firstNameFloor: 0.85, partialCap: 0.6, minTokensToAgree: 2, skeletonFactor: 0.95, previousNameFactor: 0.95 },
  approxAgeToleranceYears: 3,
  disagreePenalty: { dob: 1, sex: 1, name: 0.5, approxAge: 0.5 },
  minInformativeAttributes: 2,
};

export interface MatchOptions {
  /** Needed only to compare an approximate age with a stored date of birth. */
  now?: NowInput;
}

// ---------------------------------------------------------------------------------------------------------------------------
// String similarity
// ---------------------------------------------------------------------------------------------------------------------------

/** Jaro similarity. */
export function jaro(a: string, b: string): number {
  if (a === b) return a.length === 0 ? 1 : 1;
  const la = a.length, lb = b.length;
  if (la === 0 || lb === 0) return 0;
  const range = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const am = new Array<boolean>(la).fill(false);
  const bm = new Array<boolean>(lb).fill(false);
  let matches = 0;
  for (let i = 0; i < la; i++) {
    const lo = Math.max(0, i - range), hi = Math.min(lb - 1, i + range);
    for (let j = lo; j <= hi; j++) {
      if (!bm[j] && a[i] === b[j]) { am[i] = true; bm[j] = true; matches++; break; }
    }
  }
  if (matches === 0) return 0;
  let t = 0, k = 0;
  for (let i = 0; i < la; i++) {
    if (!am[i]) continue;
    while (!bm[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const m = matches;
  return (m / la + m / lb + (m - t / 2) / m) / 3;
}

/** Jaro-Winkler similarity (prefix scale 0.1, prefix length up to 4, boost only when Jaro >= 0.7). Implemented here, no dependency. */
export function jaroWinkler(a: string, b: string, prefixScale = 0.1): number {
  const j = jaro(a, b);
  if (j < 0.7) return j;
  let l = 0;
  const max = Math.min(4, a.length, b.length);
  while (l < max && a[l] === b[l]) l++;
  return j + l * prefixScale * (1 - j);
}

/**
 * Order independent token set similarity: greedy one-to-one pairing of the best Jaro-Winkler pairs, normalised Dice style
 * (2 * sum / (|A| + |B|)) so extra or missing tokens lower the score and one token can never match two.
 */
export function tokenSetJaroWinkler(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const usedA = new Array<boolean>(a.length).fill(false);
  const usedB = new Array<boolean>(b.length).fill(false);
  const sims: number[][] = a.map((x) => b.map((y) => jaroWinkler(x, y)));
  let sum = 0;
  const pairs = Math.min(a.length, b.length);
  for (let p = 0; p < pairs; p++) {
    let best = -1, bi = -1, bj = -1;
    for (let i = 0; i < a.length; i++) {
      if (usedA[i]) continue;
      for (let j = 0; j < b.length; j++) {
        if (usedB[j]) continue;
        if (sims[i]![j]! > best) { best = sims[i]![j]!; bi = i; bj = j; }
      }
    }
    usedA[bi] = true; usedB[bj] = true; sum += best;
  }
  return (2 * sum) / (a.length + b.length);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------------------------------------

interface NameForms { ar: string[][]; key: string[][]; skel: string[][] }
const emptyForms = (): NameForms => ({ ar: [], key: [], skel: [] });

function addName(forms: NameForms, name: string): void {
  if (!name || !name.trim()) return;
  if (hasArabicLetters(name)) {
    const t = tokenizeName(normalizeArabicName(name, { stripPrefixes: true }));
    if (t.length) forms.ar.push(t);
    const s = arabicSkeletonTokens(normalizeArabicName(name, { stripPrefixes: true }));
    if (s.length) forms.skel.push(s);
  } else {
    const k = transliterationKeys(name);
    if (k.length) forms.key.push(k);
    const s = latinSkeletonTokens(name);
    if (s.length) forms.skel.push(s);
  }
}

const formsCache = new WeakMap<PatientRecord, { current: NameForms; previous: NameForms }>();

function formsOf(r: PatientRecord): { current: NameForms; previous: NameForms } {
  const hit = formsCache.get(r);
  if (hit) return hit;
  const current = emptyForms(), previous = emptyForms();
  if (r.nameAr) addName(current, r.nameAr);
  if (r.nameEn) addName(current, r.nameEn);
  for (const p of r.previousNames ?? []) addName(previous, p);
  const v = { current, previous };
  formsCache.set(r, v);
  return v;
}

const hasAnyName = (r: PatientRecord) => !!(r.nameAr?.trim() || r.nameEn?.trim());

interface NameCompare {
  score: number; first: number; minTokens: number; viaPrevious: boolean;
  /** True when no same-script form pair exists and the result rests on consonant skeletons only (0.1.1). */
  skeletonOnly: boolean;
}

function compareForms(a: NameForms, b: NameForms, policy: MatchPolicy, factor: number): NameCompare | null {
  let best: NameCompare | null = null;
  const kinds: Array<[keyof NameForms, number]> = [["ar", 1], ["key", 1], ["skel", policy.name.skeletonFactor]];
  for (const [kind, f] of kinds) {
    for (const x of a[kind]) for (const y of b[kind]) {
      const score = tokenSetJaroWinkler(x, y) * f * factor;
      const first = jaroWinkler(x[0]!, y[0]!) * f * factor;
      if (!best || score > best.score) best = { score, first, minTokens: Math.min(x.length, y.length), viaPrevious: false, skeletonOnly: kind === "skel" };
    }
  }
  return best;
}

function compareNames(q: PatientRecord, c: PatientRecord, policy: MatchPolicy): NameCompare | null {
  const qf = formsOf(q), cf = formsOf(c);
  let best = compareForms(qf.current, cf.current, policy, 1);
  // 0.1.1: skeletons are many-to-one (Omar/Amr -> "mr", Mohamed/Mahmoud -> "mhmd"). When both records have a same-script
  // form, the given-name verdict comes from that form, never from a skeleton likeness.
  if (best?.skeletonOnly) {
    const sameScript = compareForms({ ...qf.current, skel: [] }, { ...cf.current, skel: [] }, policy, 1);
    if (sameScript) best = { ...best, first: sameScript.first, skeletonOnly: false };
  }
  const alts = [
    compareForms(qf.current, cf.previous, policy, policy.name.previousNameFactor),
    compareForms(qf.previous, cf.current, policy, policy.name.previousNameFactor),
  ];
  for (const alt of alts) if (alt && (!best || alt.score > best.score)) best = { ...alt, viaPrevious: true };
  return best;
}

/** One letter missing, added, changed or two neighbours swapped. */
function oneSlipApart(a: string, b: string): boolean {
  const x = [...a], y = [...b];
  if (a === b || Math.min(x.length, y.length) < 3 || Math.abs(x.length - y.length) > 1) return false;
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  const rest = (m: number, n: number) => x.slice(m).join("") === y.slice(n).join("");
  if (x.length !== y.length) return x.length > y.length ? rest(i + 1, i) : rest(i, i + 1);
  return rest(i + 1, i + 1) || (x[i] === y[i + 1] && x[i + 1] === y[i] && rest(i + 2, i + 2));
}

/** The name as written, per script: normalized Arabic tokens, and lower-case Latin tokens (not the sound keys, which hide a keying slip). */
function spellings(r: PatientRecord): { ar: string[][]; latin: string[][] } {
  const out = { ar: [] as string[][], latin: [] as string[][] };
  for (const name of [r.nameAr, r.nameEn]) {
    if (!name?.trim()) continue;
    if (hasArabicLetters(name)) out.ar.push(tokenizeName(normalizeArabicName(name, { stripPrefixes: true })));
    else out.latin.push(name.normalize("NFKD").toLowerCase().replace(/[^a-z\s]/g, "").split(/\s+/).filter(Boolean));
  }
  return out;
}

/**
 * True when two same-script names are one keying mistake apart: the given name with the same family name, or the whole name
 * with spaces ignored (a missing or misplaced space, or a slip in the middle name).
 */
function nameSlip(q: PatientRecord, c: PatientRecord): boolean {
  const keys = { q: formsOf(q).current, c: formsOf(c).current }, a = spellings(q), b = spellings(c);
  const pairs: Array<[string[][], string[][]]> = [[a.ar, b.ar], [a.latin, b.latin], [keys.q.key, keys.c.key]];
  return pairs.some(([xs, ys]) => xs.some((x) => ys.some((y) => {
    if (x.length < 2 || y.length < 2) return false;
    if (x[x.length - 1] === y[y.length - 1] && oneSlipApart(x[0]!, y[0]!)) return true;
    const jx = x.join(""), jy = y.join("");
    return (x.length !== y.length && jx === jy) || oneSlipApart(jx, jy);
  })));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Attribute comparison
// ---------------------------------------------------------------------------------------------------------------------------

const upperAlnum = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "");

function compareDob(q?: string, c?: string): ReasonResult {
  const pq = parseDobParts(q), pc = parseDobParts(c);
  if (!pq || !pc) return "missing";
  const full = pq.length === 3 && pc.length === 3;
  const n = Math.min(pq.length, pc.length);
  let same = true;
  for (let i = 0; i < n; i++) if (pq[i] !== pc[i]) { same = false; break; }
  if (full) {
    if (same) return "agree";
    if (pq[0] === pc[0] && pq[1] === pc[2] && pq[2] === pc[1]) return "partial"; // day and month transposed: a typing slip, not proof
    return "disagree";
  }
  return same ? "partial" : "disagree";
}

function parseDobParts(s?: string): number[] | null {
  if (!s) return null;
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(s);
  if (!m) return null;
  const parts = [Number(m[1])];
  if (m[2]) parts.push(Number(m[2]));
  if (m[3]) parts.push(Number(m[3]));
  if (parts[1] !== undefined && (parts[1] < 1 || parts[1] > 12)) return null;
  if (parts[2] !== undefined && (parts[2] < 1 || parts[2] > 31)) return null;
  return parts;
}

const knownSex = (s?: SexValue): "male" | "female" | "other" | null => (s === "male" || s === "female" || s === "other" ? s : null);

function externalCompare(q: PatientRecord, c: PatientRecord): ReasonResult {
  const qs = q.externalIds ?? [], cs = c.externalIds ?? [];
  let disagree = false;
  for (const e of qs) {
    for (const f of cs) {
      if (e.system !== f.system) continue;
      if (e.value === f.value && e.value !== "") return "agree";
      disagree = true;
    }
  }
  return disagree ? "disagree" : "missing";
}

function nidCompare(q: PatientRecord, c: PatientRecord): ReasonResult {
  if (!q.nationalId || !c.nationalId || !q.nationalIdCountry || !c.nationalIdCountry) return "missing";
  if (q.nationalIdCountry.toUpperCase() !== c.nationalIdCountry.toUpperCase()) return "missing";
  const a = stripNonDigits(q.nationalId), b = stripNonDigits(c.nationalId);
  if (!a || !b) return "missing";
  return a === b ? "agree" : "disagree";
}

function passportCompare(q: PatientRecord, c: PatientRecord): ReasonResult {
  if (!q.passportNo || !c.passportNo || !q.passportCountry || !c.passportCountry) return "missing";
  if (q.passportCountry.toUpperCase() !== c.passportCountry.toUpperCase()) return "missing";
  const a = upperAlnum(q.passportNo), b = upperAlnum(c.passportNo);
  if (!a || !b) return "missing";
  return a === b ? "agree" : "disagree";
}

const rank: Record<MatchOutcome, number> = { VERIFIED_EXISTING: 0, CONFLICT: 1, POSSIBLE_MATCH: 2, NO_MATCH: 3, INSUFFICIENT_INFO: 4 };

/** Does the query carry enough to search? A strong identifier, an MRN, or at least `minInformativeAttributes` of name / dob / mobile. */
export function hasSufficientInfo(query: PatientRecord, policy: MatchPolicy = DEFAULT_MATCH_POLICY): boolean {
  const strong =
    (!!query.nationalId && !!query.nationalIdCountry && stripNonDigits(query.nationalId).length > 0) ||
    (!!query.passportNo && !!query.passportCountry) ||
    (query.externalIds ?? []).some((e) => e.system && e.value) ||
    !!query.mrn;
  if (strong) return true;
  const n = (hasAnyName(query) ? 1 : 0) + (parseDobParts(query.dob) ? 1 : 0) + (query.mobileE164 ? 1 : 0);
  return n >= policy.minInformativeAttributes;
}

/** Compares one query with one candidate. Pure function of its arguments. */
export function matchRecords(query: PatientRecord, candidate: PatientRecord, policy: MatchPolicy = DEFAULT_MATCH_POLICY, opts: MatchOptions = {}, candidateId?: string): MatchResult {
  const cid = candidateId ?? candidate.id ?? "";
  if (!hasSufficientInfo(query, policy)) return { candidateId: cid, outcome: "INSUFFICIENT_INFO", score: 0, reasons: [] };

  const w = policy.weights;
  const reasons: MatchReason[] = [];
  const strong: Partial<Record<StrongIdentifier, ReasonResult>> = {};

  // strong identifiers
  const nid = nidCompare(query, candidate);
  const pass = passportCompare(query, candidate);
  const ext = externalCompare(query, candidate);
  const mrnR: ReasonResult = query.mrn && candidate.mrn ? (query.mrn.trim() === candidate.mrn.trim() ? "agree" : "disagree") : "missing";
  strong.nationalId = nid; strong.passport = pass; strong.externalId = ext; strong.mrn = mrnR;
  reasons.push({ attribute: "nationalId", result: nid, weight: w.nationalId });
  reasons.push({ attribute: "passport", result: pass, weight: w.passport });
  reasons.push({ attribute: "externalId", result: ext, weight: w.externalId });
  reasons.push({ attribute: "mrn", result: mrnR, weight: w.mrn });

  const isStrong = (k: StrongIdentifier) => policy.strongIdentifiers.includes(k);
  const strongAgree = (Object.keys(strong) as StrongIdentifier[]).some((k) => isStrong(k) && strong[k] === "agree");
  const strongDisagree = policy.conflictOnDisagree.some((k) => strong[k] === "disagree");

  // supporting attributes
  let num = 0, den = 0;
  const add = (attribute: string, result: ReasonResult, weight: number, value: number, queryHas: boolean, similarity?: number) => {
    reasons.push(similarity === undefined ? { attribute, result, weight } : { attribute, result, weight, similarity: round(similarity) });
    if (queryHas) den += weight;
    num += weight * value;
  };

  // mrn as supporting evidence only when not strong
  if (!isStrong("mrn") && mrnR !== "missing") { num += w.mrn * (mrnR === "agree" ? 1 : 0); den += w.mrn; }

  // name
  const queryHasName = hasAnyName(query);
  let nameResult: ReasonResult = "missing";
  let nameScore = 0;
  let nameAgreeStrict = false;
  let givenNameMismatch = false;
  if (queryHasName) {
    const nc = hasAnyName(candidate) ? compareNames(query, candidate, policy) : null;
    if (!nc) add("name", "missing", w.name, 0, true);
    else {
      nameScore = nc.score;
      const n = policy.name;
      let v: number;
      if (nc.skeletonOnly && nc.score >= n.partialAtLeast) {
        // Cross-script only: the given name can be neither confirmed nor refuted, so it is "partial" (human review), never "agree".
        nameResult = "partial"; v = Math.min(nc.score, n.partialCap);
      } else if (nc.score >= n.agreeAtLeast && nc.first >= n.firstNameFloor && nc.minTokens >= n.minTokensToAgree) { nameResult = "agree"; v = 1; nameAgreeStrict = true; }
      else if (nc.score >= n.partialAtLeast) {
        nameResult = "partial";
        givenNameMismatch = nc.first < n.firstNameFloor;
        v = givenNameMismatch ? Math.min(nc.score, n.partialCap) : nc.score;
      } else { nameResult = "disagree"; v = nc.score < n.conflictBelow ? -policy.disagreePenalty.name : 0; }
      add("name", nameResult, w.name, v, true, nc.score);
    }
  }

  // dob
  const dobR = compareDob(query.dob, candidate.dob);
  const queryHasDob = !!parseDobParts(query.dob);
  if (queryHasDob) add("dob", dobR, w.dob, dobR === "agree" ? 1 : dobR === "partial" ? 0.5 : dobR === "disagree" ? -policy.disagreePenalty.dob : 0, true);
  else reasons.push({ attribute: "dob", result: "missing", weight: w.dob });

  // approximate age: separate attribute, never a date of birth
  if (!(queryHasDob && parseDobParts(candidate.dob))) {
    const qa = query.approxAgeYears;
    let ca: number | null = null;
    if (typeof candidate.approxAgeYears === "number") ca = candidate.approxAgeYears;
    else if (opts.now !== undefined && candidate.dob) ca = ageInYears(candidate.dob, opts.now);
    if (typeof qa === "number" && ca !== null) {
      const ok = Math.abs(qa - ca) <= policy.approxAgeToleranceYears;
      add("approxAge", ok ? "partial" : "disagree", w.approxAge, ok ? 0.5 : -policy.disagreePenalty.approxAge, true);
    } else if (typeof qa === "number") add("approxAge", "missing", w.approxAge, 0, true);
  }

  // sex
  const qs = knownSex(query.sex), cs = knownSex(candidate.sex);
  if (qs) add("sex", cs ? (qs === cs ? "agree" : "disagree") : "missing", w.sex, cs ? (qs === cs ? 1 : -policy.disagreePenalty.sex) : 0, true);
  else reasons.push({ attribute: "sex", result: "missing", weight: w.sex });

  // mobile: a shared phone is common (households). It adds a little, never decides, and a different phone costs nothing.
  if (query.mobileE164) {
    const r: ReasonResult = candidate.mobileE164 ? (candidate.mobileE164 === query.mobileE164 ? "agree" : "disagree") : "missing";
    const weight = w.mobile + (query.mobileVerified && candidate.mobileVerified ? w.mobileVerifiedBonus : 0);
    add("mobile", r, weight, r === "agree" ? 1 : 0, true);
  } else reasons.push({ attribute: "mobile", result: "missing", weight: w.mobile });

  const support = den > 0 ? clamp01(num / den) : 0;
  const dobAgree = dobR === "agree";
  const sexDisagree = !!qs && !!cs && qs !== cs;
  const dobDisagree = dobR === "disagree";
  const nameStronglyDifferent = nameResult === "disagree" && nameScore < policy.name.conflictBelow;

  if (strongAgree) {
    const conflicting = dobDisagree || sexDisagree || nameStronglyDifferent || strongDisagree;
    const score = round(clamp01(policy.strongBaseScore + (1 - policy.strongBaseScore) * support));
    if (conflicting) return { candidateId: cid, outcome: "CONFLICT", score, reasons };
    if (dobAgree || nameAgreeStrict) return { candidateId: cid, outcome: "VERIFIED_EXISTING", score, reasons };
    return { candidateId: cid, outcome: "POSSIBLE_MATCH", score, reasons };
  }

  if (strongDisagree) {
    // Different government/system identifiers. Same demographics anyway = a human must look; otherwise they are different people.
    if (support >= policy.thresholds.possible && nameAgreeStrict && dobAgree) return { candidateId: cid, outcome: "CONFLICT", score: round(Math.min(support, policy.maxScoreWithoutStrongIdentifier)), reasons };
    return { candidateId: cid, outcome: "NO_MATCH", score: 0, reasons };
  }

  let score = Math.min(support, policy.maxScoreWithoutStrongIdentifier);
  if (nameResult === "missing") score = Math.min(score, policy.maxScoreWithoutName);
  if (givenNameMismatch) score = Math.min(score, policy.maxScoreOnGivenNameMismatch);
  score = round(score);
  if (score >= policy.thresholds.possible) return { candidateId: cid, outcome: "POSSIBLE_MATCH", score, reasons };
  // A name one keying mistake apart with the same exact birth date and no sex conflict goes to a person to decide. It can never verify or link by itself.
  if (dobAgree && !sexDisagree && nameSlip(query, candidate)) return { candidateId: cid, outcome: "POSSIBLE_MATCH", score: policy.thresholds.possible, reasons };
  return { candidateId: cid, outcome: "NO_MATCH", score, reasons };
}

/** Matches a query against every candidate and returns ALL results sorted best first (outcome rank, score, then candidateId). */
export function rankCandidates(query: PatientRecord, candidates: PatientRecord[], policy: MatchPolicy = DEFAULT_MATCH_POLICY, opts: MatchOptions = {}): MatchResult[] {
  const results = candidates.map((c, i) => matchRecords(query, c, policy, opts, c.id ?? `#${i}`));
  results.sort((a, b) => rank[a.outcome] - rank[b.outcome] || b.score - a.score || (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0));
  return results;
}

// ---------------------------------------------------------------------------------------------------------------------------
// FHIR R4 mapping
// ---------------------------------------------------------------------------------------------------------------------------

export const FHIR_MATCH_GRADE_URL = "http://hl7.org/fhir/StructureDefinition/match-grade";
export const KIORLY_FHIR_BASE = "https://kiorly.com/fhir";
export const KIORLY_MATCH_OUTCOME_URL = `${KIORLY_FHIR_BASE}/StructureDefinition/match-outcome`;
export const KIORLY_APPROX_AGE_URL = `${KIORLY_FHIR_BASE}/StructureDefinition/approx-age-years`;
export const KIORLY_MOBILE_VERIFIED_URL = `${KIORLY_FHIR_BASE}/StructureDefinition/mobile-verified`;
/** Deprecated legacy URLs: still exported so readers can recognise old records; never emitted. */
export const KIOREX_FHIR_BASE = "https://kiorex.health/fhir";
export const KIOREX_MATCH_OUTCOME_URL = `${KIOREX_FHIR_BASE}/StructureDefinition/match-outcome`;
export const KIOREX_APPROX_AGE_URL = `${KIOREX_FHIR_BASE}/StructureDefinition/approx-age-years`;
export const KIOREX_MOBILE_VERIFIED_URL = `${KIOREX_FHIR_BASE}/StructureDefinition/mobile-verified`;

export type FhirMatchGrade = "certain" | "probable" | "possible" | "certainly-not";

export function matchGrade(r: MatchResult, policy: MatchPolicy = DEFAULT_MATCH_POLICY): FhirMatchGrade | null {
  switch (r.outcome) {
    case "VERIFIED_EXISTING": return "certain";
    case "POSSIBLE_MATCH": return r.score >= policy.thresholds.probable ? "probable" : "possible";
    case "CONFLICT": return "possible";
    case "NO_MATCH": return "certainly-not";
    default: return null;
  }
}

export interface FhirPatient {
  resourceType: "Patient";
  id?: string;
  identifier?: Array<{ system: string; value: string }>;
  name?: Array<{ use: string; text: string }>;
  telecom?: Array<{ system: "phone"; value: string; use: "mobile" }>;
  gender?: "male" | "female" | "other" | "unknown";
  birthDate?: string;
  extension?: Array<{ url: string; valueInteger?: number; valueBoolean?: boolean }>;
}

/** Maps a record to a FHIR R4 Patient. birthDate is set ONLY from a real dob; approxAgeYears goes to a separate extension. */
export function toFhirPatient(r: PatientRecord): FhirPatient {
  const p: FhirPatient = { resourceType: "Patient" };
  if (r.id) p.id = r.id;
  const identifier: Array<{ system: string; value: string }> = [];
  if (r.nationalId && r.nationalIdCountry) identifier.push({ system: `${KIORLY_FHIR_BASE}/identifier/national-id/${r.nationalIdCountry.toUpperCase()}`, value: stripNonDigits(r.nationalId) });
  if (r.passportNo && r.passportCountry) identifier.push({ system: `${KIORLY_FHIR_BASE}/identifier/passport/${r.passportCountry.toUpperCase()}`, value: upperAlnum(r.passportNo) });
  if (r.mrn) identifier.push({ system: `${KIORLY_FHIR_BASE}/identifier/mrn`, value: r.mrn });
  for (const e of r.externalIds ?? []) identifier.push({ system: e.system, value: e.value });
  if (identifier.length) p.identifier = identifier;
  const name: Array<{ use: string; text: string }> = [];
  if (r.nameAr) name.push({ use: "official", text: r.nameAr });
  if (r.nameEn) name.push({ use: name.length ? "usual" : "official", text: r.nameEn });
  for (const n of r.previousNames ?? []) name.push({ use: "old", text: n });
  if (name.length) p.name = name;
  if (r.mobileE164) p.telecom = [{ system: "phone", value: r.mobileE164, use: "mobile" }];
  if (r.sex) p.gender = r.sex;
  if (r.dob && /^\d{4}(-\d{2}(-\d{2})?)?$/.test(r.dob)) p.birthDate = r.dob;
  const ext: NonNullable<FhirPatient["extension"]> = [];
  if (typeof r.approxAgeYears === "number") ext.push({ url: KIORLY_APPROX_AGE_URL, valueInteger: r.approxAgeYears });
  if (typeof r.mobileVerified === "boolean") ext.push({ url: KIORLY_MOBILE_VERIFIED_URL, valueBoolean: r.mobileVerified });
  if (ext.length) p.extension = ext;
  return p;
}

export interface FhirMatchBundle {
  resourceType: "Bundle";
  type: "searchset";
  total: number;
  entry: Array<{
    resource: FhirPatient;
    search: { mode: "match"; score: number; extension: Array<{ url: string; valueCode: string }> };
  }>;
}

/**
 * Patient/$match style searchset. One entry per result that is a real candidate (INSUFFICIENT_INFO results are not entries).
 * `search.score` is the match score 0..1 and `search.extension` carries the `match-grade` code (certain / probable / possible /
 * certainly-not). A CONFLICT is graded `possible` and also carries the Kiorly `match-outcome` extension so callers can see it.
 * Results without a matching candidate record in `records` are skipped (never invented).
 */
export function matchToFhirBundle(results: MatchResult[], records: Map<string, PatientRecord> | Record<string, PatientRecord>, policy: MatchPolicy = DEFAULT_MATCH_POLICY): FhirMatchBundle {
  const get = (id: string) => (records instanceof Map ? records.get(id) : Object.prototype.hasOwnProperty.call(records, id) ? records[id] : undefined);
  const entry: FhirMatchBundle["entry"] = [];
  for (const r of results) {
    const grade = matchGrade(r, policy);
    const rec = get(r.candidateId);
    if (!grade || !rec) continue;
    const extension: Array<{ url: string; valueCode: string }> = [{ url: FHIR_MATCH_GRADE_URL, valueCode: grade }];
    if (r.outcome === "CONFLICT") extension.push({ url: KIORLY_MATCH_OUTCOME_URL, valueCode: "CONFLICT" });
    entry.push({ resource: toFhirPatient({ ...rec, id: rec.id ?? r.candidateId }), search: { mode: "match", score: r.score, extension } });
  }
  return { resourceType: "Bundle", type: "searchset", total: entry.length, entry };
}

/** The `$match` operation output: a Parameters resource with the searchset Bundle as the `return` parameter. */
export function matchToFhirParameters(results: MatchResult[], records: Map<string, PatientRecord> | Record<string, PatientRecord>, policy: MatchPolicy = DEFAULT_MATCH_POLICY) {
  return { resourceType: "Parameters" as const, parameter: [{ name: "return", resource: matchToFhirBundle(results, records, policy) }] };
}
