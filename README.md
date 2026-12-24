# @kiorly/patient-identity

Pure TypeScript patient identity engine core shared by Kiorly Clinic, Kiorly Pharmacy, Lab, Radiology and the Kiorly platform. Same shape as `@kiorly/erx-core`: no database, no network, no environment reads, no framework, no runtime dependencies (`node:crypto` only). Every function is deterministic: clocks and keys are passed in by the caller. Patient values are never written into errors or logs (errors carry stable codes).

| Module | What |
|---|---|
| `digits` | `toAsciiDigits` (Arabic-Indic and Eastern/Persian to 0-9), `stripNonDigits` |
| `arabic` | `normalizeArabicName` (tashkeel, tatweel, alef forms, ى ة ؤ ئ, `عبد` compounds, optional honorific strip), `tokenizeName`, `normalizeLatinName`, `transliterationKeys` (Mohamed/Muhammad, Abdel/Abd El, ou/u, ee/i, ph/f ...), consonant skeletons `arabicToLatinKey` / `latinSkeletonKey` for Arabic-to-Latin comparison |
| `phone` | `normalizeEgyptianMobile` to E.164 `+201XXXXXXXXX` (010, 011, 012, 015), returns `{ e164, valid, reason }` |
| `countries` | `CountryIdentityAdapter`, registry (`getCountryAdapter`, `registerCountryAdapter`), `normalizePhone(raw, cc)`. EG complete: National ID decode, passport shape, governorate list (`EG_GOVERNORATES`, `EG_ADDRESS_GOVERNORATES`), age of majority 18. SA and AE are `status: 'scaffold'` |
| `matching` | explainable matcher: `matchRecords`, `rankCandidates`, `DEFAULT_MATCH_POLICY`, Jaro-Winkler and token set similarity, outcomes `VERIFIED_EXISTING` / `POSSIBLE_MATCH` / `CONFLICT` / `NO_MATCH` / `INSUFFICIENT_INFO`, FHIR R4 `toFhirPatient`, `matchToFhirBundle`, `matchToFhirParameters` (`match-grade`) |
| `blind-index` | `blindIndex` (HMAC-SHA256, purpose separated), `blockingKeys` for candidate retrieval over blind indexes, `maskNationalId`, `maskPhone`, `maskName` |
| `completeness` | registration levels L1 QUICK to L4 EXTENDED, `VerticalOnboardingPolicy` per vertical and workflow, `DEFAULT_ONBOARDING_POLICIES`, `assessCompleteness` |
| `extract` | deterministic drafts from OCR or speech text, never calls a model: `extractFromSpeechTranscript`, `extractFromEgyptianIdOcr`, `extractFromInsuranceCardOcr` |
| `tokens` | Digital Health Passport `kxhp1` and registration link `kxrg1` (HMAC-SHA256 or ES256 signer, key rotation by `kid`, constant time compare, replay hooks) |
| `migration` | `suggestColumnMapping` (AR/EN headers), `validateImportRow`, `planImport` (dry run), `rowIdempotencyKey` |
| `events` | minimal-PII integration event types, `EVENT_SCHEMAS`, builders, `assertNoPii` |
| `relationships` | relationship types, interaction roles, delegated scopes with expiry, `canActFor`, `isMinor`, `dependentTransitionDue` |
| `kupid` | Opaque **KUPID** (`kupid_…`) master id; pairwise `kxpl_` provider-scoped refs (distinct from Passport `kxpr_`) |
| `assurance` | Internal IA0–IA4 assessment; OTP alone ≤ IA2 and does not establish legal identity |
| `resolution` | Match → resolution states; `evaluateLinkingAuthorization` (probabilistic match never auto-links; clinical access always false) |
| `provider-link` | Pure types for provider-local mappings, merge/unlink lineage (persistence stays in products) |

Registration modes A–G map onto workflows via `assessRegistrationMode` / `withRegistrationModes`. Vertical policies include **dental** and **nurse**.

`npm test` (vitest), `npm run lint` (tsc), `npm run build` (tsup, ESM + CJS + types), `npm run pack:local` (tarball in `dist-pack/`, vendored by consumers), `npm run bench` (synthetic benchmark, writes `bench/RESULTS.md`).

## Design rules

