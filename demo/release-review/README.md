# Release review regression fixture

This fixture reconstructs the independent review's checkout release on disposable Flagsmith 2.295.2. It uses the official CLI 2.0.0 and the evaluator bundled in the pinned server image.

From `track-04`, run `npm ci`, then `npm run test:release-review`. This requires Docker Compose, compatible native CLI dependencies from npm, and a free loopback port 18316. It creates the `release-review-repro` Compose project and removes the containers and data after the test. The suite refuses to start if that project already has containers. Its environment named Production belongs to this disposable fixture.

The fixture checks that the preview blocks the unsafe plans and leaves state unchanged, then intentionally applies each unsafe plan to demonstrate how Flagsmith serves the wrong result despite accepting the update. It also checks the corrected plan and compares offline and live results for 16 synthetic identities.

This is fixture code. It uses a fixed schema and synthetic personas to isolate the failure. The preview checks unchanged state and row counts at the two observation points. It does not produce a production approval record or exercise concurrent writes. The preview cannot establish individual variant allocations for newly created overrides whose bucketing seed is assigned during creation.
