import { defineApp } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import counter from "./counter/component/convex.config.js";
import notifier from "./componentEnv/notifier/convex.config.js";

const app = defineApp({ env: { NOTIFIER_KEY: v.optional(v.string()) } });
const counterComponent = app.use(counter);
app.use(counter, { name: "counter2" });
app.use(notifier, {
  env: {
    GREETING: "Hello",
    API_KEY: app.env.NOTIFIER_KEY,
    ON_NOTIFY: internal.componentEnv.onNotify,
    ADD: counterComponent.exports.public.add,
  },
});

export default app;
