/// <reference types="vite/client" />

import { createLocalJWKSet, jwtVerify } from "jose";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { createFunctionHandle, defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  convexTest,
  defineTestApp,
  type TestConvex,
  type TestConvexForDataModelAndIdentity,
  type TestConvexRoot,
  type TestConvexSnapshot,
} from "../index";
import { api, components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import counterSchema from "./counter/component/schema";
import counterTest from "./counter/test";
import { getSnapshotTs } from "./getSnapshotTs";
import schema from "./schema";

const counterModules = import.meta.glob("./counter/component/**/*.ts");

afterEach(() => {
  vi.useRealTimers();
});

describe("snapshot() and fork()", () => {
  test("forks are isolated from each other and from subsequent mutations on the base instance", async () => {
    const base = convexTest(schema);
    const id1 = await base.run((ctx) =>
      ctx.db.insert("messages", { author: "alice", body: "first" }),
    );
    const id2 = await base.run((ctx) =>
      ctx.db.insert("messages", { author: "bob", body: "second" }),
    );

    const snap = base.snapshot();
    const asSnap: TestConvexSnapshot<DataModel> = snap;
    void asSnap;

    // Mutate the original instance after snapshotting.
    await base.run(async (ctx) => {
      await ctx.db.patch(id1, { body: "mutated-in-base" });
      await ctx.db.delete(id2);
      await ctx.db.insert("messages", { author: "base", body: "post-snap" });
    });

    const forkA = snap.fork();
    const forkB = snap.fork();
    expectTypeOf(forkA).toEqualTypeOf(base);
    const asRoot: TestConvexRoot<DataModel> = forkA;
    const asLegacy: TestConvexForDataModelAndIdentity<DataModel> = forkA;
    void asRoot;
    void asLegacy;

    // Mutate forkA across insert, patch, and delete.
    await forkA.run(async (ctx) => {
      await ctx.db.patch(id1, { body: "mutated-in-forkA" });
      await ctx.db.delete(id2);
      await ctx.db.insert("messages", { author: "forkA", body: "new-in-A" });
    });

    const listBodies = (t: TestConvex<typeof schema>) =>
      t.query(async (ctx) =>
        (await ctx.db.query("messages").collect()).map((m) => ({
          author: m.author,
          body: m.body,
        })),
      );

    expect(await listBodies(base)).toEqual([
      { author: "alice", body: "mutated-in-base" },
      { author: "base", body: "post-snap" },
    ]);
    expect(await listBodies(forkA)).toEqual([
      { author: "alice", body: "mutated-in-forkA" },
      { author: "forkA", body: "new-in-A" },
    ]);
    expect(await listBodies(forkB)).toEqual([
      { author: "alice", body: "first" },
      { author: "bob", body: "second" },
    ]);

    // Subsequent forks still match the original snapshot.
    const forkC = snap.fork();
    expect(await listBodies(forkC)).toEqual([
      { author: "alice", body: "first" },
      { author: "bob", body: "second" },
    ]);
  });

  test("preserves ID counters and creation times without collisions", async () => {
    vi.useFakeTimers({ now: 1_750_000_000_000 });
    const base = convexTest(schema);
    const seedId1 = await base.run((ctx) =>
      ctx.db.insert("messages", { author: "seed", body: "1" }),
    );
    const seedId2 = await base.run((ctx) =>
      ctx.db.insert("messages", { author: "seed", body: "2" }),
    );
    const seedDoc2 = await base.query((ctx) => ctx.db.get(seedId2));

    const snap = base.snapshot();

    // Advance base's ID counter after snapshot.
    await base.run((ctx) =>
      ctx.db.insert("messages", { author: "base", body: "3" }),
    );

    const forkA = snap.fork();
    const forkB = snap.fork();

    const forkAId1 = await forkA.run((ctx) =>
      ctx.db.insert("messages", { author: "A", body: "a1" }),
    );
    const forkAId2 = await forkA.run((ctx) =>
      ctx.db.insert("messages", { author: "A", body: "a2" }),
    );
    const forkBId1 = await forkB.run((ctx) =>
      ctx.db.insert("messages", { author: "B", body: "b1" }),
    );

    // Fork IDs never collide with snapshotted IDs.
    expect(forkAId1).not.toBe(seedId1);
    expect(forkAId1).not.toBe(seedId2);
    expect(forkAId2).not.toBe(forkAId1);
    // ForkB starts from the exact same snapshot counter, unaffected by forkA or base.
    expect(forkBId1).toBe(forkAId1);

    // Creation time stays strictly monotonic even with a frozen clock.
    const forkADoc1 = await forkA.query((ctx) => ctx.db.get(forkAId1));
    const forkADoc2 = await forkA.query((ctx) => ctx.db.get(forkAId2));
    expect(forkADoc1!._creationTime).toBeGreaterThan(seedDoc2!._creationTime);
    expect(forkADoc2!._creationTime).toBeGreaterThan(forkADoc1!._creationTime);
  });

  test("isolates _storage files across base, snapshot, and forks", async () => {
    const base = convexTest(schema);
    const originalBytes = new Uint8Array([1, 2, 3, 4]).buffer;
    const seedStorageId = await base.action(internal.storage.actionStoreBlob, {
      bytes: originalBytes,
    });
    const typedStorageId = await base.run((ctx) =>
      ctx.storage.store(new Blob(["hello snapshot"], { type: "text/plain" })),
    );

    const snap = base.snapshot();

    // Mutate storage on base after snapshot.
    await base.action(internal.storage.actionDeleteBlob, {
      id: seedStorageId,
    });
    const baseOnlyId = await base.run((ctx) =>
      ctx.storage.store(new Blob(["base only"])),
    );

    const forkA = snap.fork();
    const forkB = snap.fork();

    // Neither fork sees the file stored on base after snapshot().
    expect(
      await forkA.action(
        async (ctx) => (await ctx.storage.get(baseOnlyId))?.text() ?? null,
      ),
    ).toBeNull();

    // Mutate storage in forkA: delete one seeded blob, add a new one.
    await forkA.mutation(internal.storage.mutationDeleteBlob, {
      id: typedStorageId,
    });
    const forkAOnlyId = await forkA.run((ctx) =>
      ctx.storage.store(new Blob(["fork A only"])),
    );

    // forkA sees its changes.
    expect(
      await forkA.action(internal.storage.actionGetBlob, {
        id: seedStorageId,
      }),
    ).toEqual(originalBytes);
    expect(
      await forkA.action(
        async (ctx) => (await ctx.storage.get(typedStorageId))?.text() ?? null,
      ),
    ).toBeNull();
    expect(
      await forkA.action(async (ctx) =>
        (await ctx.storage.get(forkAOnlyId))?.text(),
      ),
    ).toBe("fork A only");

    // forkB still has both original files untouched and sees neither base's nor forkA's writes.
    expect(
      await forkB.action(internal.storage.actionGetBlob, {
        id: seedStorageId,
      }),
    ).toEqual(originalBytes);
    const blobInB = await forkB.action(async (ctx) => {
      const blob = await ctx.storage.get(typedStorageId);
      return blob ? { text: await blob.text(), type: blob.type } : null;
    });
    expect(blobInB).toEqual({ text: "hello snapshot", type: "text/plain" });
    expect(
      await forkB.action(
        async (ctx) => (await ctx.storage.get(forkAOnlyId))?.text() ?? null,
      ),
    ).toBeNull();
    expect(
      await forkB.action(
        async (ctx) => (await ctx.storage.get(baseOnlyId))?.text() ?? null,
      ),
    ).toBeNull();
  });

  test("preserves indexes, search indexes, vector indexes, and schema validation", async () => {
    const base = convexTest(schema);
    const aliceId = await base.run((ctx) =>
      ctx.db.insert("messages", {
        author: "alice",
        body: "convex snapshot isolation",
        score: 10,
        embedding: [1, 0, 0],
      }),
    );
    await base.run((ctx) =>
      ctx.db.insert("messages", {
        author: "bob",
        body: "convex search query",
        score: 20,
        embedding: [0, 1, 0],
      }),
    );

    const snap = base.snapshot();
    const forkA = snap.fork();
    const forkB = snap.fork();

    await forkA.run(async (ctx) => {
      await ctx.db.patch(aliceId, {
        body: "updated forkA text",
        score: 99,
        embedding: [0, 0, 1],
      });
      await ctx.db.insert("messages", {
        author: "alice",
        body: "extra snapshot document",
        score: 50,
        embedding: [1, 0, 0],
      });
    });

    // Regular index
    const indexInA = await forkA.query((ctx) =>
      ctx.db
        .query("messages")
        .withIndex("author_score", (q) => q.eq("author", "alice"))
        .collect(),
    );
    const indexInB = await forkB.query((ctx) =>
      ctx.db
        .query("messages")
        .withIndex("author_score", (q) => q.eq("author", "alice"))
        .collect(),
    );
    expect(indexInA.map((m) => m.score)).toEqual([50, 99]);
    expect(indexInB.map((m) => m.score)).toEqual([10]);

    // Search index
    const searchInA = await forkA.query((ctx) =>
      ctx.db
        .query("messages")
        .withSearchIndex("body", (q) =>
          q.search("body", "snapshot").eq("author", "alice"),
        )
        .collect(),
    );
    const searchInB = await forkB.query((ctx) =>
      ctx.db
        .query("messages")
        .withSearchIndex("body", (q) =>
          q.search("body", "snapshot").eq("author", "alice"),
        )
        .collect(),
    );
    expect(searchInA.map((m) => m.body)).toEqual(["extra snapshot document"]);
    expect(searchInB.map((m) => m.body)).toEqual(["convex snapshot isolation"]);

    // Vector index
    const vectorInA = await forkA.action((ctx) =>
      ctx.vectorSearch("messages", "embedding", {
        vector: [0, 0, 1],
        limit: 1,
      }),
    );
    const vectorInB = await forkB.action((ctx) =>
      ctx.vectorSearch("messages", "embedding", {
        vector: [1, 0, 0],
        limit: 1,
      }),
    );
    expect(vectorInA[0]._id).toBe(aliceId);
    expect(vectorInB[0]._id).toBe(aliceId);

    // Schema validation stays enforced in forks.
    await expect(
      forkB.run((ctx) =>
        ctx.db.insert("messages", { author: 123 as any, body: "bad" }),
      ),
    ).rejects.toThrow("Validator error");
  });

  test("preserves schemaValidation: false across forks", async () => {
    const unvalidatedSchema = defineSchema(
      { items: defineTable({ count: v.number() }) },
      { schemaValidation: false },
    );
    const base = convexTest(unvalidatedSchema);
    const snap = base.snapshot();
    const fork = snap.fork();
    const id = await fork.run((ctx) =>
      ctx.db.insert("items", { count: "not-a-number" as any }),
    );
    expect(await fork.query((ctx) => ctx.db.get(id))).toMatchObject({
      count: "not-a-number",
    });
  });

  test("isolates registered components, component data, and function handles", async () => {
    const base = convexTest(schema);
    base.registerComponent("counter", counterSchema, counterModules);
    base.registerComponent("counter2", counterSchema, counterModules);

    await base.mutation(components.counter.public.add, {
      name: "beans",
      count: 10,
    });
    await base.mutation(components.counter2.public.add, {
      name: "beans",
      count: 20,
    });
    const handle = await base.query(internal.component.getFunctionHandle);
    await base.run((ctx) => ctx.db.insert("functionHandles", { handle }));

    const snap = base.snapshot();

    // Registering a new component or mutating existing ones on base after
    // snapshot does not affect the snapshot.
    base.registerComponent("counter3", counterSchema, counterModules);
    await base.mutation(components.counter.public.add, {
      name: "beans",
      count: 100,
    });

    const forkA = snap.fork();
    const forkB = snap.fork();

    // Mutate counter in forkA via direct call and via snapshotted function handle.
    await forkA.mutation(components.counter.public.add, {
      name: "beans",
      count: 5,
    });
    const savedHandles = await forkA.query((ctx) =>
      ctx.db.query("functionHandles").collect(),
    );
    await forkA.mutation(internal.component.callHandle, {
      handle: savedHandles[0].handle,
    });
    // Register an extra component only in forkA.
    const extraApi = forkA.registerComponent<typeof components.counter>(
      "extraCounter",
      counterSchema,
      counterModules,
    );
    await forkA.mutation(extraApi.public.add, { name: "beans", count: 7 });

    // forkA reflects its own changes (10 seeded + 5 + 3 from callHandle = 18).
    expect(
      await forkA.query(components.counter.public.count, { name: "beans" }),
    ).toBe(18);
    expect(
      await forkA.query(components.counter2.public.count, { name: "beans" }),
    ).toBe(20);
    expect(await forkA.query(extraApi.public.count, { name: "beans" })).toBe(7);

    // forkB is completely isolated from both base and forkA.
    expect(
      await forkB.query(components.counter.public.count, { name: "beans" }),
    ).toBe(10);
    expect(
      await forkB.query(components.counter2.public.count, { name: "beans" }),
    ).toBe(20);
    await expect(
      forkB.query(extraApi.public.count, { name: "beans" }),
    ).rejects.toThrow('Component "extraCounter" is not registered');
  });

  test("isolates component _storage files across forks", async () => {
    const base = convexTest(schema);
    base.registerComponent("files", schema, import.meta.glob("./**/*.*s"));
    const componentStorage = (components as any).files.storage;

    const bytes = new Uint8Array([9, 8, 7]).buffer;
    const storageId = await base.action(componentStorage.actionStoreBlob, {
      bytes,
    });
    const snap = base.snapshot();

    const forkA = snap.fork();
    const forkB = snap.fork();

    await forkA.action(componentStorage.actionDeleteBlob, { id: storageId });
    expect(
      await forkA.action(componentStorage.actionGetBlob, { id: storageId }),
    ).toBeNull();
    expect(
      await forkB.action(componentStorage.actionGetBlob, { id: storageId }),
    ).toEqual(bytes);
  });

  test("isolates nested objects, arrays, bigints, ArrayBuffers, schemaless instances, and HTTP actions", async () => {
    const richSchema = defineSchema({
      records: defineTable({
        payload: v.bytes(),
        nested: v.object({ tags: v.array(v.string()), count: v.int64() }),
      }),
    });
    const base = convexTest(richSchema);
    const id = await base.run((ctx) =>
      ctx.db.insert("records", {
        payload: new Uint8Array([1, 2, 3]).buffer,
        nested: { tags: ["a", "b"], count: 42n },
      }),
    );
    const snap = base.snapshot();

    const forkA = snap.fork();
    const forkB = snap.fork();

    // Mutating values returned from forkA and patching forkA cannot mutate snap or forkB.
    const docA = await forkA.query((ctx) => ctx.db.get(id));
    new Uint8Array(docA!.payload)[0] = 99;
    docA!.nested.tags.push("mutated");
    await forkA.run((ctx) =>
      ctx.db.patch(id, {
        payload: new Uint8Array([9, 9, 9]).buffer,
        nested: { tags: ["only-A"], count: 100n },
      }),
    );

    const docB = await forkB.query((ctx) => ctx.db.get(id));
    expect(Array.from(new Uint8Array(docB!.payload))).toEqual([1, 2, 3]);
    expect(docB!.nested).toEqual({ tags: ["a", "b"], count: 42n });

    // Schemaless convexTest() works with snapshot() and fork().
    const schemaless = convexTest();
    const sId = await schemaless.run((ctx) =>
      ctx.db.insert("adhoc", { value: "initial" }),
    );
    const sSnap = schemaless.snapshot();
    const sForkA = sSnap.fork();
    const sForkB = sSnap.fork();
    await sForkA.run((ctx) => ctx.db.patch(sId, { value: "changed" }));
    expect(await sForkB.query((ctx) => ctx.db.get(sId))).toMatchObject({
      value: "initial",
    });

    // HTTP actions run against each fork's isolated state.
    const httpBase = convexTest(schema);
    await httpBase.run((ctx) =>
      ctx.db.insert("messages", { author: "http", body: "seeded-http" }),
    );
    const httpSnap = httpBase.snapshot();
    const httpForkA = httpSnap.fork();
    const httpForkB = httpSnap.fork();
    await httpForkA.run(async (ctx) => {
      const existing = await ctx.db.query("messages").first();
      await ctx.db.patch(existing!._id, { body: "forkA-http" });
    });
    const resA = await httpForkA.fetch("/readQuery", { method: "POST" });
    const resB = await httpForkB.fetch("/readQuery", { method: "POST" });
    expect((await resA.json()).body).toBe("forkA-http");
    expect((await resB.json()).body).toBe("seeded-http");
  });

  test("supports repeated forks, nested snapshots, and concurrent execution", async () => {
    const base = convexTest(schema);
    await base.run(async (ctx) => {
      for (let i = 0; i < 20; i++) {
        await ctx.db.insert("messages", {
          author: `author-${i}`,
          body: `seed-${i}`,
        });
      }
    });

    const snap1 = base.snapshot();

    // Fork 20 times in parallel and mutate each independently.
    const results = await Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        const fork = snap1.fork();
        try {
          await fork.mutation(api.messages.send, {
            author: `worker-${index}`,
            body: `fork-${index}`,
          });
          const messages = await fork.query(api.messages.list);
          return {
            count: messages.length,
            lastBody: messages[messages.length - 1].body,
          };
        } finally {
          await fork.dispose();
        }
      }),
    );

    for (let i = 0; i < results.length; i++) {
      expect(results[i]).toEqual({ count: 21, lastBody: `fork-${i}` });
    }

    // Nested snapshot: base -> snap1 -> fork1 -> snap2 -> fork2.
    const fork1 = snap1.fork();
    await fork1.mutation(api.messages.send, {
      author: "nested",
      body: "level-2",
    });
    const snap2 = fork1.snapshot();
    await fork1.mutation(api.messages.send, {
      author: "nested",
      body: "after-snap2",
    });

    const fork2 = snap2.fork();
    expect((await fork2.query(api.messages.list)).length).toBe(21);
    expect((await fork1.query(api.messages.list)).length).toBe(22);
    expect((await snap1.fork().query(api.messages.list)).length).toBe(20);
  });

  test("forks start unauthenticated with default request metadata", async () => {
    const base = convexTest(schema);
    await base
      .withIdentity({ name: "SeedAdmin" })
      .withRequestMetadata({ ip: "10.0.0.1", userAgent: "SeedAgent" })
      .mutation(api.messages.send, { author: "admin", body: "seeded" });

    const snap = base.snapshot();
    const fork = snap.fork();

    expect(await fork.query((ctx) => ctx.auth.getUserIdentity())).toBeNull();
    expect(await fork.mutation((ctx) => ctx.meta.getRequestMetadata())).toEqual(
      {
        ip: null,
        userAgent: null,
        requestId: expect.any(String),
        scheduledFunctionId: null,
        authToken: null,
      },
    );

    // Using withIdentity on one fork does not affect another fork.
    const asAlice = fork.withIdentity({ name: "Alice" });
    expect(
      (await asAlice.query((ctx) => ctx.auth.getUserIdentity()))?.name,
    ).toBe("Alice");
    expect(
      await snap.fork().query((ctx) => ctx.auth.getUserIdentity()),
    ).toBeNull();
  });

  test("preserves transactionLimits, commit timestamps, and deployment JWT keys", async () => {
    vi.useFakeTimers({ now: 1_750_000_000_000 });
    const base = convexTest({
      schema,
      transactionLimits: { documentsWritten: 1 },
    });

    const seedCommitTs = (await base.mutation(async (ctx) => {
      await ctx.db.insert("messages", { author: "seed", body: "one" });
      return ctx.db.vars.commitTs;
    })) as unknown as bigint;
    const seedToken = await base.mutation(api.signJwt.sign, {
      claims: { sub: "user-1", aud: "my-app" },
      expiresInSeconds: 60,
    });
    const seedSnapshotTs = await base.query(async () => getSnapshotTs());
    expect(seedSnapshotTs).toBeGreaterThan(seedCommitTs);

    const snap = base.snapshot();
    const forkA = snap.fork();
    const forkB = snap.fork();

    // transactionLimits carry over into forks.
    await expect(
      forkA.mutation(async (ctx) => {
        await ctx.db.insert("messages", { author: "a", body: "1" });
        await ctx.db.insert("messages", { author: "a", body: "2" });
      }),
    ).rejects.toThrow("Wrote too many documents");

    // getSnapshotTs and commitTs advance monotonically and independently per fork.
    expect(await forkA.query(async () => getSnapshotTs())).toBe(seedSnapshotTs);
    expect(await forkB.query(async () => getSnapshotTs())).toBe(seedSnapshotTs);

    const commitA = (await forkA.mutation(
      async (ctx) => ctx.db.vars.commitTs,
    )) as unknown as bigint;
    expect(commitA).toBeGreaterThan(seedSnapshotTs);
    expect(await forkB.query(async () => getSnapshotTs())).toBe(seedSnapshotTs);

    // Tokens signed before snapshot verify against fork.jwks().
    const verified = await jwtVerify(
      seedToken,
      createLocalJWKSet(await forkB.jwks()),
      { audience: "my-app" },
    );
    expect(verified.payload.sub).toBe("user-1");

    // When no key was generated before snapshot, each fork gets its own key.
    const baseNoKey = convexTest(schema);
    const snapNoKey = baseNoKey.snapshot();
    const fork1 = snapNoKey.fork();
    const fork2 = snapNoKey.fork();
    const tok1 = await fork1.mutation(api.signJwt.sign, {
      claims: { aud: "app" },
      expiresInSeconds: 60,
    });
    await expect(
      jwtVerify(tok1, createLocalJWKSet(await fork2.jwks())),
    ).rejects.toThrow();
  });

  test("works with defineTestApp including configured components", async () => {
    const appSchema = defineSchema({
      items: defineTable({ label: v.string() }),
    });
    const app = defineTestApp({
      schema: appSchema,
      components: { counter: counterTest },
    });
    const { api: appApi, createTest } = app.defineModules({
      items: {
        add: app.mutation({
          args: { label: v.string() },
          returns: v.id("items"),
          handler: async (ctx, { label }) => {
            await ctx.runMutation(app.components.counter.public.add, {
              name: label,
              count: 1,
            });
            return await ctx.db.insert("items", { label });
          },
        }),
        list: app.query({
          args: {},
          returns: v.array(v.string()),
          handler: async (ctx) =>
            (await ctx.db.query("items").collect()).map((i) => i.label),
        }),
      },
    });

    const base = createTest();
    await base.mutation(appApi.items.add, { label: "seed" });
    const snap = base.snapshot();

    const forkA = snap.fork();
    const forkB = snap.fork();

    await forkA.mutation(appApi.items.add, { label: "forkA" });
    expect(await forkA.query(appApi.items.list)).toEqual(["seed", "forkA"]);
    expect(await forkB.query(appApi.items.list)).toEqual(["seed"]);
    expect(
      await forkB.query(app.components.counter.public.count, { name: "seed" }),
    ).toBe(1);
    expect(
      await forkB.query(app.components.counter.public.count, { name: "forkA" }),
    ).toBe(0);
  });

  test("disposing base or a fork does not corrupt the snapshot or sibling forks", async () => {
    const base = convexTest(schema);
    base.registerComponent("counter", counterSchema, counterModules);
    await base.run((ctx) =>
      ctx.db.insert("messages", { author: "alice", body: "persisted" }),
    );
    const storageId = await base.run((ctx) =>
      ctx.storage.store(new Blob(["kept"], { type: "text/plain" })),
    );
    await base.mutation(components.counter.public.add, {
      name: "beans",
      count: 42,
    });

    const snap = base.snapshot();
    await base.dispose();

    const forkA = snap.fork();
    await forkA.run((ctx) =>
      ctx.db.insert("messages", { author: "forkA", body: "temp" }),
    );
    await forkA.dispose();

    const forkB = snap.fork();
    expect(await forkB.query(api.messages.list)).toMatchObject([
      { author: "alice", body: "persisted" },
    ]);
    expect(
      await forkB.action(async (ctx) =>
        (await ctx.storage.get(storageId))?.text(),
      ),
    ).toBe("kept");
    expect(
      await forkB.query(components.counter.public.count, { name: "beans" }),
    ).toBe(42);
  });

  test("fail-closed: refuses snapshot when disposed, in a transaction, or with pending/in-progress scheduled functions", async () => {
    // 1. After dispose
    const disposed = convexTest(schema);
    await disposed.dispose();
    expect(() => disposed.snapshot()).toThrow(
      "convex-test instance has been disposed",
    );

    // 2. Inside an active transaction (query, mutation, run)
    const txBase = convexTest(schema);
    await expect(
      txBase.mutation(async () => {
        txBase.snapshot();
      }),
    ).rejects.toThrow(/transaction is in progress/);
    await expect(
      txBase.query(async () => {
        txBase.snapshot();
      }),
    ).rejects.toThrow(/transaction is in progress/);
    await expect(
      txBase.run(async () => {
        txBase.snapshot();
      }),
    ).rejects.toThrow(/transaction is in progress/);

    // Also catches an active transaction when snapshot() is called from outside.
    let txStarted!: () => void;
    let releaseTx!: () => void;
    const txStartedPromise = new Promise<void>((r) => {
      txStarted = r;
    });
    const txGate = new Promise<void>((r) => {
      releaseTx = r;
    });
    const runningTx = txBase.mutation(async () => {
      txStarted();
      await txGate;
    });
    await txStartedPromise;
    expect(() => txBase.snapshot()).toThrow(/transaction is in progress/);
    releaseTx();
    await runningTx;
    expect(() => txBase.snapshot()).not.toThrow();

    // 3. Pending scheduled function in root
    vi.useFakeTimers();
    const withPending = convexTest(schema);
    const jobId = await withPending.mutation(
      api.scheduler.mutationSchedulingAction,
      { delayMs: 1000, body: "pending" },
    );
    expect(() => withPending.snapshot()).toThrow(
      /scheduled functions are pending/,
    );

    // After canceling the pending job, snapshot() succeeds and preserves the canceled record.
    await withPending.mutation(api.scheduler.cancel, { id: jobId });
    const snapAfterCancel = withPending.snapshot();
    const forkAfterCancel = snapAfterCancel.fork();
    expect(await forkAfterCancel.query(internal.scheduler.jobs)).toMatchObject([
      { _id: jobId, state: { kind: "canceled" } },
    ]);

    // 4. Pending scheduled function inside a registered component
    const withComponentPending = convexTest(schema);
    withComponentPending.registerComponent(
      "counter",
      counterSchema,
      counterModules,
    );
    await withComponentPending.mutation(internal.component.schedule);
    expect(() => withComponentPending.snapshot()).toThrow(
      /scheduled functions are pending/,
    );
    await withComponentPending.finishAllScheduledFunctions(vi.runAllTimers);
    expect(() => withComponentPending.snapshot()).not.toThrow();

    // 5. Rolled-back scheduled function does NOT block snapshot()
    const withRolledBack = convexTest(schema);
    await expect(
      withRolledBack.mutation(async (ctx) => {
        await ctx.scheduler.runAfter(1000, api.scheduler.add, {
          body: "rolled-back",
          author: "AI",
        });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(() => withRolledBack.snapshot()).not.toThrow();

    // 6. In-progress scheduled function blocks snapshot()
    let notifyStarted!: () => void;
    let releaseWork!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const workGate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });
    const withInFlight = convexTest(schema, {
      ...import.meta.glob("./**/*.*s"),
      "./scheduler.ts": async () => {
        notifyStarted();
        await workGate;
        return await import("./scheduler");
      },
    });
    await withInFlight.mutation((ctx) =>
      ctx.scheduler.runAfter(0, api.scheduler.add, {
        body: "in-flight",
        author: "AI",
      }),
    );
    vi.runAllTimers();
    await started;
    expect(() => withInFlight.snapshot()).toThrow(
      /scheduled functions are in progress/,
    );
    releaseWork();
    await withInFlight.finishInProgressScheduledFunctions();
    expect(() => withInFlight.snapshot()).not.toThrow();
  });

  test("forked instances can schedule and drain their own scheduled functions independently", async () => {
    vi.useFakeTimers();
    const base = convexTest(schema);
    await base.mutation(api.messages.send, { author: "seed", body: "hello" });
    const snap = base.snapshot();

    const forkA = snap.fork();
    const forkB = snap.fork();

    await forkA.mutation(api.scheduler.mutationSchedulingAction, {
      delayMs: 100,
      body: "from-forkA",
    });

    await forkA.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await forkA.query(internal.scheduler.list)).toMatchObject([
      { author: "seed", body: "hello" },
      { author: "AI", body: "from-forkA" },
    ]);
    expect(await forkB.query(internal.scheduler.list)).toMatchObject([
      { author: "seed", body: "hello" },
    ]);
  });

  test("preserves function handles and nested components created before snapshot", async () => {
    const appSchema = defineSchema({});
    const parent = defineTestApp({
      schema: counterTest.schema,
      components: { nested: counterTest },
    });
    const forward = parent.mutation({
      args: { name: v.string(), count: v.number() },
      returns: v.number(),
      handler: async (ctx, args) => {
        await ctx.runMutation(parent.components.nested.public.add, args);
        return await ctx.runQuery(parent.components.nested.public.count, {
          name: args.name,
        });
      },
    });
    const app = defineTestApp({ schema: appSchema });
    const t = app.defineModules({}).createTest();
    t.registerComponent("parent", counterTest.schema, {
      ...counterTest.modules,
      "./component/nested.ts": async () => ({ forward }),
    });
    counterTest.register(t, "parent/nested");

    const handle = await t.run(async () =>
      createFunctionHandle((components as any).parent.nested.forward),
    );
    expect(handle).toBe("function://parent;nested:forward");

    await t.mutation((components as any).parent.nested.forward, {
      name: "beans",
      count: 5,
    });
    const snap = t.snapshot();
    const forkA = snap.fork();
    const forkB = snap.fork();

    expect(
      await forkA.mutation((components as any).parent.nested.forward, {
        name: "beans",
        count: 3,
      }),
    ).toBe(8);
    expect(
      await forkB.mutation((components as any).parent.nested.forward, {
        name: "beans",
        count: 1,
      }),
    ).toBe(6);
  });
});
