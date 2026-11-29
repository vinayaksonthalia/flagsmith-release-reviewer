---
name: flagsmith-replay
description: Reproduce a JavaScript application's unexpected Flagsmith value from an SDK observation and compare it with a fresh Flagsmith CLI evaluation. Use for suspected retained state, startup defaults, changed flag responses, or an incomplete support capture.
---

# Replay a Flagsmith discrepancy

Find out whether an observed flag result can be reproduced. A fresh CLI result describes Flagsmith now. A historical result needs evidence from the running application.

1. Collect one flag's observed enabled state and typed value, SDK version and mode, environment binding, observation time, and the input the SDK actually used. Read [Capture and setup](references/capture.md) for formats. Check `loadingState.source`, response time and whether the app had refreshed. If the historical input is missing, report what to capture and mark historical attribution inconclusive.
2. Run `node <skill-dir>/scripts/replay.mjs replay <capture.json>` for offline reproduction. Run `node <skill-dir>/scripts/replay.mjs compare <capture.json>` for freshly sampled CLI and SDK values in the same environment. Use an already captured current control when the incident fixture is frozen. Use `capture <flag>` to create a controlled fresh sample, keeping it distinct from the original app observation.
3. Report the observed, replayed, CLI and fresh SDK states that the evidence supports. If the original input reproduces the observation and the two current reads agree, say which input change accounts for the discrepancy. A different response does not establish where or why old state was retained. A defaults diagnosis requires the recorded failed request and the actual configured default.
4. Include one next check or owner. If the replay misses the observation, check for a transformed value, a different SDK input or a missing runtime setting. If the current reads disagree, take another bounded sample and leave the result unresolved if they still differ. An environment mismatch needs a confirmed binding before another comparison.

Keep SDK credentials out of captures and reports. Share only approved flag values. The supported runtime is one anonymous remote JavaScript SDK evaluation. Ask for a supported capture when identity, browser storage, custom hydration or another SDK affects the result. Hand application or Flagsmith changes to the authorized owner through their release process.
