# `convex-test`

The `convex-test` library provides a community-maintained mock implementation of
the Convex backend in TypeScript, for use in automated tests of Convex
functions.

Check out the Convex testing docs: https://docs.convex.dev/testing/convex-test

## Snapshots and forking

Seed baseline fixtures once, capture a copy-on-write snapshot with
`t.snapshot()`, and fork an isolated instance per test with `snapshot.fork()`:

```ts
import { convexTest } from "convex-test";
import schema from "./schema";

const base = convexTest(schema);
await seedBaselineFixtures(base);
const snapshot = base.snapshot();

test("isolated fork", async () => {
  await using t = snapshot.fork();
  // Mutations, storage writes, and component writes in `t` do not affect
  // `base`, `snapshot`, or any other fork.
});
```

- `t.snapshot()` captures committed database documents, `_storage` blobs, ID
  and timestamp counters, registered components, and configuration.
- `t.snapshot()` throws if `t` has been disposed, a transaction is currently
  in progress, or scheduled functions are pending or in progress (drain them
  with `finishAllScheduledFunctions()` or cancel them first).
- `snapshot.fork()` returns an independent `TestConvex` instance starting
  unauthenticated with default request metadata.

## Cleanup and `await using`

Call `await t.dispose()` (or use `await using t = convexTest(schema)` /
`await using t = snapshot.fork()`) to cancel all pending scheduled function
timers (including component timers) and release in-memory state when a test
ends:

```ts
test("cleans up pending scheduled functions on exit", async () => {
  await using t = convexTest(schema);
  await t.mutation(api.jobs.scheduleLater);
});
```

- `dispose()` is idempotent and safe to call multiple times.
- Disposing one instance does not affect other concurrently live instances or
  existing snapshots.
- Calling methods on a disposed instance (or accessors derived from it) throws
  an error.
