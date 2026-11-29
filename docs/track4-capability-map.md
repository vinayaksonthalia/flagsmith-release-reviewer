# Track 4 · Flagsmith Capability Map

This document maps every Flagsmith capability used by `skills/flagsmith-release-review` (and adjacent Track 4 components) directly to the observed `flagsmith` v2.0.0 CLI surface and exact repository source lines. Capabilities outside the release-review scope are explicitly bounded.

## 1. Official Flagsmith CLI Surface (`@flagsmith/cli` v2.0.0)

`skills/flagsmith-release-review/package.json:7` pins `@flagsmith/cli` at `2.0.0`. At runtime, `nativeCli()` in [`runtime.mjs`](../skills/flagsmith-release-review/scripts/runtime.mjs#L54-L59) resolves the platform-native binary (`@flagsmith/cli_<platform>_<arch>/flagsmith`).

### Observed `flagsmith --version` and `flagsmith --help`

```text
$ flagsmith --version
flagsmith version v2.0.0
```

Relevant `flagsmith --help` output (abbreviated to global flags and `api` command):

```text
Usage:
  flagsmith [command] [flags]

Available Commands:
  api          Call the Flagsmith API with the CLI's credentials
...
Flags:
      --api-url string        Flagsmith API base URL (env: FLAGSMITH_API_URL) (default "https://api.flagsmith.com")
  -c, --config-path string    path to flagsmith.json (env: FLAGSMITH_CONFIG_PATH)
  -h, --help                  help for flagsmith
      --no-input              never prompt or open a browser; fail if required input is missing (env: FLAGSMITH_NO_INPUT)
      --sdk-api-url string    SDK API base URL for flag evaluation (env: FLAGSMITH_SDK_API_URL)
```

### Observed `flagsmith api --help`

```text
Usage:
  flagsmith api <path> [flags]

Examples:
  # GET any endpoint with the CLI's credentials applied
  flagsmith api api/v1/organisations/
  ...
  # call the SDK API with the environment key instead
  flagsmith api --sdk api/v1/flags/

Flags:
  -h, --help                    help for api
      --input string            request body from a file, or - for stdin
  -X, --method string           HTTP method (default "GET")
      --sdk                     call the SDK API with the environment key instead of the Admin API
```

### How the Skill Invokes `flagsmith`

1. **Binary & version check** ([`runtime.mjs:103-106`](../skills/flagsmith-release-review/scripts/runtime.mjs#L103-L106)): runs `flagsmith --version` in a minimal `{ PATH }` environment and requires exact output `flagsmith version v2.0.0` (`unsupported-cli-version`).
2. **Loopback relay & credential isolation** ([`runtime.mjs:108-159`](../skills/flagsmith-release-review/scripts/runtime.mjs#L108-L159)): creates an ephemeral single-request HTTP relay on `127.0.0.1:<port>` that forwards only the matching path/method to `FLAGSMITH_REVIEW_URL` (explicit `http://127.0.0.1:<port>`), disables redirects (`redirect: 'error'`), caps payloads at 4 MiB (`maxBytes` at [`runtime.mjs:21`](../skills/flagsmith-release-review/scripts/runtime.mjs#L21)), and passes `flagsmith api <path> --method <method> --api-url <base> --sdk-api-url <base> --no-input -c <scratchConfig>` (plus `--sdk` and `--input -` when needed). Credentials are supplied only through host-scoped env vars (`FLAGSMITH_API_KEY_127_0_0_1_<port>` or `FLAGSMITH_ENVIRONMENT_KEY_127_0_0_1_<port>`) and a temporary empty `flagsmith.json` deleted in `finally` ([`review.mjs:349-352,373-375`](../skills/flagsmith-release-review/scripts/review.mjs#L349-L375)).

---

## 2. Capability-to-Lifecycle Mapping

| Capability | Lifecycle Phase | Exact CLI / Endpoint | Source Citation | What It Enforces or Produces |
| --- | --- | --- | --- | --- |
| **CLI version pin** | Every run (`draft`, `review`, `apply`) | `flagsmith --version` | [`runtime.mjs:103-106`](../skills/flagsmith-release-review/scripts/runtime.mjs#L103-L106) | Fails closed (`unsupported-cli-version`) unless binary reports `flagsmith version v2.0.0`. |
| **Server version & self-hosted check** | `draft`, `review` | `flagsmith api version/` (`GET`) | [`review.mjs:81-82`](../skills/flagsmith-release-review/scripts/review.mjs#L81-L82), [`review.mjs:249-250`](../skills/flagsmith-release-review/scripts/review.mjs#L249-L250) | Requires self-hosted (`is_saas === false`) pinned `image_tag === "2.295.2"`. |
| **Environment metadata & settings** | `draft`, `review`, `apply` | `flagsmith api api/v1/environments/<key>/` (`GET`) | [`review.mjs:83-90`](../skills/flagsmith-release-review/scripts/review.mjs#L83-L90), [`review.mjs:251-255`](../skills/flagsmith-release-review/scripts/review.mjs#L251-L255) | Verifies project/env binding, `use_v2_feature_versioning === false`, `use_identity_composite_key_for_hashing === true`, `hide_sensitive_data === false`, and `allow_client_traits === true` when personas carry traits. |
| **Environment target resolution (`--env`)** | `draft` | `flagsmith api api/v1/environments/?project=<id>&page_size=100` (`GET`) | [`review.mjs:226-244`](../skills/flagsmith-release-review/scripts/review.mjs#L226-L244), [`review.mjs:256-262`](../skills/flagsmith-release-review/scripts/review.mjs#L256-L262) | Resolves optional `--env <name\|id>` unambiguously and confirms it matches the supplied environment key. |
| **Environment document & segment rules** | `draft`, `review` | `flagsmith api api/v1/environments/<key>/document/` (`GET`) | [`review.mjs:102-109`](../skills/flagsmith-release-review/scripts/review.mjs#L102-L109), [`review.mjs:263-282`](../skills/flagsmith-release-review/scripts/review.mjs#L263-L282) | Resolves flag & segment names/IDs (`draft`), checks visibility (`!hide_disabled_flags`, `!server_key_only_feature_ids`), checks feature type (`STANDARD` or `MULTIVARIATE`), and supplies the document to the offline evaluator. |
| **Same-project segment membership** | `review` | `flagsmith api api/v1/projects/<projectId>/segments/<segId>/` (`GET`) | [`review.mjs:91-94`](../skills/flagsmith-release-review/scripts/review.mjs#L91-L94) | Verifies every override segment belongs to `contract.projectId`. |
| **Synthetic persona absence check** | `review` | `flagsmith api api/v1/environments/<key>/identities/?q="<id>"` (`GET`) | [`review.mjs:95-99`](../skills/flagsmith-release-review/scripts/review.mjs#L95-L99) | Fails closed (`existing-persona-unsupported`) if any synthetic persona already exists as a persisted identity. |
| **Typed remote config & override state read** | `draft`, `review`, `apply` | `flagsmith api api/__future__/environments/<key>/features/<id>/` (`GET`) | [`review.mjs:80,100-101`](../skills/flagsmith-release-review/scripts/review.mjs#L80), [`review.mjs:284-314`](../skills/flagsmith-release-review/scripts/review.mjs#L284-L314) | Reads `environment_default` and `segment_overrides` with typed values (`string`, `boolean`, signed 32-bit `integer`, `null`) and zero-weight multivariate options. |
| **Offline pinned engine evaluation** | `review` | `docker run --rm --pull never --network none` (`evaluate.py`) | [`runtime.mjs:178-185`](../skills/flagsmith-release-review/scripts/runtime.mjs#L178-L185), [`evaluate.py:1-150`](../skills/flagsmith-release-review/scripts/evaluate.py#L1-L150) | Evaluates `before` vs `projected` states using `flag_engine.segments.evaluator` and `flagsmith.mappers` in the pinned `2.295.2` image with no network access. |
| **Change Request governance gate** | `review`, `apply` | `environment.minimum_change_request_approvals` | [`review.mjs:117,127-128,138`](../skills/flagsmith-release-review/scripts/review.mjs#L117), [`review.mjs:144,150-151`](../skills/flagsmith-release-review/scripts/review.mjs#L144) | When non-null, `review` returns `decision: "hold"`, `reason: "native-change-request-required"` without an `approval` digest; `apply` refuses writes (`exit 2`). |
| **Disposable-lab scoped write** | `apply` (separate controller only) | `flagsmith api api/__future__/environments/<key>/features/<id>/ --method PATCH --input -` | [`runtime.mjs:187-196`](../skills/flagsmith-release-review/scripts/runtime.mjs#L187-L196), [`review.mjs:143-165`](../skills/flagsmith-release-review/scripts/review.mjs#L143-L165) | Requires exact digest match, re-verified state, and `FLAGSMITH_REVIEW_DISPOSABLE_CONTAINER` matching a running labeled loopback container (`dev.flagsmith.release-review.disposable=true`). Omits `variants` when empty for standard flags ([`review.mjs:157-158`](../skills/flagsmith-release-review/scripts/review.mjs#L157-L158)). |
| **Post-apply readback & SDK transient verification** | `apply` (separate controller only) | `GET` feature state + `flagsmith api --sdk api/v1/identities/ --method POST --input -` (`transient: true`) | [`review.mjs:166-185`](../skills/flagsmith-release-review/scripts/review.mjs#L166-L185), [`runtime.mjs:141-143`](../skills/flagsmith-release-review/scripts/runtime.mjs#L141-L143) | Confirms persisted `segment_overrides` + `environment_default`, then evaluates every synthetic persona via the SDK API with `transient: true` (`applied-and-verified`, zero identities persisted). |

---

## 3. Typed Remote Config & Segment Rule Boundaries

* **Supported typed values**: [`review.mjs:19-26`](../skills/flagsmith-release-review/scripts/review.mjs#L19-L26) (`validTypedValue`) and [`evaluate.py:19-31`](../skills/flagsmith-release-review/scripts/evaluate.py#L19-L31) (`typed`) accept `null` or `{ "type": "string" | "boolean" | "integer", "value": "<string>" }` (signed 32-bit integers). Standard flags omit `variants` on `PATCH` ([`review.mjs:157-158`](../skills/flagsmith-release-review/scripts/review.mjs#L157-L158)); multivariate flags require every defined option ID with `weight: 0` ([`review.mjs:39`](../skills/flagsmith-release-review/scripts/review.mjs#L39), [`evaluate.py:104-105`](../skills/flagsmith-release-review/scripts/evaluate.py#L104-L105)).
* **Ordinary segment rules only**: [`evaluate.py:51-58`](../skills/flagsmith-release-review/scripts/evaluate.py#L51-L58) (`ordinary_rule`) restricts segments on the target flag to `ALL`, `ANY`, and `NONE` rules whose conditions use `operator == "EQUAL"` and safe property keys.
* **Priority & patch semantics**: [`review.mjs:132-136`](../skills/flagsmith-release-review/scripts/review.mjs#L132-L136) explicitly emits `priorityRule` (*"Among matching segment overrides, the lower priority number wins"*), `patchEffect` (*"The change updates only the listed overrides. All other overrides stay in place"*), `proposedOverrides`, and `preservedPriorities` so human reviewers and agents see retained overrides alongside the proposed change.
* **Fail-closed unsupported boundaries**: `use_v2_feature_versioning === true`, SaaS/non-`2.295.2` targets, `allow_client_traits === false` when personas pass traits, `weight > 0` variant mutations, duplicate effective priorities (`priority-collision` at [`evaluate.py:123`](../skills/flagsmith-release-review/scripts/evaluate.py#L123)), stored personas, and incomplete drafts (`unsupported-override-shape` at [`review.mjs:35-40`](../skills/flagsmith-release-review/scripts/review.mjs#L35-L40)) all fail closed before any write.

---

## 4. Where Flagsmith Experimentation Fits vs. Release Review

* **Not part of `review.mjs` mutations**: Release review does **not** create or modify percentage-split experiments; `review.mjs` enforces zero-weight variants on modified rows (`weight === 0` at [`review.mjs:39`](../skills/flagsmith-release-review/scripts/review.mjs#L39)) while preserving any untouched existing split overrides (such as `Split50` `50/50` at priority `10` in `prod_baseline_patch.json`) in `preservedPriorities` ([`review.mjs:136`](../skills/flagsmith-release-review/scripts/review.mjs#L136)).
* **Used at the meta-evaluation layer (Track 1)**: In [`demo/reviewer-study/study.mjs`](../demo/reviewer-study/study.mjs#L18-L22), Flagsmith Experimentation (`EXPERIMENTATION_ENABLED=true` with a connected Postgres warehouse at [`study.mjs:195-198`](../demo/reviewer-study/study.mjs#L195-L198)) runs a 50/50 multivariate experiment (`review_evidence_packet`: `diff_only` vs `persona_context`) using `@flagsmith/flagsmith` (`enableEvents: true` at [`study.mjs:64-67`](../demo/reviewer-study/study.mjs#L64-L67)) to evaluate whether surfacing projected persona outcomes improves reviewer decision accuracy. Thus, release review guards *segment override rollouts*, while Experimentation measures *reviewer packet effectiveness*.

---

## 5. MCP as an Optional Read-Only Transport

[`mcp/reviewer.mjs`](../mcp/reviewer.mjs#L1-L46) is an optional stdio MCP adapter over the exact same CLI-backed `review.mjs review` command:

* **Single read-only tool**: registers `review_contract` with `{ readOnlyHint: true, destructiveHint: false, openWorldHint: false }` ([`mcp/reviewer.mjs:21-24`](../mcp/reviewer.mjs#L21-L24)).
* **Operator-configured allowlist**: accepts 1–20 explicit contract JSON paths on startup and restricts `contract` arguments to their filename stems via `z.enum` ([`mcp/reviewer.mjs:9-16,23`](../mcp/reviewer.mjs#L9-L16)).
* **Digest stripping & no write tools**: executes `review.mjs review` and strips `approval` before returning (`const { approval, ...result } = JSON.parse(stdout)` at [`mcp/reviewer.mjs:38`](../mcp/reviewer.mjs#L38)). Neither `draft` nor `apply` is exposed over MCP, keeping MCP strictly a read-only preview transport while the direct CLI + separate controller handle drafting and disposable-lab verification.
