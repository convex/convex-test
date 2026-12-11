import { expect, test } from "vitest";
import { convexTest } from "../index";
import schema from "./schema";

test("document ids are unique across convexTest instances", async () => {
  const insert = () =>
    convexTest(schema).run((ctx) =>
      ctx.db.insert("messages", { author: "sarah", body: "hello" }),
    );
  expect(await insert()).not.toEqual(await insert());
});
