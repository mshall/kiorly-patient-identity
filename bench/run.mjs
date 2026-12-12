// Synthetic benchmark for @kiorly/patient-identity. Runs against the BUILT package (npm run bench builds first).
// All data is generated here from small name lists with a deterministic PRNG: no real people, ids or numbers.
import { cpus, platform, arch, release, totalmem } from "node:os";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  DEFAULT_MATCH_POLICY, arabicToLatinKey, blindIndex, blockingKeys, latinSkeletonKey, rankCandidates, PATIENT_IDENTITY_VERSION,
} from "../dist/index.js";

const SEED = 20261130;
const STORE_SIZE = 50_000;
const QUERIES_RETURNING = 4_500;
const QUERIES_NEW = 1_500;
const TWIN_PAIRS = 1_500;
const BLOCK_KEY = "bench-only-blind-index-key-0123456789";
const MAX_CANDIDATES = 200;

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rnd = mulberry32(SEED);
const ri = (n) => Math.floor(rnd() * n);
const pick = (a) => a[ri(a.length)];
const chance = (p) => rnd() < p;

// [arabic, [latin spellings]]
const MALE = [["محمد", ["Mohamed", "Mohammed", "Muhammad"]], ["أحمد", ["Ahmed", "Ahmad"]], ["محمود", ["Mahmoud", "Mahmud"]], ["مصطفى", ["Mostafa", "Moustafa", "Mustafa"]], ["علي", ["Ali", "Aly"]], ["حسن", ["Hassan", "Hasan"]], ["حسين", ["Hussein", "Hussain", "Hosein"]], ["إبراهيم", ["Ibrahim", "Ebrahim"]], ["عمر", ["Omar", "Umar"]], ["خالد", ["Khaled", "Khalid"]], ["طارق", ["Tarek", "Tarik"]], ["ياسر", ["Yasser", "Yaser"]], ["كريم", ["Karim", "Kareem"]], ["سامي", ["Sami", "Samy"]], ["هاني", ["Hany", "Hani"]], ["عبد الرحمن", ["Abdelrahman", "Abdul Rahman", "Abd El Rahman"]], ["عبد الله", ["Abdullah", "Abdallah", "Abd Allah"]], ["وليد", ["Waleed", "Walid"]], ["ياسين", ["Yassin", "Yasin"]], ["آدم", ["Adam"]], ["زياد", ["Ziad", "Ziyad"]], ["يوسف", ["Youssef", "Yousef", "Yusuf"]], ["سعيد", ["Saeed", "Said"]], ["نبيل", ["Nabil", "Nabeel"]], ["رضا", ["Reda", "Rida"]]];
const FEMALE = [["فاطمة", ["Fatma", "Fatima"]], ["مريم", ["Mariam", "Maryam"]], ["سارة", ["Sara", "Sarah"]], ["نور", ["Nour", "Noor"]], ["هدى", ["Hoda", "Huda"]], ["منى", ["Mona"]], ["ياسمين", ["Yasmin", "Yasmine"]], ["سلمى", ["Salma"]], ["ريم", ["Reem", "Rim"]], ["دعاء", ["Doaa"]], ["شيماء", ["Shaimaa", "Shimaa"]], ["نهى", ["Noha"]], ["هالة", ["Hala"]], ["أميرة", ["Amira"]], ["رانيا", ["Rania"]]];
const FAMILY = [["السيد", ["El Sayed", "Elsayed"]], ["عبد العزيز", ["Abdelaziz", "Abd El Aziz"]], ["الشافعي", ["El Shafei", "Elshafey"]], ["النجار", ["El Naggar", "Elnaggar"]], ["المصري", ["El Masry", "Elmasry"]], ["عثمان", ["Osman"]], ["مرسي", ["Morsi", "Mursi"]], ["فهمي", ["Fahmy", "Fahmi"]], ["رضوان", ["Radwan", "Redwan"]], ["سليمان", ["Soliman", "Sulaiman"]], ["زكي", ["Zaki", "Zaky"]], ["بدر", ["Badr"]], ["منصور", ["Mansour", "Mansur"]], ["جابر", ["Gaber", "Gabir"]], ["شاهين", ["Shahin", "Shaheen"]], ["عيسى", ["Eissa", "Issa"]], ["حجازي", ["Hegazy", "Higazi"]], ["البنا", ["El Banna", "Elbanna"]], ["صلاح", ["Salah", "Salah"]], ["عامر", ["Amer", "Aamer"]]];

// Keep only entries whose Arabic skeleton equals every Latin spelling's skeleton (the matcher's cross-script contract).
const consistent = (list) => list.filter(([ar, lat]) => lat.every((l) => latinSkeletonKey(l) === arabicToLatinKey(ar)));
const M = consistent(MALE), F = consistent(FEMALE), FAM = consistent(FAMILY);

