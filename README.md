# Flagsmith Release Reviewer

Review a proposed segment override against explicit pilot and holdback expectations before release. The command reads the selected Flagsmith environment through the official CLI and uses a pinned offline evaluator to show what each approved synthetic persona would receive.

## Try the reviewer

From this directory, use Node.js 22+ and Docker with the pinned Flagsmith 2.295.2 image available locally.

```sh
npm ci
npm run demo:reviewer
```

The demo provisions its own disposable backend on loopback port 18317. It shows a priority-0 holdback breach, the corrected review, rejection of stale approval and Change Requests, and separately approved lab apply with verified readback. It runs a second standard flag with typed integer and boolean results. The older 16-identity fixture is independently runnable with `npm run test:release-review`.

Install the [release review skill](skills/flagsmith-release-review/SKILL.md) by copying its folder to an agent skill location and running `npm ci` there. See [contract and setup](skills/flagsmith-release-review/references/contract.md) for the supported patch shape and how to bind a review to the explicit local destination. The apply action is restricted to the labeled disposable lab. [Track 04 notes](NOTES.md)

## Record the approval flow

Run `npm run demo:reviewer:approval` from a terminal with an authenticated Codex CLI. It installs a fresh copy of the standalone skill and opens a disposable Flagsmith lab. The agent can only request the two fixed reviews or read a receipt. A separate controller owns apply.

1. Show the priority-0 holdback breach and the priority-8 result marked ready for human review.
2. Show the corrected contract and its digest. The human reviews them and enters the exact challenge in the controller terminal. A decline or missing answer leaves the flag unchanged.
3. Show the controller's post-apply checks, then the same Codex session interpreting the verified receipt.

The controller writes native usage to [approval evidence](evidence/release-human-gate.json). Set `TRACK04_APPROVAL_EVIDENCE` to save a different run. For a recording that shows both agent turns, use the final cumulative native input and output. Cached input is included in input. Show the review-only count if the recording ends at the approval pause. Human wait time, controller apply and the optional control run are separate from agent token usage. Set `TRACK04_APPROVAL_BASELINE=1` to time a review-only run with the same tools and task but without the skill instructions. See [submission details](SUBMISSION.md) for the completed demo run.

## Fallback · SDK Replay

Reproduce a flag observation using the pinned JavaScript SDK, then check current Flagsmith state with the official CLI and an independent SDK sample. The output tells support whether the captured input reproduces the app's result and what evidence to collect when it does not.

## Try it

Use Node.js 22 or later. The live fixture also requires Docker Compose and a free loopback port 18104.

```sh
npm ci
npm test
npm run demo
```

The demo starts a disposable Flagsmith 2.295.2 instance with two environments. An SDK reads `classic`, the fixture controller changes that environment to `express`, and the same application SDK still returns `classic` until refresh. The demo also checks a mismatched environment, an inconsistent observation and a configured startup default during a simulated HTTP 503. It removes its containers and data when finished.

## Use the skill

The copyable package lives in [skills/flagsmith-replay](skills/flagsmith-replay). Run `npm ci` inside it when installing the skill folder on its own. Share [the capture format](skills/flagsmith-replay/references/capture.md) with whoever owns the application observation.

From the project root:

```sh
node skills/flagsmith-replay/scripts/replay.mjs replay capture.json
node skills/flagsmith-replay/scripts/replay.mjs compare capture.json
```

Offline replay has no network dependency after install. Live compare requires `FLAGSMITH_SDK_API_URL` with the explicit loopback API base and `TRACK04_SDK_KEY` with the corresponding client environment key, supplied through the caller's environment. The live action only issues anonymous reads. An operator can use `capture FLAG` to create a fresh control.

The adapter supports one flag in the anonymous remote JavaScript SDK 12.6.0. A supported capture describes a sourced response, retained response or configured default after a recorded HTTP failure. Identity-specific behavior, browser storage, custom hydration and other SDK versions need separate adapters. The tool distinguishes a change in the replayed input from proof of the application's historical failure mechanism.

See [implementation notes and product scope](NOTES.md) and [executed evidence](evidence).
