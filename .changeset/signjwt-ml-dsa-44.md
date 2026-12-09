---
"convex-test": patch
---

Support `ctx.auth.signJwt({ algorithm: "ML-DSA-44" })` behind a new `convexTest({ signJwtMlDsa: true })` option. It is off by default, like the backend's setting, and `signJwt` then refuses ML-DSA-44 with the backend's message. `t.jwks({ alg: "ML-DSA-44" })` returns the key that verifies those tokens, and `t.jwks()` is unchanged. The option needs a runtime whose WebCrypto supports ML-DSA-44, such as Node.js 24.7 or later. (#252)