const GOVS = ["01", "02", "03", "04", "11", "12", "13", "14", "15", "16", "17", "18", "19", "21", "22", "23", "24", "25", "26", "27", "28", "29", "31", "32", "33", "34", "35"];
const pad = (n, w) => String(n).padStart(w, "0");
const usedNids = new Set();
let personSeq = 0;

function makeNid(year, month, day, sex) {
  for (;;) {
    const seq3 = pad(ri(1000), 3);
    const d13 = sex === "male" ? pick([1, 3, 5, 7, 9]) : pick([0, 2, 4, 6, 8]);
    const nid = `${year < 2000 ? 2 : 3}${pad(year % 100, 2)}${pad(month, 2)}${pad(day, 2)}${pick(GOVS)}${seq3}${d13}${ri(10)}`;
    if (!usedNids.has(nid)) { usedNids.add(nid); return nid; }
  }
}

function makePhone() { return `+20${pick(["10", "11", "12", "15"])}${pad(ri(100_000_000), 8)}`; }

function makePerson(opts = {}) {
  const sex = opts.sex ?? (chance(0.5) ? "male" : "female");
  const firstPool = sex === "male" ? M : F;
  const first = opts.first ?? pick(firstPool);
  const father = opts.father ?? pick(M), grand = opts.grand ?? pick(M), fam = opts.fam ?? pick(FAM);
  const year = opts.year ?? 1940 + ri(80), month = opts.month ?? 1 + ri(12), day = opts.day ?? 1 + ri(28);
  const parts = [first, father, grand, fam];
  const id = `P${++personSeq}`;
  return {
    id, personId: id, sex, parts, year, month, day, dob: `${year}-${pad(month, 2)}-${pad(day, 2)}`,
    phone: opts.phone ?? makePhone(), hasNid: opts.hasNid ?? chance(0.7), nid: null,
  };
}

const arabicName = (p) => p.parts.map((x) => x[0]).join(" ");
const latinName = (p, variantIdx) => p.parts.map((x) => (variantIdx === null ? x[1][0] : pick(x[1]))).join(" ");

function storedRecord(p) {
  const r = { id: p.id, nameAr: arabicName(p), nameEn: latinName(p, null), sex: p.sex };
  if (chance(0.92)) r.dob = p.dob; else r.approxAgeYears = 2026 - p.year;
  if (chance(0.9)) { r.mobileE164 = p.phone; r.mobileVerified = chance(0.4); }
  if (p.hasNid) { p.nid ??= makeNid(p.year, p.month, p.day, p.sex); r.nationalId = p.nid; r.nationalIdCountry = "EG"; }
  return r;
}

// ---- population: households sharing phones, twins, singles ----
const people = [];
while (people.length < STORE_SIZE - TWIN_PAIRS * 2) {
  const fam = pick(FAM), grand = pick(M);
  const phone = makePhone();
  const size = chance(0.5) ? 1 : 2 + ri(4);
  const father = pick(M);
  for (let i = 0; i < size && people.length < STORE_SIZE - TWIN_PAIRS * 2; i++) {
    const adult = i < 2;
    people.push(makePerson({ fam, grand: adult ? grand : father, father: adult ? pick(M) : father, phone: size > 1 ? phone : undefined, year: adult ? 1960 + ri(40) : 2005 + ri(20) }));
  }
}
const twinInfo = [];
for (let i = 0; i < TWIN_PAIRS; i++) {
  const sex = chance(0.5) ? "male" : "female";
  const fam = pick(FAM), father = pick(M), grand = pick(M), phone = makePhone();
  const year = 2000 + ri(26), month = 1 + ri(12), day = 1 + ri(28);
  let f1 = pick(sex === "male" ? M : F), f2 = pick(sex === "male" ? M : F);
  while (f2[0] === f1[0]) f2 = pick(sex === "male" ? M : F);
  const base = { sex, fam, father, grand, phone, year, month, day };
  const a = makePerson({ ...base, first: f1 }), b = makePerson({ ...base, first: f2 });
  people.push(a, b);
  twinInfo.push([a, b]);
}
const store = people.map(storedRecord);
const personOf = new Map(people.map((p) => [p.id, p]));

// ---- index (blind index blocking keys) ----
let t0 = performance.now();
const index = new Map();
store.forEach((r, i) => { for (const k of blockingKeys(r, BLOCK_KEY)) { const l = index.get(k); if (l) l.push(i); else index.set(k, [i]); } });
const indexBuildMs = performance.now() - t0;

