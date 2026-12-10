---
"convex-test": patch
---

A scheduled mutation canceled after its timer fires no longer runs, because its job stays pending to other transactions until the mutation commits, as on the backend (#264).
