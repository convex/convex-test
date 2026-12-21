---
"convex-test": minor
---

Add copy-on-write `t.snapshot()` / `snapshot.fork()` for reusing seeded test fixtures across isolated instances, and `t.dispose()` / `[Symbol.asyncDispose]()` (`await using`) to cancel pending scheduled timers and release instance state (#281)
