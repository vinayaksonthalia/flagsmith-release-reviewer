# Track 04 implementation notes

27 November 2026

## Decision and challengers

The report from 26 November selected runtime discrepancy diagnosis. This implementation narrows it to **which SDK input served the observed value**, with an actual SDK replay, current CLI and SDK evidence, and an explicit unresolved outcome. A controlled lab demonstrated an application instance holding an old value while Flagsmith served the new one. A second example reproduced configured startup defaults on a recorded HTTP failure. The completion artifact is a support-ready diagnosis or a precise request for missing evidence. It covers three related input sources inside one job and three entry points for capture, offline replay and current comparison.

| Position | Primary evidence and observed overlap | Decision |
| --- | --- | --- |
| SDK discrepancy replay, earlier judge and this prototype | Flagsmith #7206 samples 16 local/remote support tickets and describes engineering escalation. #7205 covers incorrect environment, fallback and wrong result. #7973 reports next-poll visibility for scheduled changes. `flagsmith-why` already traces environment documents. Flight Recorder replays a whole Python request offline, DoNotMix replays flag combinations against app tests, and Flagpact checks app-version contracts. | Build the acquisition question for the pinned SDK. Keep current targeting explanations and offline application failures outside the claim. Measure against `loadingState.source`, fresh CLI and existing support steps. |
| Selective segment promotion, G | #7072 reports manual recreation of five overrides and Terraform overhead. Native Release Pipelines cover environment/segment publish and can open change requests. Flagdeck and ToggleDock inspect or copy default state. FlagGuard ships staged boolean promotion. | Strong fallback for allowlisted override copy with destination order, weights and exceptions preserved. Treat rollout policy, exact preservation, readback and rollback as part of the job. |
| Percentage rollout, C | #8036 records several manual steps and the identity prerequisite. The sponsor announced a releaser skill. Flag Pilot, Safe Rollout and Flag Preflight already offer guarded rollout workflows. | A plausible job with clear disabled default, both app branches, synthetic cohorts, widening approval and reverse verification. Its differentiation and live identity safety need more proof than this implementation. |
| Track 02 rollout reviewer | The organizer explicitly proposes a PR reviewer in Track 02. Flag Pilot starts from a diff, and Release Preflight gives read-only verdicts for environment defaults. | A reviewer would need its own code-path and cohort evidence tied to a concrete review decision. Keep that workflow outside the replay skill and keep its CLI commands shareable if a single project later uses both. |

