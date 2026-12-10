import { v } from "convex/values";
import { env, mutation, query } from "./_generated/server";

export const readEnv = query({
  args: {},
  handler: async () => ({
    GREETING: env.GREETING,
    API_KEY: env.API_KEY,
    ON_NOTIFY: env.ON_NOTIFY,
    ADD: env.ADD,
  }),
});

export const notify = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const text = `${env.GREETING}, ${name}`;
    await ctx.runMutation(env.ON_NOTIFY as any, { text });
    if (env.ADD !== undefined) {
      await ctx.runMutation(env.ADD as any, { name, count: 1 });
    }
    return text;
  },
});