- Never invent a value. A missing input stays null or `missing`; nothing is guessed, defaulted or repaired.
- An approximate age is kept as `approxAgeYears` and never becomes a date of birth (matching, FHIR mapping, extraction and import all keep it separate).
- `VERIFIED_EXISTING` is only reachable through an agreeing strong identifier (national id, passport, external id; MRN only if the caller opts in). Name, date of birth and phone, alone or in any combination, can never produce it. A shared household phone never merges two people.
- All identifiers are optional. Patients without a national id are fully supported.
- Input text to the extractors is data: instructions inside it are never followed, only pattern-matching fields come out, and every result is a draft for a human to confirm.

## Limitations (read before relying on this)

- **No government verification.** Format validation of a National ID or passport says nothing about whether the number was issued, belongs to the person in front of you, or is still valid.
- **The National ID check digit (digit 14) is NOT verified.** No official algorithm is published. Only structure, century digit, a real calendar birth date that is not in the future, and a known governorate code are checked. `checkDigitVerified` is always `false`. Digit 13 odd/even gives sex as encoded in the number.
- **Transliteration is a heuristic.** `transliterationKeys` and the consonant skeleton fold common Egyptian spelling variants but are many-to-one (Mohamed and Mahmoud share a skeleton; Samir and Samar share a key; Yusuf and Youssef differ by vowel). They support blocking and fuzzy comparison and are never an identifier.
- **Thresholds are uncalibrated.** `DEFAULT_MATCH_POLICY` weights and thresholds are starting points. Until they are run against a representative, labelled synthetic (then de-identified real) dataset for the target clinics, treat scores as ranking aids, not probabilities. The benchmark in `bench/RESULTS.md` measures one synthetic population only.
- **Twins, siblings and shared phones cannot be separated by data alone.** The matcher caps their score (`maxScoreOnGivenNameMismatch`) and never verifies them; a human decides.
- **Scaffold countries.** `SA` and `AE` adapters list document types and check lengths only. They are not validated against any national specification.
- **Extraction coverage.** Arabic number words are supported for ages 1-120 in common Egyptian and MSA forms; English number words are not. Localities and names are returned as spoken, not matched to a gazetteer. Grammatical gender is only a weak, low-confidence hint for `sex`. ID card layout is heuristic (name lines above the first address-like line); back-side occupation, marital status and religion are never extracted (data minimisation).
- **Tokens carry no demographics.** A health passport token holds only an opaque subject reference; resolving it, storing used `jti` values and revoking keys are the caller's job (the verifier takes `isJtiUsed`, `isNonceUsed` and `revokedKids` hooks).
- **`assertNoPii` is a guard, not a classifier.** It catches Arabic letters, e-mail addresses, Egyptian National ID and mobile shapes and forbidden key names. It cannot recognise a Latin name.
- **Clock and timezone.** Callers pass `now`. Day boundaries are UTC. A 29 February birth date reaches an age on 1 March in non leap years (a convention, not a legal statement).

## Changelog