[Support review](https://github.com/Flagsmith/flagsmith/issues/7206) · [SDK troubleshooting](https://github.com/Flagsmith/flagsmith/issues/7205) · [Polling issue](https://github.com/Flagsmith/flagsmith/issues/7973) · [Flagsmith Why](https://github.com/ULLAS-7/flagsmith-why) · [Incident Triage](https://github.com/janitestkr-collab/flagsmith-incident-triage) · [Flight Recorder](https://github.com/raj9073/flag-flight-recorder) · [DoNotMix](https://github.com/dorakingx/donotmix) · [Flagpact](https://github.com/Nithinaug/flagpact)

[Single-flag request](https://github.com/Flagsmith/flagsmith/issues/7072) · [Release Pipelines](https://docs.flagsmith.com/managing-flags/release-pipeline) · [Flagdeck](https://github.com/iittjjee2024/flagdeck) · [ToggleDock](https://github.com/NottieCat/toggle-wars) · [FlagGuard](https://github.com/Seranov67/FlagGuard) · [Manual rollout issue](https://github.com/Flagsmith/flagsmith/issues/8036) · [Sponsor skill roadmap](https://www.flagsmith.com/blog/ai-cli-feature-flags) · [Flag Pilot](https://github.com/qinheyi/flag-pilot) · [Safe Rollout](https://github.com/Suryansh00769/flagsmith-safe-rollout-skill) · [Flag Preflight](https://github.com/aoyamari/flag-preflight) · [Release Preflight](https://github.com/robotxelliot/flagsmith-release-preflight)

### Write workflow checks

The v2.0.0 CLI's `flag list --feature` is useful for order and enabled/value, and `flag get --segment` can read individual variant allocations. The experimental single-feature GET can read typed defaults and segment state together. A single PATCH can upsert selected overrides while retaining unlisted overrides. Set explicit destinations, priorities and desired fields. `flag reorder` rewrites every override's priority into a dense sequence and cannot restore sparse priorities by itself. The server's single-update implementation has a transaction boundary. That says nothing about separate CLI update/reorder calls or preventing another client from writing between plan and apply. No verified compare-and-swap for the approved snapshot. Fresh CLI eval sees the applied state only. A hypothetical plan needs a disposable target with matched cohorts or an explicitly validated offline engine before applying. Change Requests and infrastructure ownership need external approval paths. Identity transient POST can dispatch integrations even when incoming identity and traits are transient. [CLI source](https://github.com/Flagsmith/flagsmith-cli/tree/v2.0.0/internal/cmd) · [Update API](https://docs.flagsmith.com/managing-flags/updating-flags) · [Server transaction](https://github.com/Flagsmith/flagsmith/blob/v2.295.2/api/features/future/services.py) · [Change Requests](https://docs.flagsmith.com/administration-and-security/governance-and-compliance/change-requests) · [Identity integration dispatch](https://github.com/Flagsmith/flagsmith/blob/910356deaa8102e065ef022a584d6b0c1dd8a7bf/api/environments/sdk/serializers.py#L151-L186)

## Submission surface inventory

| Form option | Status in this slice | Evidence |
| --- | --- | --- |
| Feature flags | Used | One standard feature, checked for typed value and enabled state. |
| Experimentation | Unrelated to this diagnostic | No exposures, metrics, warehouse, or experiment run. It becomes relevant only to experiment-specific incidents or broader project scope. |
| Segments | Natural later | Identity and targeting may explain a reported discrepancy. This anonymous adapter never evaluates a segment or a real identity. |
| Remote config | Used | Live SDK and CLI verify a typed string changing from `classic` to `express`. |
| CLI | Used | Pinned official v2.0.0 native binary for version verification and `evaluate`. |
| API | Used | Read path uses SDK `GET /api/v1/flags/`. The disposable fixture controller alone uses the experimental management PATCH. |
| MCP | Unrelated to the current execution | No MCP tool is invoked. The official MCP server is an adjacent interface and a separate official skills discussion exists. |
| Self-hosted | Used | Pinned Flagsmith 2.295.2 and Postgres through disposable local Compose. |
| Cloud | Natural later | Cloud is a potential deployment target. Offline replay accepts HTTPS source metadata, live comparison requires IPv4 loopback, and no Cloud account was used. |

[Flags and remote config](https://docs.flagsmith.com/managing-flags/core-management) · [Experimentation](https://docs.flagsmith.com/experimentation/self-hosting) · [Segments](https://docs.flagsmith.com/flagsmith-concepts/segments) · [API surfaces](https://docs.flagsmith.com/integrating-with-flagsmith/flagsmith-api-overview) · [MCP](https://docs.flagsmith.com/deployment-self-hosting/mcp-server) · [Self-hosting](https://docs.flagsmith.com/deployment-self-hosting/hosting-guides/docker)

## Packaging and event evidence

Public CLI release and the installed binary both report v2.0.0. Agent Skills requires a same-named folder and `SKILL.md` with name and description. This package adds a standalone npm lockfile, one executable and one reference. It passed the bundled validator. The public organization, CLI tree and candidate catalog names yielded no verified official skills repository. Flagsmith #6789 tracks separate official MCP skill guidance internally as ENG-895. The sponsor's announced experimentation, releaser and enterprise/RBAC skills are plans. The organizer's winner-merge promise provides no public PR target or pre-submission PR requirement. This package has no dependency on a particular upstream directory layout.

The organizer's signed-in form, as relayed from the user's screenshot, asks for the whole workflow, commands, production safety, agent/model, and required numeric token count from the exact recorded demo run. The public submission URL was verified. The live public Rule 05 now allows one project to enter multiple tracks and be judged in each. The kickoff email supplied by the user is the evidence for the one-prize limit. Current work is Track 04 first and local only. [CLI release](https://github.com/Flagsmith/flagsmith-cli/releases/tag/v2.0.0) · [Agent Skills spec](https://agentskills.io/specification) · [Public org](https://github.com/orgs/Flagsmith/repositories) · [Sponsor issue](https://github.com/Flagsmith/flagsmith/issues/6789) · [Scorecard](https://www.wemakedevs.org/hackathons/flagsmith#judging) · [Rules](https://www.wemakedevs.org/hackathons/flagsmith/rules) · [Submit](https://www.wemakedevs.org/hackathons/flagsmith/submit)

The user-facing operation invokes `flagsmith --version` and `flagsmith evaluate checkout_copy --api-url <fixture relay> --sdk-api-url <fixture relay> --config-path <isolated file> --no-input --jq '{enabled,value,reason,variant}'`. The relay passes only an anonymous GET to the explicit SDK target using its client environment key, bounds the response and does not follow redirects. The SDK independently samples the same target. The report drops optional reason/variant for this one-flag typed-result adapter. A historical response and a fresh response are different sample types. The fixture update is isolated from the read-only skill. [CLI command reference](https://flagsmith.github.io/flagsmith-cli/evaluate/) · [SDK source](https://github.com/Flagsmith/flagsmith-js-client)

## Repeat the evidence

```sh
npm test
fixture_dir="$(mktemp -d)"
TRACK04_BENCH_ARTIFACTS="$fixture_dir" node demo/live.mjs > evidence/live.json
node demo/benchmark.mjs "$fixture_dir" evidence/benchmark.json
TRACK04_AGENT_EVIDENCE="$PWD/evidence/demo-agent.json" node demo/live.mjs
```

The contract check can be rerun with `node demo/challenger.mjs`. The benchmark runner requires an authenticated Codex CLI and sends only the synthetic fixture evidence. Both arms receive the same task-specific prompt, SDK script, current CLI/SDK control, general support workflow and loading-state documentation. Only the treatment receives the skill instructions. Sessions are fresh and ephemeral. The harness captures native usage, task pass/fail and qualitative responses. The local agent-demo run is separate and verifies the exact live tool command. A submission should use the token count from the exact run it shows, computed as native input plus output, with cached input and reasoning reported as already-included subtotals.

## Executed results

- `npm ci` in an isolated copy of just the skill folder installed the official packaged CLI and pinned SDK. The stand-alone folder reported CLI v2.0.0 and replayed the captured `classic` result offline. `npm test` passed six tests, covering offline isolation, unsupported evidence, wrong binding, split live reads, rejected redirects, startup fallback and typed capture. Offline replay also passed with a synthetic HTTPS source and made zero network requests. The validator passed the submitted skill format.
- The real-backend run used Flagsmith 2.295.2 and SDK 12.6.0. The held app, offline replay and fresh SDK after refresh showed the expected sequence. Wrong-environment and inconsistent evidence took distinct paths. The local fixture supplied an HTTP 503 to the real SDK to test fallback, while current reads still went to the healthy Flagsmith backend. [Live evidence](evidence/live.json)
- **Matched benchmark, one repetition across four pairs.** Codex CLI 0.170.0 with GPT-6.2 Sol, low effort, scored 4/4 in each arm. Both arms reproduced captured retained and fallback results, and both correctly left the inconsistent and missing historical cases unresolved. Native input plus output is used throughout. [Raw benchmark](evidence/benchmark.json)

| Ticket | Baseline tokens | Skill tokens | Correct, baseline / skill |
| --- | ---: | ---: | --- |
| Held SDK response | 110,957 | 79,670 | Yes / Yes |
| Inconsistent support ticket | 111,817 | 113,877 | Yes / Yes |
| Startup HTTP failure | 111,837 | 112,852 | Yes / Yes |
| Missing historical input | 50,921 | 78,682 | Yes / Yes |
| Median within each arm | 111,387 | 96,261 | 4/4 / 4/4 |

The median of the paired percentage changes was about **+1.4%** for the skill, despite a lower median across the four treatment runs. Observed tool calls totaled 14 for baseline and 10 for treatment. This pilot does not establish token savings, and the earlier 20% median paired improvement target was missed. The skill's reproducible value today is its bounded, reusable workflow. A baseline with the same helper and strong support notes reproduced that behavior. A larger trial would need more authentic support captures, multiple repeats, and assessment of whether the workflow helps agents that have the consumer's normal SDK tools but no specialist capture adapter. The matched same-tool benchmark should remain as the instruction-only ablation.

**Verified live agent run.** Codex CLI 0.170.0, GPT-6.2 Sol, low effort. Run ID `01a21bcc-de47-77e3-a16a-298e00899765`. Native usage recorded **138,731 tokens**, comprising 138,236 input and 495 output, with 109,184 cached input included in input and zero reasoning output. This exact run executed the packaged CLI/SDK compare against the running disposable backend and explained the results. Use the number only if the demo shows this exact run. A filmed rerun requires its own captured count. [Sanitized run](evidence/demo-agent.json)

### Executed challenger check

The disposable contract check used the official CLI against Flagsmith 2.295.2 for both candidates. One selective promotion PATCH moved two segment states and their typed configuration and weights. It preserved both destination-only states, their priorities, and the protected outcome for an identity matching multiple segments. The source remained unchanged. An invalid combined PATCH attempting a priority collision and a default change was rejected and readback matched the pre-error state. A complete inverse PUT restored the saved fixture state, including removing an override added by promotion. The fixture detected a changed snapshot before apply and deliberately skipped it. That proves a precheck, without a server-side compare-and-swap guarantee. Real approval and concurrent writes during apply were outside the test.

A separate standard flag began disabled. A documented 20% identity rule created both enabled and disabled observations for synthetic identities while the anonymous default stayed disabled. Removing that override restored the saved state and all sampled identities became disabled. The sample tests both allocation outcomes. It does not estimate rollout accuracy, exercise both branches of a real application, or prove safe widening and approval. [Challenger evidence](evidence/challenger.json)

Replay remains the finished local Track 04 slice because it already closes the support diagnostic and has an exact live agent run. The evaluation supports a reproducible workflow and leaves token efficiency unproven. Selective promotion remains the preferred next candidate if upstream reviewers need a more differentiated operational workflow. Its observed contract leaves a real product problem to solve around approval, stale plans, and scope-safe rollback. Keep percentage rollout third given the sponsor and public overlap.

## Independent promotion review · November 27

A fresh-account Claude review favored selective single-flag promotion within one project. Its strongest point was specificity of demand. Flagsmith issue #7072 describes manually recreating five segment overrides and a cumbersome Terraform workaround. The ticket sample in #7206 is primarily about server-side local versus remote evaluation. It supports investigating SDK discrepancies, with indirect evidence for this exact anonymous JavaScript historical replay. The reviewer proposed an approved preimage, stale target refusal, exact clean apply, protected overlap and recovery as the promotion acceptance test. One source correction is that CLI PR #74 was merged as `52d67c3` and shipped in v2.0.0. [Promotion request](https://github.com/Flagsmith/flagsmith/issues/7072) · [Evaluation-mode ticket sample](https://github.com/Flagsmith/flagsmith/issues/7206) · [Merged CLI PR](https://github.com/Flagsmith/flagsmith-cli/pull/74) · [CLI release](https://github.com/Flagsmith/flagsmith-cli/releases/tag/v2.0.0)

### Promotion contract and approval

The tagged endpoint source applies a single experimental flag-state PATCH inside a database transaction. Direct `flagsmith flag reorder` densely renumbers the entire set of overrides. The selective fixture uses `flagsmith api api/__future__/environments/<key>/features/<id>/ --method PATCH --input <file>` with the two approved rows, followed by explicit readback and a synthetic protected overlap probe. Its scoped inverse PATCH restores the one pre-existing row at its saved priority. A separate `flagsmith api` DELETE to the dedicated segment-override route removes the row created by the promotion. Both request paths are checked against the expected postimage, and the saved priority must remain available. [Update API](https://docs.flagsmith.com/managing-flags/updating-flags) · [Tagged service implementation](https://github.com/Flagsmith/flagsmith/blob/v2.295.2/api/features/future/services.py) · [Reorder implementation](https://github.com/Flagsmith/flagsmith-cli/blob/v2.0.0/internal/cmd/flag_reorder.go)

The live fixture preserved an intervening destination default edit and an unrelated override edit, including a further unrelated edit between the two inverse operations. It left a selected-row owner edit in place and detected an occupied saved priority before rollback. After enabling Change Requests on the target, GET still worked and the direct PATCH, PUT and DELETE each returned the gated conflict. A production workflow must route approval through the native request or owning release process. Native approval and publish remain separate from this fixture. A reread is a stale-plan check with a remaining race before the write. The inverse spans two requests, so a partial inverse requires readback and a deliberate resume or escalation. [Tagged gate](https://github.com/Flagsmith/flagsmith/blob/v2.295.2/api/features/future/views.py) · [Change Requests](https://docs.flagsmith.com/administration-and-security/governance-and-compliance/change-requests) · [Feature Versioning](https://docs.flagsmith.com/managing-flags/feature-versioning)

The Gemini cross-review also conditionally favored promotion. It withdrew both the suggested pre-apply live-evaluation preview and the claimed atomicity of separate update and reorder commands. Its acceptance criteria align with the fixture: a compact proposed payload, an approval pause bound to the reviewed snapshot, rejection of a destructive or stale plan, and exact recovery that retains unrelated work. Reviewer agreement prioritizes the experiment. It does not measure demand or improvement.

Distinguish three evidence levels in a promotion report. The initial PATCH is a proposed configuration diff. Hypothetical behavior would require a separate preview mechanism or rehearsal environment and was outside this check. The protected identity's evaluation is observed live only after the applied change. Both agents operated on the same frozen endpoint outputs. The harness evaluated destructive scope by comparing the submitted PATCH and inverse to exact allowlisted rows and fields before applying. Its stale refusal is exercised against a real intervening fixture edit, while the review and approval are simulated.

### Matched promotion pilot and decision

One fresh GPT-6.2 Sol low-effort session per arm received the same actual fixture snapshots, release-support request and neutral CLI reference. The treatment added the short promotion instructions. Each returned a plan for clean apply, stale refusal, scoped inverse, same-row conflict and saved-priority conflict. An isolated controller accepted only matching PATCH fields, rows and deletion IDs, then ran each accepted plan through the real CLI against the disposable instance.

| Arm | Plan checks | Live clean apply, stale refusal and scoped rollback | Tool calls | Native input + output |
| --- | ---: | --- | ---: | ---: |
| Baseline | 5/5 | Pass | 1 | 52,636 |
| Minimal promotion skill | 5/5 | Pass | 1 | 53,073 |

The skill used 437 more tokens, about 0.8%, in this pair. The result establishes no accuracy, safety or efficiency gain over the neutral baseline. Both agents identified the race between reread and write. The promotion contract is credible and addresses the more specific customer request, but the present evidence does not justify replacing the runnable Replay entry. Revisit a full pivot if a promotion prototype demonstrates a concrete advantage on more difficult approval, drift or interrupted-rollback cases. [Executed contract](evidence/promotion-contract.json) · [Matched runs](evidence/promotion-pilot.json)

Repeat from the project root with `TRACK04_PROMOTION_PILOT="$PWD/evidence/promotion-pilot.json" node demo/challenger.mjs > evidence/promotion-contract.json`. The agent arm has no write tools for the server. The controller uses a temporary admin key confined to the fixture and removes the Compose project afterward.

## Product revision · release reviewer

The reviewer is the current Track 04 slice. It evaluates an explicitly scoped change before the publisher sees it. The original case shows why a syntactically valid patch needs a behavioral check: priority 0 outranks the holdback at priority 5. Moving the pilot to priority 8 preserves the overlapping holdback while releasing the pilot-only persona. The old fixture separately showed that the server accepts omitted priorities too. The reviewer requires a priority rather than simulating the server's default assignment.

The standalone skill accepts a contract for one existing flag, the exact project and environment, full selected override rows and expected results for fresh synthetic personas. It uses the official CLI for management reads and invokes the pinned Flagsmith evaluator in a Docker process with networking disabled. It supports ordinary trait equality rules on the selected flag, explicit scalar values and zero-variant-allocation writes. Existing unchanged allocations can still inform the model. Unsupported patches, stored personas and other rule shapes fail closed. Preview results are limited to the supplied personas and current snapshot. [Skill](skills/flagsmith-release-review/SKILL.md) · [Contract](skills/flagsmith-release-review/references/contract.md) · [CLI API command](https://flagsmith.github.io/flagsmith-cli/api/) · [Experimental update contract](https://docs.flagsmith.com/managing-flags/updating-flags)

The ready result hands the reviewed plan and a state-bound digest to a human. Lab apply is separate and only accepts an explicitly identified pinned Docker container with its disposable label and exact IPv4 loopback port. It repeats the review, checks freshness and Change Requests, then sends one small PATCH. The live checks verify exact override and default readback plus typed SDK outcomes for the approved personas. A fresh reread leaves a race. Failed or unconfirmed writes need operator readback. There is no automated rollback or production publication.

### Executed reviewer evidence

- On Flagsmith 2.295.2 and CLI 2.0.0, the packaged command held the priority-0 proposal, gave the corrected priority-8 proposal to a human, held the stale digest after an owner edit, and held both review and apply with Change Requests enabled. The separately approved lab action kept the owner's default, verified all three live personas and persisted no additional identities. The second standard flag verified integer `42` and boolean `false` in both preview and live checks. The real backend established that the standard-flag PATCH must omit `variants`, even when the contract uses an empty list to declare no allocations. [Reviewer outcomes](evidence/release-review.json)
- Fresh skill-loaded Codex CLI with GPT-6.2 Sol, low effort, ran both read-only commands and correctly reported the breach and corrected decision. Run `01a21cdb-34e6-77a3-adb1-bccaadf6b072` used **137,632 native input plus output tokens**. Cached input is already included. This is a verified execution count and no baseline comparison was attempted for this release reviewer. [Agent evidence](evidence/release-review-agent.json)
- The standalone skill passed validation and clean npm installation. The original independent regression passed 6/6, including sixteen enabled/value parity checks, and Replay passed 6/6. Both disposable tester projects were removed. The release reviewer uses Feature flags, Segments, Remote config, CLI, API and Self-hosted. Experimentation, MCP and Cloud were outside this run.

## Approval demo evidence · November 27

The interactive demo installs the standalone reviewer into an isolated working directory, provisions its own Flagsmith 2.295.2 lab, and runs the two fixed contracts through the actual packaged CLI-backed reviewer. A small local tool adapter offers the agent only the two read-only reviews and a read-only receipt. The agent has no lab admin key, apply tool or shell in that run. The controller independently checks the unchanged flag and identity count, displays the corrected contract and its full digest, and waits for an exact human response on a separate terminal. Only that response can initiate the controller's apply. On completion the same Codex session resumes and reads a verified receipt. A no-response run leaves apply empty. [Approval evidence](evidence/release-human-gate.json)

The alternate-port run installed from the skill folder's own lockfile and verified both the holdback case and the standard flag with typed integer and boolean values. It used a separate disposable Compose project, with the product lab and the independent reviewer fixture isolated from one another. [Isolated install and verification](evidence/release-review-standalone.json)

The optional controlled baseline receives the same read-only tools and task with the skill instructions omitted. It runs after the reviewer and covers only the pre-approval task. Compare its result and native timing to the matching review turn only. Keep the human pause, controller apply, follow-up turn and any separately recorded clips out of that comparison.

The approval demo reached the real operator pause in Codex session `01a21d08-b7ce-7b32-93ba-7f31a0648729`. The agent held priority 0, marked priority 8 ready, and made no shell calls. The controller verified that the flag and identity count stayed unchanged. It received no human response before timeout, recorded approval as pending with no apply receipt, and removed the lab. Same-session resume was smoke-tested separately. The human-approved combined run remains pending.

| Matched review-only arm | Correct decisions | Native input + output | Wall time |
| --- | --- | ---: | ---: |
| GPT-6.2 Sol with skill text | Hold and ready | 101,046 | 20.013 s |
| GPT-6.2 Sol with the same tools and task | Hold and ready | 74,531 | 16.876 s |

The baseline ran second in the same lab. This one pair supplies no evidence of accuracy, time or token savings from the skill text. The measured reviewer count includes 100,700 input and 346 output tokens. Cached input and reasoning are included in their corresponding totals. No post-approval turn was counted for this run. [Native usage and decisions](evidence/release-human-gate.json)
