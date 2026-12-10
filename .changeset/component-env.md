---
"convex-test": patch
---

Bind component env vars, including `v.function()` env vars bound to function references, from the parent's `convex.config` or from the new `env` option of `registerComponent`. Reading bindings from `convex.config` needs a version of convex that can load it outside the Convex runtime.
