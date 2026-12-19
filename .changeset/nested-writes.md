---
"convex-test": patch
---

A function's own database and storage calls wait for its in-flight `ctx.runQuery` and `ctx.runMutation` calls, so its writes are no longer lost or visible to the nested call (#263).
