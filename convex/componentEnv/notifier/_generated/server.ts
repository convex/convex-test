/* eslint-disable */
export {
  queryGeneric as query,
  mutationGeneric as mutation,
} from "convex/server";
export const env = (
  globalThis as unknown as {
    process: { env: Record<string, string | undefined> };
  }
).process.env;
