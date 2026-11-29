# Capture and setup

Use Node.js 22 or later and install the pinned CLI 2.0.0 and JavaScript SDK 12.6.0 from the skill directory with `npm ci`. The project root also supports `npm ci` through its workspace.

## Support evidence

Capture the same flag result the application read and the response or defaults it used. In SDK 12.6.0, record `loadingState.source`, or the loading state supplied to `onChange`, at the read. For a held result, keep the earlier response and its receipt time and verify the app had consumed it before recording the later observation. `SERVER` identifies the kind of data last loaded and does not establish that no newer server response exists. A network inspector can supply the earlier response and request time only if the app actually consumed it and the observation can be matched to it.

Filter the wire response to the flag in question. Preserve the JSON value's type. Redact unrelated values and identifiers. Do not modify the selected flag value and still use the capture as exact evidence. If the value cannot be shared, run the tool locally and report only the classification and source.

The fingerprint is SHA-256 of the exact client SDK environment key used in the app. Compute it locally and share the digest only. Include the actual SDK API base the capture used. Offline replay accepts captured HTTP or HTTPS SDK bases ending in `/api/v1/` and uses an in-process response. Live comparison accepts an IPv4 loopback endpoint on an explicit port. A historical Cloud or production capture is therefore usable offline without contacting its original server. The capture cannot authorize live connectivity.

```json
{
  "sdkVersion": "12.6.0",
  "mode": "anonymous-remote",
  "sdkApiUrl": "http://127.0.0.1:18104/api/v1/",
  "environmentSha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "capturedAt": "2026-11-27T10:01:00Z",
  "flag": "checkout_copy",
  "observed": { "enabled": true, "value": "classic" },
  "acquisition": { "kind": "retained", "responseAt": "2026-11-27T10:00:00Z" },
  "response": [{
    "feature": { "id": 1, "name": "checkout_copy", "type": "STANDARD" },
    "enabled": true,
    "feature_state_value": "classic"
  }]
}
```

Use `kind: "server"` for a just-received response. For an SDK startup error that actually used `DEFAULT_FLAGS`, omit `response` and set `acquisition` to `{"kind":"defaults","httpStatus":503,"defaultFlag":{"enabled":false,"value":"safe"}}` with the observed HTTP status and actual configured default. Missing flags can indicate disabled flags hidden by project settings or a wrong key. Treat either as unknown until verified.

## Run

- `replay <capture.json>` runs offline and requires no key. It checks the captured SDK input against the observation.
- `capture <flag>` takes one fresh wire sample and creates a synthetic SDK observation for a reproducible check. Supply `FLAGSMITH_SDK_API_URL` and `TRACK04_SDK_KEY` through the environment.
- `compare <capture.json>` requires the same variables. It refuses a different endpoint or key fingerprint. It samples live twice through the bound endpoint and reads a compact state from both the pinned CLI and SDK. A one-request loopback relay gives the CLI a bounded flag response and prevents upstream redirects.

The command exits 2 with a short machine-readable status for unsupported input, an unavailable CLI, a target mismatch or a failed live read. An inconclusive comparison such as `observation-not-reproduced` or `current-reads-disagree` is a completed diagnostic with evidence. Check current endpoint availability, environment binding and exact capture before retrying. The tool reads no admin credential and makes only anonymous SDK GET requests in live compare.
