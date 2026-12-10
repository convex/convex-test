---
"convex-test": patch
---

A mutation can read and write while its `useStaleSnapshot` query is running;
only the query's own reads skip pending writes (#260).
