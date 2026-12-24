# Benchmark results

Package: @kiorly/patient-identity 0.5.0. Synthetic data only (deterministic PRNG, seed 20261130). The default policy thresholds are UNCALIBRATED: these numbers describe this synthetic set, not production data.

## Machine

- CPU: Apple M5 Pro x 18
- OS: darwin 27.0.0 (arm64), RAM 64 GiB
- Node: v24.15.0

## Data

- Store: 50000 synthetic patient records (50000 persons: households sharing a mobile number, 1500 twin pairs sharing date of birth, mobile and surname, 70% with a national id, 8% without a date of birth, 10% without a mobile)
- Queries: 5978 (4500 returning patients with transliteration variants, alef/ta marbuta variants, typos, changed or missing phone, swapped day and month; 500 new people sharing a stored household phone and surname; 478 new people who are the missing twin of a stored person; 500 unrelated new people)
- Blocking (blind index keys, HMAC-SHA256): national id, mobile, name skeleton (first | last) + birth year; max 200 candidates per query; index build 2053 ms for 50000 records
- Average candidates ranked per query: 3.2; blocking recall (true person among candidates, returning queries): 0.9653

## Quality (top-1 result per query; "suggested" = VERIFIED_EXISTING or POSSIBLE_MATCH)

| Metric | Value |
|---|---|
| Recall (returning patient suggested correctly) | 0.9629 (4333/4500) |
| Precision (suggestions that point to the right person) | 0.9843 (4333/4402) |
| Missed returning patients (no suggestion) | 163 |
| Wrong person suggested for a returning patient | 4 |
| Suggested for a new household member | 16 / 500 |
| Suggested for a new twin | 41 / 478 |
| Suggested for an unrelated new person | 8 / 500 |
| **False-merge rate (any VERIFIED_EXISTING on a different person)** | **0 / 5978 = 0.000000** |
| Top-1 VERIFIED_EXISTING (correct / total) | 948 / 948 |
| Top-1 POSSIBLE_MATCH | 3454 |
| Top-1 CONFLICT | 0 |
| Top-1 NO_MATCH or insufficient | 1576 |

## Latency per query (blocking lookup + rankCandidates)

| p50 | p95 | p99 | max |
|---|---|---|---|
| 0.128 ms | 0.302 ms | 5.876 ms | 144.311 ms |

Notes: single thread, in memory, cold JIT included. The blocking keys do not find a returning patient who has no national id, a changed phone and a name whose consonants differ by a typo; that is the blocking-recall gap above and is why a real deployment should add a fuzzy name index.
