# Release review evidence study

This study tests whether showing the release reviewer's projected persona outcomes changes decisions on the same checkout holdback task. It runs an actual Flagsmith Experimentation split on the release reviewer project. The workload is synthetic and uses fresh GPT-6.2 Sol sessions as reviewers.

From the project directory containing `package.json`, install the workspace dependencies with `npm ci`. Use Docker Compose, Node.js 22+ and an authenticated Codex CLI that supports `gpt-6.2-sol`. Then run:

```sh
node demo/reviewer-study/study.mjs
```

The script requires a free loopback port 18329 and an unused `track04-reviewer-study` Compose project. It owns that project's lifecycle and removes it after the run. Pass an output path after `study.mjs` to choose the evidence file. The default is `run-evidence.json` alongside the script. A successful file contains no environment key or management credential.

## Study protocol

- Target one existing checkout flag in the disposable release reviewer project. Compare two candidate overrides. Priority 0 should expose the overlap to the pilot. Priority 8 should preserve the holdback. The same release-reviewer command generates offline predictions. Fresh transient SDK evaluations following an actual local apply establish fixture truth separately. Restore the destination and compare the entire scoped state after each oracle run. The release decision exercise itself has no write authority.
- Use a separate environment in that same project with a connected native Flagsmith PostgreSQL warehouse. Start a multivariate experiment with 100% eligibility and 50/50 allocation. The first-party SDK assigns eight fresh synthetic session identities without filtering by arm. Shuffle the two candidate labels per identity. Both arms receive the original environment state, the exact candidate changes, the policy and the same decision prompt. Treatment also receives the reviewer's predicted enabled/value outcomes with its decision label removed. No agent is told its arm or given the scored answers. The extra evidence is intentionally visible in the treatment packet.
- Score each agent's first response against the two decisions derived from live fixture truth. Record success only when both are correct. An exposed session with no valid submission remains in the denominator. The official JavaScript SDK emits the exposure when it selects the packet and emits one conversion for a successful first response. Reconcile ingestion receipts, persisted PostgreSQL event rows, model submissions and the native refreshed metrics. No fake outcome events are generated to balance the arms.
- Treat this as a task-specific pipeline and model-behavior check. Repeated fresh sessions of one model on the same fixture are not independent human observations. The contrast can show what happened in these sessions. It does not establish a general accuracy lift, release safety, or statistical significance.

The provisioning and refresh sequence follows the existing local Experimentation fixture. This study uses the first-party SDK to send both kinds of events. [Experiment setup](https://docs.flagsmith.com/experimentation/set-up-with-a-coding-agent) · [Self-hosted experimentation](https://docs.flagsmith.com/experimentation/self-hosting) · [Reading results](https://docs.flagsmith.com/experimentation/analyse-an-experiment)

## Verified run

Run `fbf6f76cfe` completed on 29 November 2026. Native Flagsmith refreshed results and exposures at about 13:36:24 IST.

| Packet | Native exposures | Valid first submissions | Correct first submissions |
| --- | ---: | ---: | ---: |
| Diff only | 3 | 3 | 3 |
| Diff plus projected persona outcomes | 5 | 5 | 5 |

Flagsmith SDK ingestion accepted eight exposures and eight success events. The PostgreSQL ledger and refreshed Flagsmith counts matched the scorecard exactly. The native treatment inference was null, and both arms had 100% observed task accuracy in this small run. The run shows working assignment and measurement on the release review workflow and supplies no evidence of an accuracy lift. [Native API evidence](run-evidence.json) · [Supplemental evidence summary](results-summary.png)

The dashboard repeat, `3f88a4d89a`, used the same protocol and reconciled eight exposures and seven conversions. Control was 4/4 and treatment was 3/4. One treatment identity was exposed without a valid first submission. The dashboard still showed **Collecting data**. [Native dashboard repeat evidence](native-dashboard-evidence.json) · [Flagsmith dashboard screenshot](native-results.png)

To capture a new native dashboard image, install `playwright-core@1.58.2` and make Chromium available to it. Set `STUDY_PLAYWRIGHT_MODULE` to the absolute path to that installation's `index.mjs` if it is installed outside the project. Set `STUDY_CHROME` to an existing Chromium or Chrome executable if using a system browser. Then run `node demo/reviewer-study/study.mjs /tmp/reviewer-evidence.json /tmp/reviewer-results.png`.
