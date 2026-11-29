---
name: flagsmith-release-review
description: Review selected Flagsmith segment override changes before release. Use a caller-approved contract to check a pilot, a protected holdback or overlapping cohorts against the current destination and an offline Flagsmith evaluation.
---

# Review a Flagsmith release

Use the caller's contract for one existing flag and the approved local destination. Read [the contract and setup](references/contract.md) if either is missing or ambiguous. Keep credentials in the execution environment.

If IDs, current segment priorities, or zero-weight `variants` are not known yet, run `node <skill-dir>/scripts/review.mjs draft --flag <name|id> --segment <name|id> [--env <name|id>]`. It resolves targets read-only via `flagsmith api` and emits an incomplete `contract` skeleton (`decision: "draft-incomplete"`) that `review` strictly refuses until the caller fills in `overrides` values/priorities and `personas` expectations.

Run `node <skill-dir>/scripts/review.mjs review <contract.json>`. This reads current Flagsmith state through the official CLI and evaluates the proposed patch in an isolated Flagsmith engine. It does not send the proposed patch to Flagsmith.

If a local Release Reviewer MCP server is configured, use its `review_contract` tool for an operator-configured contract by name. It returns the same review without the approval digest. Use the CLI workflow for an operator who needs the digest.

- For `hold`, report each protected or target persona that differs from its expected result, with before and projected values. Identify the conflicting segment priorities if evidenced. Review a corrected contract separately.
- For `ready-for-human-review`, show the exact selected overrides, sampled expectations, destination and returned approval digest. This is an offline result for the supplied identities. Let the human decide whether to approve the change.
- For `unsupported`, report the reason and ask for the missing evidence or use the owning release process. Do not approximate a preview with current live evaluation.

Apply is a separate disposable-lab action. Run `node <skill-dir>/scripts/review.mjs apply <contract.json> --approve <digest>` only when the human explicitly approves that exact digest and the target is the designated disposable container. The command repeats the review and refuses stale or blocked plans. Readback and live synthetic probes must pass for `applied-and-verified`. Escalate a mismatch or unconfirmed result and read the target before any retry.
