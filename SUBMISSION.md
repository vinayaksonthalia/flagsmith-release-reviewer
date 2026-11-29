# Flagsmith Release Reviewer

**One-line description.** Preview who receives a Flagsmith rollout, catch targeting mistakes before approval, and verify an approved change against a disposable Flagsmith lab.

**Verified product capabilities.** Feature flags, Experimentation, segments, remote config, Flagsmith CLI, Flagsmith API, and self-hosted Flagsmith. The demo's local read-only adapter is separate from the Flagsmith MCP server.

## Project description

A release ticket says the new checkout should go to a pilot group and stay off for a protected holdback. A higher-priority segment can accidentally enable checkout for an identity in both groups, even when the configuration update succeeds. The reviewer turns those expectations into an explicit contract and shows the before and projected results for each approved synthetic identity. It refuses a plan that breaks the contract and gives the operator a digest for the corrected plan.

The reviewer uses the official Flagsmith CLI to read the target, current flag and environment document. It evaluates the proposal with the pinned Flagsmith engine in an isolated process. In the disposable lab, a separate operator-controlled apply repeats the review, refuses stale plans and environments with Change Requests enabled, and checks the result with API readback and live SDK evaluations. A freshness check can detect intervening edits before apply. Concurrent writes between the check and the PATCH remain outside the guarantee.

## Track 04 · Flagsmith Agent Skills

Install `skills/flagsmith-release-review` in a compatible agent. The skill guides the agent through a scoped review, reports unsafe or unsupported outcomes, and hands the reviewed plan to a human. The lab-only apply repeats the review and verifies the exact scoped flag update. The demo uses Codex CLI with GPT-6.2 Sol at low effort. The skill wraps the official Flagsmith CLI 2.0.0, including `flagsmith api` for management reads, environment document retrieval, the approved PATCH and live SDK verification.

**Token field for the included demo.** Enter **178617**. The video shows evidence from both turns of Codex run `01a2264f-b40a-7430-9b0c-86f6e12a47f5`. Its native usage was 178,178 input and 439 output tokens. The resumed turn reports cumulative usage, so the two increments are 101,147 and 77,470 tokens. Cached input is already included. [Demo run evidence](evidence/release-submission-run.json)

## Track 03 · Build on Open Source Flagsmith

The reusable integration is the standalone reviewer package. Run `npm run demo:reviewer` to seed and exercise a disposable Flagsmith 2.295.2 instance with Docker Compose and PostgreSQL. A developer can install the skill folder from its own lockfile and supply a new flag, segment priority and expected outcomes in a JSON contract. The demo checks the checkout holdback, shows the outcome for every persona, and verifies typed integer and boolean results for a second flag. It also checks that the proposed flag stays unchanged when client traits are disabled. See [installation and demo](README.md) and [the contract](skills/flagsmith-release-review/references/contract.md).

## Track 02 · AI Agents and Feature Flags

The agent reviews the proposed and corrected checkout contracts and explains the affected identities. The reusable local MCP server offers the same CLI-backed review for operator-configured contracts. In the recorded approval demo a separate adapter also lets the agent inspect the receipt. A separate controller owns the lab write and takes approval from the operator before it can apply the reviewed change. The operator authorized the lab action in chat. The controller recorded the relayed approval through its separate terminal prompt. The same agent session read the verified receipt and reported three passing checks. The previous matched review-only check did not show a time saving. The single skill run took 20.013 seconds and the same-tool baseline took 16.876 seconds. These figures cover the review step, with the baseline run second. See [agent setup](README.md#use-it-from-a-coding-agent), [matched evidence](evidence/release-human-gate.json) and [approved demo](evidence/release-submission-run.json).

## Track 01 · Test Something Real

We tested whether including the release reviewer's projected outcomes for each persona helps reviewers identify which checkout rollout to hold and which to send for approval. Both arms saw the same flag diff, current rules and persona policy. Treatment also saw the projected outcomes. A native Flagsmith multivariate experiment allocated eligible sessions 50/50, with independent candidate order per session. The SDK recorded a flag exposure at assignment and sent `review_first_decisions_correct` only when both first decisions matched ground truth obtained by applying each candidate in the disposable lab and independently checking live SDK outcomes.

In the dashboard run `3f88a4d89a`, four of four control sessions and three of four treatment sessions made both decisions correctly. The remaining treatment session was exposed and did not submit a valid response, so it stayed in the denominator. Eight exposures and seven conversions reconciled with refreshed Flagsmith results. The native dashboard remained at **Collecting data**, with no winning variation or estimated lift. An earlier independent run scored 3/3 in control and 5/5 in treatment. Both runs used synthetic sessions from one coding agent. We would keep the existing review format pending a larger study with harder cases. [Study protocol](demo/reviewer-study/README.md) · [Dashboard run evidence](demo/reviewer-study/native-dashboard-evidence.json) · [Native Flagsmith screenshot](demo/reviewer-study/native-results.png)

## Submission assets

- Recorded workflow. [Demo video](media/demo.mp4)
- Main project and setup instructions. [README](README.md)
- Independently reproduced holdback fixture. [Regression suite](demo/release-review/README.md)
- Local reviewer outcomes. [Backend evidence](evidence/release-review.json)
