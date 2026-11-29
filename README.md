# Flagsmith Release Reviewer

Review a proposed segment override before release. When a customer belongs to both a pilot group and a holdback group, segment priority can accidentally turn on the feature for that customer. Compare what each synthetic persona receives now, what the proposed change would give them, and what the release policy requires.

[Watch or download the recorded demo](media/demo.mp4) · [Track evidence](SUBMISSION.md)

## Try the reviewer

From this directory, use Node.js 22+ and Docker with Compose and a local Unix socket. The demo uses Flagsmith 2.295.2 and PostgreSQL 16. It seeds disposable credentials and test data itself.

```sh
npm ci
docker pull docker.flagsmith.com/flagsmith/flagsmith:2.295.2
npm run demo:reviewer
```

The demo starts a disposable Flagsmith instance on loopback port 18317 and removes its containers and database on exit.

| Check | Expected result |
| --- | --- |
| Checkout override at priority 0 | Hold. A persona in both groups would move from the protected holdback to the pilot. |
| Checkout override at priority 8 | Ready for human review. The output shows current, projected, and expected values for all three personas. The demo then applies the corrected change in its lab and checks the live SDK result. |
| Stale plan, required Change Requests, disabled client traits, v2 feature versioning, or nonlocal Docker | Held or refused (`unsupported`) before the proposed flag changes. |
| Second and third flags | `banner_mode` verifies integer and boolean values; `invoice_export_v2` verifies 3-segment priority ordering (`compliance_freeze` p3, `enterprise_pilot` p6, `beta_tenants` p9) against live SDK truth. |

Current verification commands (all clean up their disposable Compose labs and leave zero stored identities):

```sh
npm test                       # 6 offline/local SDK replay tests
npm run test:release-review    # 16-identity checkout_v2 fixture (port 18316)
npm run test:release-review:draft  # draft helper + multivariate pricing_tier_v2 (port 18355-18449)
npm run test:release-review:third  # 3-segment invoice_export_v2 + unsupported guards (port 18361)
TRACK04_REVIEW_PORT=18318 npm run demo:reviewer  # override default demo port 18317 if busy
```

Install the [release review skill](skills/flagsmith-release-review/SKILL.md) by copying its folder to an agent skill location and running `npm ci` there. See [contract and setup](skills/flagsmith-release-review/references/contract.md) for the supported patch shape and how to bind a review to the explicit local destination. The apply action is restricted to the labeled disposable lab. [Track 04 notes](NOTES.md)

## Use it from a coding agent

The skill teaches the workflow. The optional local MCP server lets an agent call the same CLI-backed reviewer directly. Both use Node and the same supported local Flagsmith backend.

| Agent | Copy the skill folder into | Invoke |
| --- | --- | --- |
| Codex | `.agents/skills/` | `$flagsmith-release-review` |
| Claude Code | `.claude/skills/` | `/flagsmith-release-review` |
| Antigravity | `.agents/skills/` | `/flagsmith-release-review` |

Copy the whole `skills/flagsmith-release-review` folder and run `npm ci` inside the copy. Set `FLAGSMITH_REVIEW_URL` (explicit IPv4 loopback `http://127.0.0.1:<port>`), `FLAGSMITH_REVIEW_ENV_KEY`, and `FLAGSMITH_REVIEW_API_KEY`, then use the CLI path directly:

```sh
# 1. Read-only draft lookup for IDs, current override priorities, and zero-weight variants
node skills/flagsmith-release-review/scripts/review.mjs draft --flag <name|id> --segment <name|id> [--segment <name|id> ...] [--env <name|id>]

# 2. Fill explicit overrides (priority, enabled, value) and personas (id, role, traits, expected) in contract.json, then review read-only
node skills/flagsmith-release-review/scripts/review.mjs review <contract.json>

# 3. Disposable-lab apply only (requires FLAGSMITH_REVIEW_DISPOSABLE_CONTAINER with label dev.flagsmith.release-review.disposable=true)
node skills/flagsmith-release-review/scripts/review.mjs apply <contract.json> --approve <digest>
```

`draft` emits `decision: "draft-incomplete"` with current priorities and a skeleton `contract` that `review` strictly refuses until the operator supplies explicit patch values and persona expectations. `review` outputs `decision` (`hold` or `ready-for-human-review`), `proposedOverrides` (with named `segment: { id, name }`), `preservedPriorities` (unlisted overrides that stay in place, also named), `patchEffect`, `priorityRule` ("Among matching segment overrides, the lower priority number wins."), `personaResults` (`before`, `projected`, `expected`), `violations`, and a 64-hex `approval` digest when ready.

