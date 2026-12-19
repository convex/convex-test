import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../index";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.*s");
const realSetTimeout = globalThis.setTimeout;
const dayMs = 24 * 60 * 60 * 1000;

async function blockedScheduledFunction() {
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
  await t.mutation(async (ctx) => {
    await ctx.scheduler.runAfter(0, api.scheduler.add, {
      body: "blocked module load",
      author: "AI",
    });
  });
  return { t, loading };
}

describe("with fake timers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("mutation scheduling action", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 10000,
      body: "through scheduler",
    });
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([
        { state: { kind: "pending" }, args: [{ body: "through scheduler" }] },
      ]);
    }

    vi.advanceTimersByTime(5000);

    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "pending" } }]);
    }

    vi.runAllTimers();

    await t.finishInProgressScheduledFunctions();

    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "through scheduler", author: "AI" }]);
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "success" } }]);
    }
  });

  test("mutation scheduling action then mutation fails", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 10000,
      body: "through scheduler",
    });
    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "success" } }]);
    }
    // An unrelated mutation throws an error.
    // This does not affect the scheduled functions which have already run and
    // committed.
    // This is a regression test: previously the error would cause the scheduled
    // function to go back to "inProgress".
    try {
      await t.mutation(api.scheduler.add, { body: "FAIL THIS", author: "AI" });
    } catch (e: any) {
      expect(e.message).toBe("failed as intended");
    }
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "success" } }]);
    }
  });

  test("cancel mutation", async () => {
    const t = convexTest(schema);
    const id = await t.mutation(api.scheduler.mutationSchedulingAction, {
      body: "through scheduler",
      delayMs: 10000,
    });
    await t.mutation(api.scheduler.cancel, { id });
    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toMatchObject([{ state: { kind: "canceled" } }]);

    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();

    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([]);
  });

  // setTimeout can't wait longer than 2^31-1 ms (about 24.8 days).
  const thirtyDays = 30 * 24 * 60 * 60 * 1000;

  test("function scheduled more than 24.8 days ahead waits until its time", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: thirtyDays,
      body: "far future",
    });

    vi.advanceTimersByTime(5);
    await t.finishInProgressScheduledFunctions();
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "pending" } }]);
    }

    // 1 ms before the due time.
    vi.advanceTimersByTime(thirtyDays - 6);
    await t.finishInProgressScheduledFunctions();
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "pending" } }]);
    }

    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "success" } }]);
    }
    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "far future", author: "AI" }]);
  });

  test("finishAllScheduledFunctions runs a function scheduled more than 24.8 days ahead", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: thirtyDays,
      body: "far future",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "far future", author: "AI" }]);
  });

  test("canceled function scheduled more than 24.8 days ahead does not run", async () => {
    const t = convexTest(schema);
    const id = await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: thirtyDays,
      body: "far future",
    });
    await t.mutation(api.scheduler.cancel, { id });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toMatchObject([{ state: { kind: "canceled" } }]);
    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([]);
  });

  test("function scheduled across several max-length timers waits until its time", async () => {
    const t = convexTest(schema);
    // 60 days is three timer steps, so a step schedules another step.
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 60 * dayMs,
      body: "far future",
    });

    vi.advanceTimersByTime(60 * dayMs - 1);
    await t.finishInProgressScheduledFunctions();
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "pending" } }]);
    }

    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "success" } }]);
    }
  });

  test("a single advance past a long delay runs the function", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 50 * dayMs,
      body: "far future",
    });
    // advanceTimersByTime also fires timers created during the advance, so
    // the later timer steps run in this same call.
    vi.advanceTimersByTime(50 * dayMs);
    await t.finishInProgressScheduledFunctions();
    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toMatchObject([{ state: { kind: "success" } }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("finishAllScheduledFunctions keeps waiting between timer steps", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 30 * dayMs,
      body: "far future",
    });
    // Fire one timer per call, so finishAllScheduledFunctions sees the job
    // between its first and last step.
    await t.finishAllScheduledFunctions(() => vi.advanceTimersToNextTimer());
    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "far future", author: "AI" }]);
  });

  test("long delays follow fake clock jumps the same way short ones do", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: dayMs,
      body: "short",
    });
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 30 * dayMs,
      body: "long",
    });
    const states = async () => {
      const jobs = await t.query(internal.scheduler.jobs);
      return Object.fromEntries(
        jobs.map((job) => [
          (job.args[0] as { body: string }).body,
          job.state.kind,
        ]),
      );
    };

    // Moving the clock doesn't move pending timers: each delay still counts
    // from when its job was scheduled.
    vi.setSystemTime(Date.now() + 10 * dayMs);

    vi.advanceTimersByTime(dayMs - 1);
    await t.finishInProgressScheduledFunctions();
    expect(await states()).toEqual({ short: "pending", long: "pending" });

    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    expect(await states()).toEqual({ short: "success", long: "pending" });

    vi.advanceTimersByTime(29 * dayMs - 1);
    await t.finishInProgressScheduledFunctions();
    expect(await states()).toEqual({ short: "success", long: "pending" });

    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    expect(await states()).toEqual({ short: "success", long: "success" });
  });

  test("action scheduling action", async () => {
    const t = convexTest(schema);
    await t.action(api.scheduler.actionSchedulingAction, {
      delayMs: 0,
      body: "through scheduler",
    });
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([
        { state: { kind: "pending" }, args: [{ body: "through scheduler" }] },
      ]);
    }

    vi.runAllTimers();

    await t.finishInProgressScheduledFunctions();

    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "through scheduler", author: "AI" }]);
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "success" } }]);
    }
  });

  test("action scheduling action many times", async () => {
    // Also ensures that recursively-scheduled functions are detected by
    // finishAllScheduledFunctions across iterations.
    const t = convexTest(schema);
    await t.action(api.scheduler.actionSchedulingActionNTimes, {
      count: 10,
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const result = (await t.query(internal.scheduler.list)).at(-1);
    expect(result).toMatchObject({ body: "count 0", author: "AI" });
  });

  test("cancel action", async () => {
    const t = convexTest(schema);
    const id = await t.action(api.scheduler.actionSchedulingAction, {
      body: "through scheduler",
      delayMs: 10000,
    });
    await t.action(api.scheduler.cancelAction, { id });
    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toMatchObject([{ state: { kind: "canceled" } }]);

    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();

    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([]);
  });

  test("succeeded and canceled jobs record their completion time", async () => {
    const t = convexTest(schema);
    const succeeded = await t.mutation(api.scheduler.mutationSchedulingAction, {
      body: "through scheduler",
      delayMs: 0,
    });
    const canceled = await t.mutation(api.scheduler.mutationSchedulingAction, {
      body: "canceled",
      delayMs: 10000,
    });
    await t.mutation(api.scheduler.cancel, { id: canceled });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toMatchObject([
      { _id: succeeded, state: { kind: "success" } },
      { _id: canceled, state: { kind: "canceled" } },
    ]);
    for (const job of jobs) {
      expect(job.completedTime).toEqual(expect.any(Number));
    }
  });

  test("canceling a finished job leaves its state unchanged", async () => {
    const t = convexTest(schema);
    const succeeded = await t.mutation(api.scheduler.mutationSchedulingAction, {
      body: "through scheduler",
      delayMs: 0,
    });
    const failed = await t.mutation(api.scheduler.mutationSchedulingAction, {
      body: "FAIL THIS",
      delayMs: 0,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const before = await t.query(internal.scheduler.jobs);

    await t.mutation(api.scheduler.cancel, { id: succeeded });
    await t.action(api.scheduler.cancelAction, { id: failed });

    const after = await t.query(internal.scheduler.jobs);
    expect(after).toEqual(before);
    expect(after).toMatchObject([
      { state: { kind: "success" } },
      { state: { kind: "failed" } },
    ]);
  });

  test("failed scheduled function", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 0,
      body: "FAIL THIS",
    });
    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();
    // Regression test: previously this would throw an error that the scheduled
    // function state is "failed" while it should be "inProgress".
    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toMatchObject([
      { state: { kind: "failed" }, args: [{ body: "FAIL THIS" }] },
    ]);
  });

  test("self-scheduling mutation", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.selfSchedulingMutation, {});

    await expect(
      t.finishAllScheduledFunctions(vi.runAllTimers),
    ).rejects.toThrowError(
      /Check for infinitely recursive scheduled functions/,
    );
  });

  test("scheduled action that uses setTimeout internally", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingActionWithTimeout, {
      body: "delayed action",
    });
    // The scheduled action uses setTimeout(resolve, 100) internally.
    // finishAllScheduledFunctions needs to pump timers while waiting for
    // the action to complete, otherwise it will hang.
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "delayed action", author: "AI" }]);
  });

  test("stops advancing timers when the original fake clock is replaced", async () => {
    const { t, loading } = await blockedScheduledFunction();
    const outcome = t
      .finishAllScheduledFunctions(vi.runAllTimers)
      .catch((error) => error);
    await loading;

    // A timed-out test restores its timers, then the next test installs a new clock.
    vi.useRealTimers();
    vi.useFakeTimers();
    const nextTestTimer = vi.fn();
    setTimeout(nextTestTimer, 60_000);

    await new Promise<void>((resolve) => realSetTimeout(resolve, 20));

    expect(nextTestTimer).not.toHaveBeenCalled();
    expect(await outcome).toMatchObject({
      message: expect.stringContaining("timers were restored or replaced"),
    });
  });

  test("stops pumping when advanceTimers throws", async () => {
    const { t, loading } = await blockedScheduledFunction();
    const reason = new Error("cannot advance timers");
    const advanceTimers = vi.fn(vi.runAllTimers);
    const outcome = t
      .finishAllScheduledFunctions(advanceTimers)
      .catch((error) => error);
    await loading;
    advanceTimers.mockImplementation(() => {
      throw reason;
    });

    expect(await outcome).toBe(reason);
    advanceTimers.mockClear();

    await new Promise<void>((resolve) => realSetTimeout(resolve, 20));

    expect(advanceTimers).not.toHaveBeenCalled();
  });

  test("new convexTest after orphaned scheduled functions", async () => {
    // First test instance: schedule something and advance timers so the
    // setTimeout fires, but don't await finishInProgressScheduledFunctions.
    // This leaves an in-progress function orphaned.
    const t1 = convexTest(schema);
    await t1.mutation(api.scheduler.mutationSchedulingAction, {
      body: "orphaned",
      delayMs: 0,
    });
    vi.runAllTimers();
    // Don't call finishInProgressScheduledFunctions — leave it orphaned

    // Second test instance: should clean up the orphaned function and not throw
    vi.useRealTimers();
    const t2 = convexTest(schema);
    // Verify it works normally
    await t2.mutation(api.scheduler.add, { body: "fresh", author: "test" });
    const result = await t2.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "fresh", author: "test" }]);
  });

  test("advancing time fires only jobs whose scheduledTime has arrived", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.scheduleNowAndLater, {});

    // Fire the immediate (delay=0) but not the delayed (delay=60s).
    vi.advanceTimersByTime(0);
    await t.finishInProgressScheduledFunctions();

    expect(await t.query(internal.scheduler.list)).toMatchObject([
      { body: "immediate" },
    ]);
    const jobs = await t.query(internal.scheduler.jobs);
    expect(
      jobs.filter(
        (j: { state: { kind: string } }) => j.state.kind === "pending",
      ),
    ).toHaveLength(1);
    expect(
      jobs.filter(
        (j: { state: { kind: string } }) => j.state.kind === "success",
      ),
    ).toHaveLength(1);

    // Drain the delayed one too.
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(internal.scheduler.list)).toMatchObject([
      { body: "immediate" },
      { body: "delayed" },
    ]);
  });

  test("scheduled functions don't fire until time advances", async () => {
    const t = convexTest(schema);

    await t.mutation(api.scheduler.mutationSchedulingAction, {
      body: "scheduled",
      delayMs: 0,
    });

    // Without advancing fake timers, the scheduler's setTimeout doesn't fire,
    // so the job is still pending and nothing has executed.
    const jobsBefore = await t.query(internal.scheduler.jobs);
    expect(jobsBefore).toMatchObject([{ state: { kind: "pending" } }]);

    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();

    const jobsAfter = await t.query(internal.scheduler.jobs);
    expect(jobsAfter).toMatchObject([{ state: { kind: "success" } }]);
  });

  test("scheduled mutations serialize after the parent commits", async () => {
    const t = convexTest(schema);
    await t.mutation(async (ctx) => {
      await ctx.scheduler.runAfter(0, api.scheduler.add, {
        body: "A-scheduled",
        author: "AI",
      });
      await ctx.db.insert("messages", { body: "B-parent-after", author: "ME" });
    });
    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();

    const messages = await t.query(internal.scheduler.list);
    expect(messages.map((m: { body: string }) => m.body)).toEqual([
      "B-parent-after",
      "A-scheduled",
    ]);
  });

  test("rollback cancels scheduled function", async () => {
    const t = convexTest(schema);
    await expect(
      t.mutation(async (ctx) => {
        await ctx.scheduler.runAfter(0, api.scheduler.add, {
          body: "should-not-run",
          author: "AI",
        });
        throw new Error("rollback");
      }),
    ).rejects.toThrowError(/rollback/);

    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();

    const messages = await t.query(internal.scheduler.list);
    expect(messages).toEqual([]);
    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toEqual([]);
  });

  test("scheduling from a nested mutation still runs as top-level", async () => {
    // Regression test: the schedule syscall runs inside a `ctx.runMutation`,
    // i.e. with a non-null `nestedTxStorage` parent lock. The fired
    // setTimeout callback must still acquire the global lock (not behave as
    // if it were nested inside the long-gone parent transaction).
    const t = convexTest(schema);
    await t.mutation(api.scheduler.parentRunsMutationThatSchedules, {
      body: "from-nested",
    });
    vi.runAllTimers();
    await t.finishInProgressScheduledFunctions();
    const messages = await t.query(internal.scheduler.list);
    expect(messages.map((m: { body: string }) => m.body)).toEqual([
      "from-nested",
    ]);
  });

  test("argument serialization", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 10000,
      body: "through scheduler",
      bigint: BigInt(1),
    });
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([
        {
          state: { kind: "pending" },
          args: [{ body: "through scheduler", bigint: BigInt(1) }],
        },
      ]);
    }

    vi.advanceTimersByTime(5000);

    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "pending" } }]);
    }

    vi.runAllTimers();

    await t.finishInProgressScheduledFunctions();

    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "through scheduler", author: "AI" }]);
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "success" } }]);
    }
  });
});

