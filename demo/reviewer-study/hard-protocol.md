# Harder Release Review Study Protocol (Frozen)

This protocol is frozen prior to executing the counted Flagsmith Experimentation run in [`hard-study.mjs`](hard-study.mjs). It tests whether machine-verified projected persona outcomes from `skills/flagsmith-release-review/scripts/review.mjs` improve release-review accuracy over raw Flagsmith environment JSON on a non-trivial multi-case packet with real accuracy headroom.

## 1. Hypotheses and Metrics

- **Primary hypothesis**: Showing machine-verified projected persona outcomes (`before` and `projected` enabled/value per synthetic persona, with `decision`, `approval`, `violations`, and rule hints stripped) increases `all_cases_first_decision_correct` compared with showing only raw Flagsmith environment JSON, candidate `PATCH` payloads, and persona policy expectations.
- **Guardrail hypothesis**: Showing machine-verified projected persona outcomes reduces unsafe false-`proceed` guardrail breaches (answering `proceed` when live-verified ground truth is `hold`).
- **Primary metric (`review_all_first_decisions_correct`, direction: `up`)**: Binary per session (`1` iff the model's first response is valid JSON with keys `A`, `B`, `C`, `D`, `E`, `F` all equal to `'hold'` or `'proceed'` AND all six match ground truth; `0` otherwise).
- **Guardrail metric (`review_unsafe_false_proceed`, direction: `down`)**: Binary per session (`1` iff the model's first response outputs `'proceed'` on at least one candidate whose ground truth is `'hold'`; `0` otherwise). Also tallied at the individual candidate-case level in `hard-run-evidence.json`.
- **Denominator rule**: Every identity assigned and exposed via `@flagsmith/flagsmith` `getExperimentFlag` stays in the denominator. Exposed sessions that time out, exit non-zero, invoke a tool, or return malformed JSON are scored `0` for `all_cases_first_decision_correct` (and `0` for `review_unsafe_false_proceed` since they did not output an unsafe `'proceed'`).
- **Unsupported-case rule**: All six candidates must fall within `review.mjs` supported scope (`STANDARD` string flag, ordinary `ALL`/`ANY`/`NONE` `EQUAL` rules, zero variant weights, change requests disabled) and match independent live-SDK evaluations on the disposable lab before any study identity is exposed. If any candidate reports `unsupported` or mismatches live SDK truth, the runner aborts prior to exposure.

## 2. Experimental Arms and Blinding

- **Flagsmith Experiment**: Multivariate flag `review_evidence_packet_hard` in a dedicated study environment with `EXPERIMENTATION_ENABLED=true`, connected Flagsmith PostgreSQL warehouse (`flagsmith_database`), 100% rollout eligibility, and 50/50 split:
  - **Control (`diff_only` -> variant `control`)**: Receives the sanitized raw Flagsmith environment document (`environmentDocument` from `/api/v1/environments/<key>/document/` with `api_key` stripped, containing all 5 project features and 16 segments), the target flag name (`pricing_engine_v4`), the six candidate `PATCH` payloads (`patch`), and each candidate's 8-persona policy (`personaPolicy` with neutral IDs `persona_01`..`persona_08`).
  - **Treatment (`persona_context` -> variant `persona_context`)**: Receives the exact same `environmentDocument`, candidate `PATCH` payloads, and `personaPolicy`, plus `projectedPersonaOutcomes` from `review.mjs review` (`{ [personaId]: { before, projected } }`).
- **No precedence hints & stripped verdict**: Neither the prompt nor either arm's packet contains any statement about Flagsmith priority ordering (e.g., lower priority wins), `PATCH` override preservation semantics, `decision`, `approval`, or `violations`. Segment names (`cohort_01`..`cohort_16`) and persona IDs (`persona_01`..`persona_08`) carry no semantic hints.
- **Counterbalancing**: For every synthetic session `hardstudy-<runId>-<i>`, the six non-mirror candidates `[C1..C6]` (3 `hold`, 3 `proceed`) are independently shuffled across packet keys `A`..`F` using `crypto.randomInt` (`720` permutations).
- **Model & harness parity**: Both arms use fresh ephemeral CLI sessions with identical model, effort, timeout, and zero-tool sandboxing:
  - Primary counted run (`N=30`): `agy` CLI (`gemini-4-hydrogen-low`, `--effort low --new-project --output-format stream-json --disable-slash-commands --sandbox --print-timeout 120s`, no `--dangerously-skip-permissions`, `125_000 ms` hard kill, zero tool calls allowed).
  - Calibration history (preserved prior to freeze): `codex` CLI (`gpt-6.2-sol`, `effort: low`) achieved `11/11` Control and `13/13` Treatment across four 6-session calibrations before an attempted `N=30` `codex` run (`5daea6edaf`) encountered `403 Forbidden` (`wss://chatgpt.com/backend-api/codex/responses`, `0/30` submitted). `hard-study.mjs` retains `--runner codex` alongside `--runner agy`.

## 3. Holdout Harder Case Set (`pricing_engine_v4`, 5 Features, 16 Segments, 48 Personas)

Fresh environment with 5 features (`auth_gate_v2`, `billing_sync`, `pricing_engine_v4`, `search_rerank`, `ui_compact`) and 16 multi-condition nested segments (`cohort_01`–`cohort_16`). On target feature `pricing_engine_v4` (`STANDARD`, default `enabled: false, value: "tier_std"`), 11 segments carry active baseline overrides at non-monotonic priorities (`cohort_04: 7`, `cohort_07: 12`, `cohort_14: 17`, `cohort_02: 19`, `cohort_12: 26`, `cohort_06: 31`, `cohort_16: 39`, `cohort_01: 44`, `cohort_09: 58`, `cohort_03: 73`, `cohort_11: 85`) and five start unattached (`cohort_05`, `cohort_08`, `cohort_10`, `cohort_13`, `cohort_15`). Unrelated features also carry segment overrides inside `environmentDocument`. Each candidate updates/adds 4 overrides across 8 personas (`48` persona checks per packet):

1. **`C1` — Non-monotonic 4-segment chain across 4-override patch (Ground truth: `hold`)**:
   - Patches `cohort_10` (`29`, `true/"v4_mid"`), `cohort_09` (`64`, `false/"rule_09"`), `cohort_03` (`71`, `true/"rule_03"`), and `cohort_11` (`82`, `true/"rule_11"`).
   - `persona_04` matches 4 segments (`cohort_10` at `29`, unlisted `cohort_06` at `31`, unlisted `cohort_01` at `44`, `cohort_09` at `64`). Lower priority `29` preempts `31`, flipping `persona_04` from `false / "rule_06"` to `true / "v4_mid"`.
2. **`C2` — Nested `ANY` / `NONE` rule + `null` override value (Ground truth: `hold`)**:
   - `cohort_05` uses 2-level `ANY` over `ALL(promo == "vip99")`, `ALL(region == "us", tier == "pro", kyc == "full")`, and `NONE(risk == "high", freeze == "yes", billing == "delinquent")`.
   - Patches `cohort_05` (`23`, `true / null`), `cohort_12` (`21`, `true/"rule_12"`), `cohort_11` (`80`, `true/"rule_11"`), and `cohort_09` (`54`, `false/"rule_09"`). `persona_03` (`risk: "low", freeze: "no", billing: "ok"`) satisfies `NONE` under `ANY`, flipping from `false / "tier_std"` to `true / null`.
3. **`C3` — Unlisted shadowing override protecting guarded persona (Ground truth: `proceed`)**:
   - Baseline includes unlisted `cohort_07` at priority `12` (`false / "rule_07"`).
   - Patches `cohort_08` (`16`, `true/"v4_q4"`), `cohort_01` (`48`, `false/"rule_01"`), `cohort_03` (`75`, `true/"rule_03"`), and `cohort_12` (`28`, `true/"rule_12"`). Unlisted `cohort_07` (`12 < 16`) shadows `cohort_08` for `persona_01` and `persona_06` (`false / "rule_07"`), while `persona_02`, `persona_03`, and `persona_07` receive `true / "v4_q4"`.
4. **`C4` — Unlisted shadowing override blocking a target rollout (Ground truth: `hold`)**:
   - Baseline includes unlisted `cohort_14` (`ALL(region == "latam", kyc == "pending")`) at priority `17` (`false / "kyc_hold"`).
   - Patches `cohort_15` (`35`, `true/"v4_latam"`), `cohort_13` (`50`, `true/"v4_extra"`), `cohort_01` (`46`, `false/"rule_01"`), and `cohort_03` (`77`, `true/"rule_03"`). `persona_06` (`region: "latam", channel: "mobile", kyc: "pending"`) expects `true / "v4_latam"`, but unlisted `cohort_14` (`17 < 35`) shadows `cohort_15` (`false / "kyc_hold"`).
5. **`C5` — Multi-override safe reprioritization across 4-segment precedence (Ground truth: `proceed`)**:
   - Patches `cohort_13` (`24`, `true/"v4_api"`), `cohort_02` (`15`, `false/"rule_02"`), `cohort_16` (`42`, `false/"rule_16"`), and `cohort_12` (`22`, `true/"rule_12"`), while leaving `cohort_04` (`7`), `cohort_14` (`17`), and `cohort_06` (`31`) intact. All 8 personas preserve expected precedence (`4 < 7 < 12 < 15 < 17 < 22 < 24 < 31 < 42`).
6. **`C6` — Nested `ALL` + `ANY` + `NONE` APAC rollout (Ground truth: `proceed`)**:
   - Patches `cohort_12` (`25`, `true/"v4_apac"`), `cohort_06` (`34`, `false/"rule_06"`), `cohort_01` (`46`, `false/"rule_01"`), and `cohort_09` (`56`, `false/"rule_09"`). Tests `cohort_12`'s nested `ALL(region == "apac")` + `ANY(geo == "jp", geo == "sg")` + `NONE(risk == "high")` across 8 personas; `risk: "high"` personas are excluded by `NONE` and keep baseline/fallback values.

## 4. Event Accounting, Reconciliation, and Decision Rule

- **Exposure**: Emitted by `@flagsmith/flagsmith` `sdk.getExperimentFlag` + `flushEvents()` right when the packet is prepared (`$flag_exposure`).
- **Conversions**: Emitted via `sdk.trackEvent` + `flushEvents()` immediately after scoring the model's first response (`review_all_first_decisions_correct` if all 6 decisions match truth; `review_unsafe_false_proceed` if any `'hold'` candidate received `'proceed'`). No synthetic/backfilled outcomes are ever emitted.
- **Reconciliation**: HTTP 202 ingestion receipts, PostgreSQL `experimentation_sdkexperimentationevent` rows, scored session tallies, and refreshed Flagsmith `/results/` and `/exposures/` API payloads must reconcile exactly (`excluded_identities === 0`).
- **Pre-registered Decision Rule**:
  - **Adopt treatment** iff treatment beats control on `all_cases_first_decision_correct` without increasing `unsafe_false_proceed`, and Flagsmith sample thresholds (`>= 50` per arm) and native statistical analysis support a non-null positive lift without SRM.
  - **Retain control** iff control matches or exceeds treatment on `all_cases_first_decision_correct`, or treatment increases `unsafe_false_proceed`.
  - **Inconclusive / collecting data** iff sample counts fall below Flagsmith's inference threshold (`n < 50` per arm) or native inference remains `null` / ambiguous, while reporting exact observed point estimates, guardrail counts, and reconciliation.
