import { configDefaults, defineConfig } from "vitest/config";

// .claude/worktrees/<slug> holds full scratch checkouts of this repo (one per
// in-flight branch); without this every worktree's tests are collected too.
const exclude = [...configDefaults.exclude, "**/.claude/**"];

export default defineConfig({
  test: {
    setupFiles: ["./tests/setup.ts"],
    exclude,
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["tests/unit/**/*.test.ts"], exclude },
      },
      {
        // The DB suites share one `charon_test` database, and the notification
        // engine suites evaluate every enabled rule over every endpoint — files
        // running in parallel see each other's rows. One file at a time.
        extends: true,
        test: { name: "integration", include: ["tests/integration/**/*.test.ts"], exclude, fileParallelism: false },
      },
    ],
  },
});