describe("with fake setTimeout but real Date", () => {
  // A custom `toFake` replaces vitest's default list, so Date stays real
  // and doesn't move when fake timers advance.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("finishAllScheduledFunctions runs a function scheduled more than 24.8 days ahead", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 30 * dayMs,
      body: "far future",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([{ body: "far future", author: "AI" }]);
  });
});

describe("with real timers", () => {
  test("action can schedule a mutation and poll for its effect without finish*", async () => {
    // The scheduled mutation's setTimeout fires naturally while the action
    // is awaiting its poll sleep. The action's runQuery releases the
    // mutation lock between iterations, letting the scheduled mutation
    // acquire it and commit.
    const t = convexTest(schema);
    await t.action(api.scheduler.actionSchedulesMutationAndPolls, {
      body: "polled",
    });
    const messages = await t.query(internal.scheduler.list);
    expect(messages.map((m: { body: string }) => m.body)).toEqual(["polled"]);
  });

  test("finishInProgressScheduledFunctions awaits work after the setTimeout fires", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      body: "real-timer",
      delayMs: 0,
    });
    // Give the setTimeout(0) a chance to fire on the next event-loop tick.
    await new Promise((r) => setTimeout(r, 10));
    await t.finishInProgressScheduledFunctions();
    const messages = await t.query(internal.scheduler.list);
    expect(messages).toMatchObject([{ body: "real-timer", author: "AI" }]);
  });
});

