import { defineComponent } from "convex/server";
import { v } from "convex/values";

export default defineComponent("notifier", {
  env: {
    GREETING: v.string(),
    API_KEY: v.optional(v.string()),
    ON_NOTIFY: v.function(),
    ADD: v.optional(v.function()),
  },
});
