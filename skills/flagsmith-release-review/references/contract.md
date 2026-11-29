# Contract and local setup

Use Node.js 22+, a local Docker Engine accessible through a Unix socket, and the pinned Flagsmith 2.295.2 image. Run `npm ci` in this skill directory or the distribution project. Keep the management and destination environment keys in `FLAGSMITH_REVIEW_API_KEY` and `FLAGSMITH_REVIEW_ENV_KEY`. Set `FLAGSMITH_REVIEW_URL` to the explicit IPv4 loopback origin with a port, such as `http://127.0.0.1:18317`. Docker's socket and the Flagsmith port must refer to the same machine. Remote TCP and SSH Docker endpoints are refused.

Supply one JSON contract containing numeric project, destination environment and feature IDs. To discover those IDs, existing override priorities, and the complete zero-weight `variants` list read-only via `flagsmith api`, run:

```sh
node <skill-dir>/scripts/review.mjs draft --flag <name|id> --segment <name|id> [--segment <name|id> ...] [--env <name|id>]
```

The `draft` helper requires an unambiguous target (it errors on missing or ambiguous flag, segment, or `--env` names/IDs) and returns `decision: "draft-incomplete"` with current priorities and a `contract` skeleton whose `priority`, `enabled`, `value`, and `personas` (`id: null`, `expected: null`) are intentionally incomplete. `review` strictly refuses an incomplete draft until the operator replaces those placeholders with explicit patch values and release-policy expectations.

The segment IDs identify existing ordinary segments in the same project. Each override must set its priority, enabled state, typed value and complete variant list. Use an empty list for standard flags. The tool omits this field from the standard flag PATCH because Flagsmith rejects a variants field on standard flags. If the flag is multivariate, include every defined option with weight zero in each changed row. Other overrides can retain their existing allocations.

```json
{
  "projectId": 1,
  "environmentId": 2,
  "featureId": 1,
  "flag": "checkout",
  "overrides": [
    {"segment": {"id": 2}, "priority": 8, "enabled": true,
     "value": {"type": "string", "value": "pilot"}, "variants": []}
  ],
  "personas": [
    {"id": "synthetic-overlap", "role": "protected", "traits": {"pilot": "yes", "holdback": "yes"},
     "expected": {"enabled": false, "value": "holdback"}},
    {"id": "synthetic-pilot", "role": "target", "traits": {"pilot": "yes"},
     "expected": {"enabled": true, "value": "pilot"}}
  ]
}
```

Use approved synthetic IDs with no stored identity and shareable values. The reviewer verifies identity absence through the management API. Patch values support strings, booleans, signed 32-bit integers and null. Non-null patch values are encoded as strings inside their typed value object. Expected results use the actual SDK scalar. Limit the contract to 16 changed overrides and 20 personas. Duplicate effective priorities, omitted fields, unsupported settings, unknown segments and inconsistent API/document states are refused. The supported backend is self-hosted 2.295.2 with legacy flag state, composite identity hashing and standard SDK flag visibility. If any persona supplies traits, the environment must accept client traits. Rules on overrides for the selected flag must use ordinary trait equality. Dependencies, percentage rules and other targeting operators are outside this version.

## Evidence and writes

Review uses the CLI's `api` command to read the server version, environment, same-project segments, persona absence, current flag state and environment document. The pinned evaluator runs Docker with networking disabled. Supported reviews include `personaResults` with current, projected and expected values for every synthetic persona. The emitted approval digest binds the contract, destination and observed state. It is a reference for human approval rather than proof of authorization.

Apply requires `FLAGSMITH_REVIEW_DISPOSABLE_CONTAINER` naming a running pinned container labeled `dev.flagsmith.release-review.disposable=true` and bound to the exact loopback port. Use an isolated lab without integrations. The same contract and digest must pass a fresh review before one scoped experimental PATCH. The check leaves a race before the write. Review and apply both honor the Change Requests gate. Apply verifies readback and sends transient SDK probes for approved synthetic identities. Such probes can invoke configured integrations. A rejected request differs from an unconfirmed write or incomplete verification. Investigate those states without retrying blindly. Recovery is owned by the operator. Check the JSON decision field explicitly. A normal review can return a hold with exit code zero.