// ---- queries ----
function typo(s) {
  const chars = [...s];
  const idxs = chars.map((c, i) => (/[a-z]/i.test(c) ? i : -1)).filter((i) => i >= 0);
  if (idxs.length < 4) return s;
  const i = pick(idxs.slice(1, -1));
  const kind = ri(3);
  if (kind === 0 && chars[i + 1] && /[a-z]/i.test(chars[i + 1])) { [chars[i], chars[i + 1]] = [chars[i + 1], chars[i]]; }
  else if (kind === 1) chars.splice(i, 1);
  else chars.splice(i, 0, chars[i]);
  return chars.join("");
}
const arVariant = (s) => (chance(0.3) ? s.replace(/أ|إ|آ/g, "ا") : s).replace(/ة/g, chance(0.3) ? "ه" : "ة").replace(/ى/g, chance(0.3) ? "ي" : "ى");

function queryFor(p, stored, kind) {
  const q = {};
  const script = rnd();
  if (script < 0.5) { q.nameEn = latinName(p, true); if (chance(0.2)) q.nameEn = typo(q.nameEn); }
  else if (script < 0.8) q.nameAr = arVariant(arabicName(p));
  else { q.nameEn = latinName(p, true); q.nameAr = arVariant(arabicName(p)); }
  if (chance(0.3) && stored.nationalId) { q.nationalId = stored.nationalId; q.nationalIdCountry = "EG"; }
  const m = rnd();
  if (kind === "returning") {
    if (m < 0.7 && stored.mobileE164) { q.mobileE164 = stored.mobileE164; q.mobileVerified = true; }
    else if (m < 0.9) q.mobileE164 = makePhone();
  } else if (stored.mobileE164 && m < 0.9) q.mobileE164 = stored.mobileE164;
  const d = rnd();
  if (d < 0.9) q.dob = p.dob;
  else if (d < 0.95) q.dob = `${p.year}-${pad(p.day, 2)}-${pad(p.month, 2)}`;
  else q.approxAgeYears = 2026 - p.year + ri(3) - 1;
  if (chance(0.8)) q.sex = p.sex;
  return q;
}

// a NEW person never carries someone else's national id
const withoutNid = (r) => { const { nationalId, nationalIdCountry, ...rest } = r; return rest; };
const queries = [];
for (let i = 0; i < QUERIES_RETURNING; i++) {
  const p = pick(people), stored = store[Number(p.id.slice(1)) - 1] ?? store.find((r) => r.id === p.id);
  queries.push({ kind: "returning", truth: p.id, query: queryFor(p, stored, "returning") });
}
// new people: share a household phone and surname with a stored person, or are a missing twin of a stored person
for (let i = 0; i < QUERIES_NEW; i++) {
  const sibling = pick(people);
  const stored = store.find((r) => r.id === sibling.id) ?? store[0];
  if (i % 3 === 0) {
    const [a] = pick(twinInfo);
    const other = pick(a.sex === "male" ? M : F);
    const twin = { ...a, id: `NEW${i}`, personId: `NEW${i}`, parts: [other, a.parts[1], a.parts[2], a.parts[3]] };
    if (other[0] === a.parts[0][0]) continue;
    queries.push({ kind: "new-twin", truth: null, query: queryFor(twin, withoutNid(storedRecord(a)), "new") });
  } else {
    const np = makePerson({ fam: sibling.parts[3], phone: sibling.phone, hasNid: false });
    queries.push({ kind: i % 3 === 1 ? "new-household" : "new-stranger", truth: null, query: queryFor(np, withoutNid({ ...stored, mobileE164: i % 3 === 1 ? sibling.phone : makePhone() }), "new") });
  }
}
// deterministic shuffle
for (let i = queries.length - 1; i > 0; i--) { const j = ri(i + 1); [queries[i], queries[j]] = [queries[j], queries[i]]; }

// ---- run ----
const lat = [];
let tp = 0, fp = 0, fn = 0, falseMerge = 0, verifiedTop = 0, possibleTop = 0, conflictTop = 0, noneTop = 0, truthBlocked = 0, returning = 0, candTotal = 0;
const fpByKind = { "new-twin": 0, "new-household": 0, "new-stranger": 0, returning: 0 };
const countByKind = { "new-twin": 0, "new-household": 0, "new-stranger": 0, returning: 0 };
let verifiedCorrect = 0;
for (const { kind, truth, query } of queries) {
  countByKind[kind]++;
  const s = performance.now();
  const hits = new Set();
  for (const k of blockingKeys(query, BLOCK_KEY)) { const l = index.get(k); if (l && l.length <= 50) for (const i of l) { hits.add(i); if (hits.size >= MAX_CANDIDATES) break; } }
  const cands = [...hits].map((i) => store[i]);
  const ranked = rankCandidates(query, cands, DEFAULT_MATCH_POLICY);
  lat.push(performance.now() - s);
  candTotal += cands.length;
  if (kind === "returning") { returning++; if (cands.some((c) => c.id === truth)) truthBlocked++; }
  // any VERIFIED_EXISTING pointing at a different person is a false merge
  if (ranked.some((r) => r.outcome === "VERIFIED_EXISTING" && r.candidateId !== truth)) falseMerge++;
  const top = ranked[0];
  const suggested = top && (top.outcome === "VERIFIED_EXISTING" || top.outcome === "POSSIBLE_MATCH");
  if (top?.outcome === "VERIFIED_EXISTING") { verifiedTop++; if (top.candidateId === truth) verifiedCorrect++; }
  else if (top?.outcome === "POSSIBLE_MATCH") possibleTop++;
  else if (top?.outcome === "CONFLICT") conflictTop++;
  else noneTop++;
  if (kind === "returning") { if (suggested && top.candidateId === truth) tp++; else if (suggested) { fp++; fpByKind.returning++; } else fn++; }
  else if (suggested) { fp++; fpByKind[kind]++; }
}
lat.sort((a, b) => a - b);
const q = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))];
const f = (n, d = 4) => n.toFixed(d);
const total = queries.length;

