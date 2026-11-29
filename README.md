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
| Stale plan, required Change Requests, disabled client traits, or nonlocal Docker | Refused before the proposed flag changes. |
| A second, standard flag | Live verification preserves integer and boolean values. |

Use `TRACK04_REVIEW_PORT=18318 npm run demo:reviewer` if the default port is busy. Run `npm run test:release-review` for the independent 16-identity fixture.

Install the [release review skill](skills/flagsmith-release-review/SKILL.md) by copying its folder to an agent skill location and running `npm ci` there. See [contract and setup](skills/flagsmith-release-review/references/contract.md) for the supported patch shape and how to bind a review to the explicit local destination. The apply action is restricted to the labeled disposable lab. [Track 04 notes](NOTES.md)

## Use it from a coding agent

The skill teaches the workflow. The optional local MCP server lets an agent call the same CLI-backed reviewer directly. Both use Node and the same supported local Flagsmith backend.

| Agent | Copy the skill folder into | Invoke |
| --- | --- | --- |
| Codex | `.agents/skills/` | `$flagsmith-release-review` |
| Claude Code | `.claude/skills/` | `/flagsmith-release-review` |
| Antigravity | `.agents/skills/` | `/flagsmith-release-review` |

Copy the whole `skills/flagsmith-release-review` folder and run `npm ci` inside the copy. When creating a new contract from flag and segment names, run `node skills/flagsmith-release-review/scripts/review.mjs draft --flag <name|id> --segment <name|id> [--env <name|id>]` with `FLAGSMITH_REVIEW_URL`, `FLAGSMITH_REVIEW_ENV_KEY`, and `FLAGSMITH_REVIEW_API_KEY` set to look up IDs, existing override priorities, and zero-weight `variants` read-only, then fill in explicit `overrides` values/priorities and `personas` expectations in `contract`.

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

The controller prints the path to a new temporary evidence file for each run. Set `TRACK04_APPROVAL_EVIDENCE` to keep it at a path you choose. For a recording that shows both agent turns, use the final cumulative native input and output. Cached input is included in input. Show the review-only count if the recording ends at the approval pause. Human wait time, controller apply and the optional control run are separate from agent token usage. Set `TRACK04_APPROVAL_BASELINE=1` to time a review-only run with the same tools and task but without the skill instructions. See [submission details](SUBMISSION.md) for the completed demo run.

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
