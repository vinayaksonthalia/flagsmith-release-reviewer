# Flagsmith Release Reviewer

**Preview who gets a feature before approving a rollout.**

A customer can belong to both a pilot group and a protected holdback. A valid Flagsmith configuration can still enable checkout for that customer if the pilot override takes precedence. Release Reviewer compares the current, proposed, and expected outcomes for each synthetic persona so the operator can see the conflict before applying the change.

[**Watch the demo on YouTube**](https://youtu.be/Iazk14yWZkU) · [Toggle Wars evidence](SUBMISSION.md) · [Contract reference](skills/flagsmith-release-review/references/contract.md)

[![Demo preview showing a customer in both Pilot and Holdback](media/demo-preview.jpg)](https://youtu.be/Iazk14yWZkU)

## Quick start

Use Node.js 22 or later and Docker Compose with a local Unix socket. From the repository root:

```sh
npm ci
docker pull docker.flagsmith.com/flagsmith/flagsmith:2.295.2
npm run demo:reviewer
```

The demo starts self-hosted Flagsmith and PostgreSQL on Docker. It seeds its own credentials and test data, binds Flagsmith to `127.0.0.1:18317`, and removes the disposable lab on exit. If the port is in use, run `TRACK04_REVIEW_PORT=18318 npm run demo:reviewer`.

| Checkout plan | What the reviewer shows |
| --- | --- |
| Pilot priority `0` | **Hold.** Pilot outranks Holdback at priority `5` and would enable checkout for the protected persona. |
| Pilot priority `8` | **Ready for human review.** Pilot members get the change and the holdback stays protected. Unlisted overrides stay in place. |
| Corrected plan applied in the lab | **Applied and verified.** Flagsmith readback and live SDK results match the reviewed plan. |

## How it works

```mermaid
flowchart LR
    D["Operator fills in the rollout contract"] --> R["CLI or read-only MCP previews persona outcomes"]
    R -->|Mismatch or blocked| H["Hold and explain the conflict"]
    H --> D
    R -->|Expectations match| A["Operator reviews the exact plan"]
    A -->|Approved for the disposable lab| W["Controller rechecks and applies"]
    W --> V["Flagsmith API and live SDK verify the result"]
```

The CLI can draft, preview, and run an explicitly approved lab apply. The optional `mcp/reviewer.mjs` server is a custom local read-only MCP server (separate from Flagsmith's official OpenAPI MCP server in `Flagsmith/flagsmith/mcp`) that exposes `review_contract` preview only.

## Review your own rollout

Use a running, supported Flagsmith lab for these commands. The quick-start demo cleans up its own lab when it exits.

| Environment variable | Purpose |
| --- | --- |
| `FLAGSMITH_REVIEW_URL` | IPv4 loopback origin, for example `http://127.0.0.1:18317` |
| `FLAGSMITH_REVIEW_ENV_KEY` | Key for the destination environment |
| `FLAGSMITH_REVIEW_API_KEY` | Flagsmith management API key |

Keep both keys in the local process environment.

1. **Draft the contract.** Find the target and review the existing segment priorities.

   ```sh
   node skills/flagsmith-release-review/scripts/review.mjs draft --flag checkout_v2 --segment Pilot
   ```

2. **Fill in the contract.** Copy the `contract` object into `contract.json`. Set the proposed override values and the expected outcome for each synthetic persona. Incomplete drafts cannot pass review.
3. **Preview the plan.** The output includes changed overrides, preserved overrides, and current, projected, and expected persona values.

   ```sh
   node skills/flagsmith-release-review/scripts/review.mjs review contract.json
   ```

4. **Approve and verify in a disposable lab.** A passing review supplies an approval digest for a separate operator-controlled apply. The controller repeats the review, checks that approval is still current, and verifies the result through Flagsmith and the live SDK. For the guided run, use `npm run demo:reviewer:approval` with an authenticated Codex CLI. See the [apply prerequisites](skills/flagsmith-release-review/references/contract.md) before using a separate lab.

### Supported scope

The reviewer uses the official Flagsmith CLI 2.0.0 to read live state and evaluates proposals with the pinned Flagsmith engine in an isolated container. It supports self-hosted Flagsmith 2.295.2 on loopback with legacy feature versioning, ordinary equality rules, and zero-weight variants for changed overrides. Synthetic personas must have no stored identity. Persona traits require client traits to be enabled. Native Change Requests hold the review and block apply. Apply requires a labeled disposable container and an approval digest. Concurrent changes between the final check and the write remain possible. [Full contract and limitations](skills/flagsmith-release-review/references/contract.md)

## Use it from a coding agent

Copy the entire [skill folder](skills/flagsmith-release-review) into the appropriate location, then run `npm ci` inside the copy.

| Client | Project skill directory | Invoke |
| --- | --- | --- |
| Codex | `.agents/skills/` | `$flagsmith-release-review` |
| Claude Code | `.claude/skills/` | `/flagsmith-release-review` |
| Antigravity | `.agents/skills/` | `/flagsmith-release-review` |

The optional MCP server exposes `review_contract` for operator-configured contracts. It returns the review without the approval digest. Draft and disposable-lab apply are CLI operations. The live Claude Code model check was blocked by expired OAuth. [Claude Code check](evidence/claude-code-check.txt)

<details>
<summary>MCP setup for Codex, Claude Code, and Antigravity</summary>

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

Ask the agent to call `review_contract` for `checkout` and explain each persona's projected and expected values. The Docker demo tests both proposals over MCP and checks that the flag state stays unchanged during review.

</details>

## Verification and results

```sh
npm test
npm run test:release-review
npm run test:release-review:draft
npm run test:release-review:third
npm run demo:reviewer
```

| Toggle Wars track | Recorded result |
| --- | --- |
| **1 · Experimentation** | The native Flagsmith experiment reconciled 30 simulated exposures and 25 conversions. Both arms got every submitted decision right, and five sessions timed out. The result is inconclusive. [Experiment evidence](demo/reviewer-study/hard-run-evidence.json) |
| **2 · AI agents** | Both arms scored 8/8 decisions. The reviewer-assisted arm took longer and used more tokens in this benchmark. [Agent benchmark](evidence/track2-benchmark.json) |
| **3 · Open source** | The self-hosted reviewer caught two unsafe invoice-export plans. The corrected plan matched live SDK outcomes across three competing segments. [Third-flag evidence](evidence/track3-third-flag.json) |
| **4 · Agent skills** | The single-session benchmark used 17.26% fewer tokens with the skill. The historical recorded approval flow used 178,617 tokens and is documented separately. [Token benchmark](evidence/track4-token-benchmark.json) · [Recorded run](evidence/release-submission-run.json) |

See the [submission evidence index](SUBMISSION.md) for protocols and raw results. The earlier SDK Replay prototype remains available under [skills/flagsmith-replay](skills/flagsmith-replay), with its live demo at `npm run demo`.
