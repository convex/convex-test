/// <reference types="vite/client" />

import { anyApi, componentsGeneric } from "convex/server";
import { afterEach, expect, test, vi } from "vitest";
import { convexTest } from "../index";
import { internal } from "./_generated/api";
import schema from "./schema";
import counterDefinition from "./counter/component/convex.config";
import counterSchema from "./counter/component/schema";
import notifierDefinition from "./componentEnv/notifier/convex.config";
import notifierSchema from "./componentEnv/notifier/schema";

// Convex 1.52's `use()` only accepts definitions the Convex bundler stubbed,
// so give these the property it checks for the app's convex.config to load.
for (const [definition, name] of [
  [counterDefinition, "counter"],
  [notifierDefinition, "notifier"],
] as const) {
  Object.assign(definition, { componentDefinitionPath: name });
}

const counterModules = import.meta.glob("./counter/component/**/*.ts");
const notifierModules = import.meta.glob("./componentEnv/notifier/**/*.ts");
const components = componentsGeneric() as any;

afterEach(() => {
  vi.unstubAllEnvs();
});

function setup(env?: Record<string, unknown>) {
  const t = convexTest(schema);
  t.registerComponent("counter", counterSchema, counterModules);
  t.registerComponent("notifier", notifierSchema, notifierModules, { env });
  return t;
}

test("bindings come from the app's convex.config", async () => {
  vi.stubEnv("NOTIFIER_KEY", "secret");
  const t = setup();
  expect(await t.query(components.notifier.public.readEnv, {})).toEqual({
    GREETING: "Hello",
    API_KEY: "secret",
    ON_NOTIFY: "function://;componentEnv:onNotify",
    ADD: "function://counter;public:add",
  });
});

test("function bindings are handles the component can call", async () => {
  const t = setup();
  expect(
    await t.mutation(components.notifier.public.notify, { name: "Ada" }),
  ).toEqual("Hello, Ada");
  const messages = await t.run((ctx) => ctx.db.query("messages").collect());
  expect(messages).toMatchObject([{ author: "notifier", body: "Hello, Ada" }]);
  expect(
    await t.query(components.counter.public.count, { name: "Ada" }),
  ).toEqual(1);
});

test("the app's env var is read when the component reads it", async () => {
  const t = setup();
  expect(
    (await t.query(components.notifier.public.readEnv, {})).API_KEY,
  ).toBeUndefined();
  vi.stubEnv("NOTIFIER_KEY", "later");
  expect(
    (await t.query(components.notifier.public.readEnv, {})).API_KEY,
  ).toEqual("later");
});

test("registerComponent env replaces the bindings from convex.config", async () => {
  const t = setup({
    GREETING: "Hi",
    ON_NOTIFY: internal.componentEnv.onNotify,
  });
  expect(await t.query(components.notifier.public.readEnv, {})).toEqual({
    GREETING: "Hi",
    API_KEY: undefined,
    ON_NOTIFY: "function://;componentEnv:onNotify",
    ADD: undefined,
  });
});

test("bindings are checked against the component's declared env", async () => {
  await expect(
    setup({ ON_NOTIFY: internal.componentEnv.onNotify }).query(
      components.notifier.public.readEnv,
      {},
    ),
  ).rejects.toThrow(
    'Component notifier is missing required env var "GREETING"',
  );
  await expect(
    setup({
      GREETING: "Hi",
      ON_NOTIFY: anyApi.componentEnv.missing,
    }).query(components.notifier.public.readEnv, {}),
  ).rejects.toThrow("references componentEnv:missing, which doesn't exist");
  await expect(
    setup({
      GREETING: internal.componentEnv.onNotify,
      ON_NOTIFY: internal.componentEnv.onNotify,
    }).query(components.notifier.public.readEnv, {}),
  ).rejects.toThrow("can't be bound to a function reference");
});
