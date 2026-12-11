---
"convex-test": patch
---

Keep a running scheduled mutation `pending` instead of `inProgress`, like a deployment, until it succeeds or fails; only scheduled actions are `inProgress` (#271)