const here = dirname(fileURLToPath(import.meta.url));
const md = `# Benchmark results

Package: @kiorly/patient-identity ${PATIENT_IDENTITY_VERSION}. Synthetic data only (deterministic PRNG, seed ${SEED}). The default policy thresholds are UNCALIBRATED: these numbers describe this synthetic set, not production data.

## Machine

- CPU: ${cpus()[0]?.model ?? "unknown"} x ${cpus().length}
- OS: ${platform()} ${release()} (${arch()}), RAM ${(totalmem() / 2 ** 30).toFixed(0)} GiB
- Node: ${process.version}

## Data

- Store: ${store.length} synthetic patient records (${people.length} persons: households sharing a mobile number, ${TWIN_PAIRS} twin pairs sharing date of birth, mobile and surname, 70% with a national id, 8% without a date of birth, 10% without a mobile)
- Queries: ${total} (${countByKind.returning} returning patients with transliteration variants, alef/ta marbuta variants, typos, changed or missing phone, swapped day and month; ${countByKind["new-household"]} new people sharing a stored household phone and surname; ${countByKind["new-twin"]} new people who are the missing twin of a stored person; ${countByKind["new-stranger"]} unrelated new people)
- Blocking (blind index keys, HMAC-SHA256): national id, mobile, name skeleton (first | last) + birth year; max ${MAX_CANDIDATES} candidates per query; index build ${f(indexBuildMs, 0)} ms for ${store.length} records
- Average candidates ranked per query: ${f(candTotal / total, 1)}; blocking recall (true person among candidates, returning queries): ${f(truthBlocked / returning)}

## Quality (top-1 result per query; "suggested" = VERIFIED_EXISTING or POSSIBLE_MATCH)

| Metric | Value |
|---|---|
| Recall (returning patient suggested correctly) | ${f(tp / returning)} (${tp}/${returning}) |
| Precision (suggestions that point to the right person) | ${f(tp / Math.max(1, tp + fp))} (${tp}/${tp + fp}) |
| Missed returning patients (no suggestion) | ${fn} |
| Wrong person suggested for a returning patient | ${fpByKind.returning} |
| Suggested for a new household member | ${fpByKind["new-household"]} / ${countByKind["new-household"]} |
| Suggested for a new twin | ${fpByKind["new-twin"]} / ${countByKind["new-twin"]} |
| Suggested for an unrelated new person | ${fpByKind["new-stranger"]} / ${countByKind["new-stranger"]} |
| **False-merge rate (any VERIFIED_EXISTING on a different person)** | **${falseMerge} / ${total} = ${f(falseMerge / total, 6)}** |
| Top-1 VERIFIED_EXISTING (correct / total) | ${verifiedCorrect} / ${verifiedTop} |
| Top-1 POSSIBLE_MATCH | ${possibleTop} |
| Top-1 CONFLICT | ${conflictTop} |
| Top-1 NO_MATCH or insufficient | ${noneTop} |

## Latency per query (blocking lookup + rankCandidates)

| p50 | p95 | p99 | max |
|---|---|---|---|
| ${f(q(0.5), 3)} ms | ${f(q(0.95), 3)} ms | ${f(q(0.99), 3)} ms | ${f(lat[lat.length - 1], 3)} ms |

Notes: single thread, in memory, cold JIT included. The blocking keys do not find a returning patient who has no national id, a changed phone and a name whose consonants differ by a typo; that is the blocking-recall gap above and is why a real deployment should add a fuzzy name index.
`;
writeFileSync(join(here, "RESULTS.md"), md);
console.log(md);
if (falseMerge !== 0) { console.error("FALSE MERGES DETECTED"); process.exit(1); }
