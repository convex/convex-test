/// <reference types="vite/client" />

import { afterEach, describe, expect, test, vi } from "vitest";
import { makeFunctionReference } from "convex/server";
import { convexTest, type TestConvex } from "../index";
import { api, components, internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import counterSchema from "./counter/component/schema";
import schema from "./schema";

const modules = import.meta.glob("./**/*.*s");
const counterModules = import.meta.glob("./counter/component/**/*.ts");
const realSetTimeout = globalThis.setTimeout;
const dayMs = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("dispose() and [Symbol.asyncDispose]()", () => {
  test("cancels pending real-timer scheduled functions so they never fire after disposal", async () => {
    const spy = vi.fn();
    const t = convexTest(schema, {
      ...modules,
      "./disposableJob.ts": async () => ({
        run: internalMutation({
          args: {},
          handler: async () => {
            spy();
          },
        }),
      }),
    });

    await t.mutation((ctx) =>
      ctx.scheduler.runAfter(
        15,
        makeFunctionReference<"mutation", Record<string, never>>(
          "disposableJob:run",
        ),
        {},
      ),
    );

    await t.dispose();

    // Wait well past the scheduled delay on the real event loop.
    await new Promise<void>((resolve) => realSetTimeout(resolve, 60));
    expect(spy).not.toHaveBeenCalled();
  });

  test("cancels pending fake-timer scheduled functions including >24.8 day multi-step timers", async () => {
    vi.useFakeTimers();
    const spy = vi.fn();
    const t = convexTest(schema, {
      ...modules,
      "./disposableJob.ts": async () => ({
        run: internalMutation({
          args: {},
          handler: async () => {
            spy();
          },
        }),
      }),
    });
    const jobRef = makeFunctionReference<"mutation", Record<string, never>>(
      "disposableJob:run",
    );

    await t.mutation(async (ctx) => {
      await ctx.scheduler.runAfter(100, jobRef, {});
      await ctx.scheduler.runAfter(60 * dayMs, jobRef, {});
    });

    expect(vi.getTimerCount()).toBe(2);
    await t.dispose();
    expect(vi.getTimerCount()).toBe(0);

    vi.runAllTimers();
    await new Promise<void>((resolve) => realSetTimeout(resolve, 20));
    expect(spy).not.toHaveBeenCalled();
  });

  test("cancels pending scheduled functions inside registered components", async () => {
    const componentSpy = vi.fn();
    const t = convexTest(schema);
    t.registerComponent("counter", counterSchema, {
      ...counterModules,
      "./counter/component/watched.ts": async () => ({
        tick: internalMutation({
          args: {},
          handler: async () => {
            componentSpy();
          },
        }),
      }),
    });

    // Schedule under real timers.
    await t.action(async (ctx) => {
      await ctx.runMutation(components.counter.public.add, {
        name: "beans",
        count: 1,
      });
    });
    await t.mutation(internal.component.schedule);
    await t.mutation(async (ctx) => {
      await ctx.scheduler.runAfter(
        15,
        (components as any).counter.watched.tick,
        {},
      );
    });

    await t.dispose();

    await new Promise<void>((resolve) => realSetTimeout(resolve, 60));
    expect(componentSpy).not.toHaveBeenCalled();
  });

  test("cancels real-timer jobs even when fake timers are installed before dispose()", async () => {
    const spy = vi.fn();
    const t = convexTest(schema, {
      ...modules,
      "./disposableJob.ts": async () => ({
        run: internalMutation({
          args: {},
          handler: async () => {
            spy();
          },
        }),
      }),
    });

    // Scheduled while real timers are active.
    await t.mutation((ctx) =>
      ctx.scheduler.runAfter(
        20,
        makeFunctionReference<"mutation", Record<string, never>>(
          "disposableJob:run",
        ),
        {},
      ),
    );

    // Switch to fake timers before disposing: dispose() must still clear the
    // real timer using the clock that created it.
    vi.useFakeTimers();
    await t.dispose();
    vi.useRealTimers();

    await new Promise<void>((resolve) => realSetTimeout(resolve, 60));
    expect(spy).not.toHaveBeenCalled();
  });

  test("stops in-flight scheduled functions cleanly without leaking follow-up work or errors", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const followUpSpy = vi.fn();
    let notifyStarted!: () => void;
    let releaseAction!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseAction = resolve;
    });

    const t = convexTest(schema, {
      ...modules,
      "./inFlight.ts": async () => ({
        followUp: internalMutation({
          args: {},
          handler: async () => {
            followUpSpy();
          },
        }),
        running: internalAction({
          args: {},
          handler: async (ctx) => {
            notifyStarted();
            await gate;
            await ctx.scheduler.runAfter(
              0,
              makeFunctionReference<"mutation", Record<string, never>>(
                "inFlight:followUp",
              ),
              {},
            );
          },
        }),
      }),
    });

    await t.mutation((ctx) =>
      ctx.scheduler.runAfter(
        0,
        makeFunctionReference<"action", Record<string, never>>(
          "inFlight:running",
        ),
        {},
      ),
    );

    vi.runAllTimers();
    await started;

    // Dispose while the scheduled action is mid-flight.
    await t.dispose();

    // Unblock the action; its attempt to schedule follow-up work should fail
    // silently without logging console.error or scheduling new timers.
    releaseAction();
    await new Promise<void>((resolve) => realSetTimeout(resolve, 30));

    expect(vi.getTimerCount()).toBe(0);
    expect(followUpSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("unblocks finishAllScheduledFunctions when disposed during a blocked job", async () => {
    vi.useFakeTimers();
    let notifyLoading!: () => void;
    const loading = new Promise<void>((resolve) => {
      notifyLoading = resolve;
    });
    const t = convexTest(schema, {
      ...modules,
      "./scheduler.ts": () => {
        notifyLoading();
        return new Promise<never>(() => {});
      },
    });
    await t.mutation((ctx) =>
      ctx.scheduler.runAfter(0, api.scheduler.add, {
        body: "blocked",
        author: "AI",
      }),
    );

    const draining = t
      .finishAllScheduledFunctions(vi.runAllTimers)
      .catch((err) => err);
    await loading;
    await t.dispose();

    expect(await draining).toMatchObject({
      message: "convex-test instance has been disposed",
    });
  });

  test("dispose() is idempotent and post-dispose calls throw a clear error", async () => {
    const t = convexTest(schema);
    const asAlice = t.withIdentity({ name: "Alice" });
    const withMeta = t.withRequestMetadata({ ip: "1.2.3.4" });

    await t.dispose();
    // Second and Symbol.asyncDispose calls are clean no-ops.
    await expect(t.dispose()).resolves.toBeUndefined();
    await expect(t[Symbol.asyncDispose]()).resolves.toBeUndefined();

    const expected = "convex-test instance has been disposed";

    await expect(t.query(api.messages.list)).rejects.toThrow(expected);
    await expect(
      t.mutation(api.messages.send, { author: "a", body: "b" }),
    ).rejects.toThrow(expected);
    await expect(t.action(async () => 1)).rejects.toThrow(expected);
    await expect(t.run(async () => 1)).rejects.toThrow(expected);
    await expect(t.fetch("/")).rejects.toThrow(expected);
    await expect(t.finishInProgressScheduledFunctions()).rejects.toThrow(
      expected,
    );
    await expect(
      t.finishAllScheduledFunctions(vi.runAllTimers),
    ).rejects.toThrow(expected);
    await expect(t.jwks()).rejects.toThrow(expected);

    expect(() => t.snapshot()).toThrow(expected);
    expect(() =>
      t.registerComponent("counter", counterSchema, counterModules),
    ).toThrow(expected);
    expect(() => t.withIdentity({ name: "Bob" })).toThrow(expected);
    expect(() => t.withRequestMetadata({ ip: "5.6.7.8" })).toThrow(expected);

    // Previously created derived accessors also reject after disposal.
    await expect(asAlice.query(api.messages.list)).rejects.toThrow(expected);
    await expect(asAlice.jwks()).rejects.toThrow(expected);
    expect(() => asAlice.withIdentity({ name: "Charlie" })).toThrow(expected);
    await expect(withMeta.query(api.messages.list)).rejects.toThrow(expected);
  });

  test("supports Symbol.asyncDispose and await using for convexTest() and snapshot.fork()", async () => {
    const spy = vi.fn();
    const base = convexTest(schema, {
      ...modules,
      "./disposableJob.ts": async () => ({
        run: internalMutation({
          args: {},
          handler: async () => {
            spy();
          },
        }),
      }),
    });
    await base.mutation(api.messages.send, { author: "seed", body: "hi" });
    const snap = base.snapshot();

    let leakedRef!: ReturnType<typeof snap.fork>;
    {
      await using t = snap.fork();
      leakedRef = t;
      expect(await t.query(api.messages.list)).toHaveLength(1);
      await t.mutation((ctx) =>
        ctx.scheduler.runAfter(
          15,
          makeFunctionReference<"mutation", Record<string, never>>(
            "disposableJob:run",
          ),
          {},
        ),
      );
    }

    // Automatically disposed upon leaving the block.
    await expect(leakedRef.query(api.messages.list)).rejects.toThrow(
      "convex-test instance has been disposed",
    );
    await new Promise<void>((resolve) => realSetTimeout(resolve, 60));
    expect(spy).not.toHaveBeenCalled();

    // Also disposes when the block exits via an exception.
    let erroredRef!: ReturnType<typeof snap.fork>;
    await expect(
      (async () => {
        await using t = snap.fork();
        erroredRef = t;
        await t.mutation((ctx) =>
          ctx.scheduler.runAfter(
            15,
            makeFunctionReference<"mutation", Record<string, never>>(
              "disposableJob:run",
            ),
            {},
          ),
        );
        throw new Error("test failure");
      })(),
    ).rejects.toThrow("test failure");

    await expect(erroredRef.query(api.messages.list)).rejects.toThrow(
      "convex-test instance has been disposed",
    );
    await new Promise<void>((resolve) => realSetTimeout(resolve, 60));
    expect(spy).not.toHaveBeenCalled();

    // Also supports direct `await using t = convexTest(schema)` without snapshots.
    let directRef!: TestConvex<typeof schema>;
    {
      await using t = convexTest(schema, {
        ...modules,
        "./disposableJob.ts": async () => ({
          run: internalMutation({
            args: {},
            handler: async () => {
              spy();
            },
          }),
        }),
      });
      directRef = t;
      await t.mutation((ctx) =>
        ctx.scheduler.runAfter(
          15,
          makeFunctionReference<"mutation", Record<string, never>>(
            "disposableJob:run",
          ),
          {},
        ),
      );
    }
    await expect(directRef.query(api.messages.list)).rejects.toThrow(
      "convex-test instance has been disposed",
    );
    await new Promise<void>((resolve) => realSetTimeout(resolve, 60));
    expect(spy).not.toHaveBeenCalled();

    await base.dispose();
  });

  test("disposing while transactions are active and queued rejects them cleanly without deadlocking", async () => {
    let firstStarted!: () => void;
    let releaseFirst!: () => void;
    const started = new Promise<void>((r) => {
      firstStarted = r;
    });
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const t = convexTest(schema);
    const first = t.mutation(async (ctx) => {
      await ctx.db.insert("messages", { author: "a", body: "first" });
      firstStarted();
      await gate;
    });
    await started;

    const queued = t.mutation(async (ctx) => {
      await ctx.db.insert("messages", { author: "b", body: "second" });
    });

    await t.dispose();
    releaseFirst();

    await expect(first).rejects.toThrow(
      "convex-test instance has been disposed",
    );
    await expect(queued).rejects.toThrow(
      "convex-test instance has been disposed",
    );
  });

  test("disposing one instance does not affect concurrently live instances", async () => {
    vi.useFakeTimers();
    const t1 = convexTest(schema);
    const t2 = convexTest(schema);

    await t1.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 50,
      body: "from-t1",
    });
    await t2.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 50,
      body: "from-t2",
    });

    await t1.dispose();

    // t2's timer and DB continue operating cleanly.
    await t2.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t2.query(internal.scheduler.list)).toMatchObject([
      { author: "AI", body: "from-t2" },
    ]);
    await t2.dispose();
  });
});