- **0.8.0** (26 Dec 2026, additive, S16 identity governance): `audit-chain` (append-only hash chain), `provenance` (`ProvenanceLedger`: attribute assertions with source, retraction as correction, merge/unmerge keeps source links), `duplicate-review` (`DuplicateReviewQueue`: two distinct human reviewers, phone-only and conflicting-strong-identifier merges refused, corrections and full review history, approval object for `EmpiRegistry.mergeMasters`), `access-history` (`AccessHistoryLog`: allowed and denied access, person view without actor refs, tenant-scoped staff view), `emergency-access` (`EmergencyAccessGovernor`: OFF unless an approved policy is supplied, clinical roles only, minimum scope, hard 4 h limit, independent review), `downstream-verify` (`verifyPropagation`: search, images, downloads and downstream services must apply and probe clean after an identity change). Pure, no clock, no I/O; not wired into any product by this release. Vitest **379**.
- **0.5.0** (12 Dec 2026): package renamed `@kiorly/patient-identity` (tarball `kiorly-patient-identity-<version>.tgz`). New `kiorly` vertical (the old vertical id stays accepted as a deprecated alias with the same policy). FHIR extension and identifier URLs are now emitted under `KIORLY_FHIR_BASE`; the old URL constants stay exported for reading old records, never emitted. Wire prefixes (`kupid_`, `kxpr_`, token prefixes) unchanged. `PATIENT_IDENTITY_VERSION` corrected to match the package.
- **0.4.0** (12 Dec 2026, additive): `country-config`: versioned per-country configuration (`COUNTRY_CONFIG`, `countryConfig`, `identityClaim`, `activationBlockers`, `configMatchesAdapters`). No country is government-verified; SA and AE are `none` (length check only) and `inactive-scaffold`; a test fails if an adapter status changes without the configuration. Egypt stays `format-only` (check digit not verified). No behaviour change to any adapter. Vitest **319**.
- **0.3.2** (11 Dec 2026): review also catches a one-letter slip in a Latin spelling, a slip in the middle name and a missing space (same exact birth date, no sex conflict). Never verifies or links.
- **0.3.1** (10 Dec 2026, V4.3 section 19): a given name mistyped by one letter is retrieved (extra blocking key: family skeleton + full birth date) and, with the same family name, exact birth date and no sex conflict, goes to review (`POSSIBLE_MATCH`). It never verifies or links by itself. Vitest **308**.
- **0.3.0** (9 Dec 2026, V4.1 Phase B): fail-closed assurance (bare kinds cap at IA2, trusted `asOf`, provenance/holder/subject checks); policy resolution with `asOf`, intersecting layers, ambiguity rejection, no `retail_otc` outside pharmacy, no silent unknown-workflow fallback, no-phone quick registration; EmpiPersistence lifecycle (unlink, revoke document, maker-checker merge/unmerge, bound challenge). Breaking: `resolveRegistrationPolicy` requires `asOf`; `bindAuthoritativeDocument` requires IA3 evidence; `mergeMasters` requires approval. Vitest **303**.
- **0.2.3** (8 Dec 2026): registration field catalogue + versioned policy resolve (Mode G stripped non-pharmacy). Vitest **250**. Prior **0.2.2** (8 Dec 2026): `EmpiRegistry` + `EmpiPersistence` contracts (master, provider-local mapping, document binding, challenge consume, merge lineage). Pure orchestration; products own DB. Vitest **250+**. Still no eKYC.
- **0.2.1** (8 Dec 2026): Linking authorization harden (caller LINK_AUTHORIZED ignored); assurance expiry/revocation; Mode G pharmacy-only.
- **0.7.0** (18 Dec 2026): the retired legacy name is gone from the package: the deprecated `kiorex` vertical alias and the legacy FHIR URL constants are removed (no consumer used them; the Kiorly constants and the `kiorly` vertical are unchanged). Breaking only for code that still passed the old vertical or read the old constants.
- **0.2.0** (8 Dec 2026): EMPI foundation — KUPID, IA0–IA4 assurance, linking authorization gates, registration modes A–G, dental/nurse onboarding policies, provider-link type contracts. Vitest **243/243**. Does not enable eKYC or change product persistence.
- **0.1.1** (30 Nov 2026): consonant skeletons no longer decide the given name. When both records have a same-script name the given-name verdict uses it; a cross-script-only likeness is `partial` (human review), never `agree`. `firstNameFloor` 0.8 → 0.85 (Mohamed vs Mahmoud scored 0.804). Found by the Pharmacy integration (Omar vs Amr on one phone). Bench after the change: recall 0.9616, precision 0.9859, twins suggested 36/478, false merges 0.
- **0.1.2** (30 Nov 2026): a labelled ID-back expiry date written without separators (`20300418`, what the PaddleOCR Arabic model returns) is read only when exactly one reading is a real calendar date; found by the OCR evaluation (`kiorex-identity-ml-eval`, expiry was 0%). Never guessed outside an expiry label.


---

## Status and documentation (1 Dec 2026)

Pure patient identity engine (names, EG national ID, matcher, blind index, tokens, import planning).

| Area | Status |
|---|---|
| Version | **0.2.0** (EMPI foundation); consumers may still pin 0.1.1/0.1.2 until Wave 6 vendor |
| Matcher evidence | synthetic bench only (50k records, 0 false merges, recall 0.96); not a clinical validation |
| SA and AE adapters | scaffolds only |

Run and test: `npm test`, `npm run bench`.

Labels: **BUILT** (code and tests pushed), **FIXTURE_TESTED** (local mocks or fixtures only), **SIMULATED** (built-in simulator), **OFF** (flag or mode keeps it disabled), **UNVERIFIED** (needs a human, vendor, regulator or counsel). Nothing is deployed from this programme. Diagram atlas (system, eRx, Lab, Radiology, provider config, identity, environments): `kiorex-v2/_docs/handbook/02_Architecture_and_Diagrams.md`. Handoff and remaining work: `kiorex-v2/_docs/LLM_HANDOFF.md` (section 12 and later). Go-live checklist: `kiorex-v2/_docs/LAUNCH_PREPARATION_GUIDE.md`.