describe("scheduled under real timers, drained under fake timers", () => {
  // Functions scheduled while real timers are active sit on real
  // setTimeouts, which advancing fake timers cannot fire. The JSDoc for
  // finishAllScheduledFunctions only requires enabling fake timers for the
  // drain itself, so this pattern must still work.
  afterEach(() => {
    vi.useRealTimers();
  });

  test("finishAllScheduledFunctions drains functions scheduled under real timers", async () => {
    const t = convexTest(schema);
    // Scheduling happens while real timers are active.
    await t.mutation(api.scheduler.childSchedulesAdd, { body: "outbox" });

    vi.useFakeTimers();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();

    const messages = await t.query(internal.scheduler.list);
    expect(messages).toHaveLength(1);
  });

  test("finishAllScheduledFunctions skips far-future functions scheduled under real timers", async () => {
    const t = convexTest(schema);
    // A real 60s timer can never fire during the test, and fake timers
    // can't force it. finishAllScheduledFunctions should return without
    // running it rather than hanging or throwing.
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 60000,
      body: "never runs",
    });

    vi.useFakeTimers();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();

    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toMatchObject([{ state: { kind: "pending" } }]);
  });

  test("function scheduled more than 24.8 days ahead under real timers stays pending", async () => {
    const t = convexTest(schema);
    await t.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 30 * dayMs,
      body: "never runs",
    });
    // An overflowing setTimeout delay would fire after 1 ms.
    await new Promise<void>((resolve) => realSetTimeout(resolve, 20));
    await t.finishInProgressScheduledFunctions();
    {
      const jobs = await t.query(internal.scheduler.jobs);
      expect(jobs).toMatchObject([{ state: { kind: "pending" } }]);
    }

    vi.useFakeTimers();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();

    const jobs = await t.query(internal.scheduler.jobs);
    expect(jobs).toMatchObject([{ state: { kind: "pending" } }]);
    const result = await t.query(internal.scheduler.list);
    expect(result).toMatchObject([]);
  });
});
