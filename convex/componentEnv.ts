import { v } from "convex/values";
import { internalMutation } from "./_generated/server";

export const onNotify = internalMutation({
  args: { text: v.string() },
  handler: async (ctx, { text }) => {
    await ctx.db.insert("messages", { author: "notifier", body: text });
  },
});