**CLI vs MCP and fail-closed boundaries:**
- **CLI (`review.mjs`)** supports `draft`, `review` (with `approval` digest), and disposable-lab `apply --approve <digest>`.
- **MCP (`mcp/reviewer.mjs`)** exposes only the read-only `review_contract` tool for operator-configured contracts, returns the same review JSON **without** the `approval` digest, and cannot run `draft` or `apply`.
- **Unsupported / fail-closed cases** (no Flagsmith Cloud, no remote writes): requires pinned self-hosted Flagsmith `2.295.2` (`is_saas: false`), legacy feature versioning (`use_v2_feature_versioning: false`), `allow_client_traits: true` when personas include traits, Change Requests disabled for apply (enabled Change Requests return `decision: "hold"`, `reason: "native-change-request-required"` on review and refuse apply), ordinary `EQUAL` segment rules, zero-weight variants only (`weight: 0`), and synthetic personas with `0` stored identities.

For MCP, run `npm ci` at the repository root and give your client the absolute paths to Node.js, `mcp/reviewer.mjs` and one or more trusted [contract files](skills/flagsmith-release-review/references/contract.md). Each filename stem becomes an available name, so `checkout.json` appears as `checkout`. Keep those files under operator control.

**Codex.** Add the following to your Codex configuration and set the named environment variables in the local execution environment.

```toml
[mcp_servers.release_reviewer]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/repo/mcp/reviewer.mjs", "/absolute/path/to/checkout.json"]
env_vars = ["FLAGSMITH_REVIEW_URL", "FLAGSMITH_REVIEW_ENV_KEY", "FLAGSMITH_REVIEW_API_KEY"]
tool_timeout_sec = 120
```

**Claude Code and Antigravity.** Add this local server to Claude Code's `.mcp.json` or Antigravity's global `~/.gemini/config/mcp_config.json`, supplying the same three variables in `env` or via a local wrapper script that reads them from your secret store (keep keys out of shared client settings).

```json
{
  "mcpServers": {
    "release_reviewer": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/repo/mcp/reviewer.mjs", "/absolute/path/to/checkout.json"],
      "env": {
        "FLAGSMITH_REVIEW_URL": "http://127.0.0.1:18317",
        "FLAGSMITH_REVIEW_ENV_KEY": "<environment-api-key>",
        "FLAGSMITH_REVIEW_API_KEY": "<master-api-key>"
      }
    }
  }
}
```

For a disposable lab, the Antigravity CLI also accepts `--env` flags **before** the server name. It stores these values in local configuration. Use a wrapper backed by your secret store for reusable credentials.

```sh
agy mcp add \
  --env FLAGSMITH_REVIEW_URL=http://127.0.0.1:18317 \
  --env "FLAGSMITH_REVIEW_ENV_KEY=$FLAGSMITH_REVIEW_ENV_KEY" \
  --env "FLAGSMITH_REVIEW_API_KEY=$FLAGSMITH_REVIEW_API_KEY" \
  release_reviewer /absolute/path/to/node /absolute/path/to/repo/mcp/reviewer.mjs /absolute/path/to/checkout.json
```

Confirm registration with `agy mcp list`, and open a new agent session after installing the skill or registering the server.

Ask the agent to call `review_contract` for `checkout` and explain each persona's projected and expected values. MCP only exposes review for the configured contracts and omits the approval digest. The operator can run the skill's CLI review to obtain a digest for the separate lab approval workflow. The Docker demo verifies both the held and corrected plans over MCP and checks that the flag is unchanged afterwards.

## Record the approval flow

Run `npm run demo:reviewer:approval` from a terminal with an authenticated Codex CLI. It installs a fresh copy of the standalone skill and opens a disposable Flagsmith lab. The agent can only request the two fixed reviews or read a receipt. A separate controller owns apply.

1. Show the priority-0 holdback breach and the priority-8 result marked ready for human review.
2. Show the corrected contract and its digest. The human reviews them and enters the exact challenge in the controller terminal. A decline or missing answer leaves the flag unchanged.
3. Show the controller's post-apply checks, then the same Codex session interpreting the verified receipt.

The controller prints the path to a new temporary evidence file for each run. Set `TRACK04_APPROVAL_EVIDENCE` to keep it at a path you choose. For a recording that shows both agent turns, use the final cumulative native input and output. Cached input is included in input. Show the review-only count if the recording ends at the approval pause. Human wait time, controller apply and the optional control run are separate from agent token usage. Set `TRACK04_APPROVAL_BASELINE=1` to time a review-only run with the same tools and task but without the skill instructions. See [submission details](SUBMISSION.md) for the historical recorded demo run (`media/demo.mp4` and `evidence/release-submission-run.json`), as distinct from the current local test suites (`npm run test:release-review*` and `npm run demo:reviewer`).

## Fallback · SDK Replay (earlier Track 04 prototype)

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
