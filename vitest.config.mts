import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Downlevel explicit resource management (`await using`) so tests work on
  // Node / edge-runtime V8 versions that don't execute it natively yet.
  esbuild: {
    target: "es2022",
  },
  test: {
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
    // Don't pick up tests from nested git worktrees (e.g. Claude Code's
    // `.claude/worktrees/*`), which contain full copies of the repo.
    exclude: [...configDefaults.exclude, ".claude/**", ".context/**"],
  },
});
