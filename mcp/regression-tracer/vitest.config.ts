import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30000,
    // The developer's own GitLab must not change what the tests see; a test that needs it stubs it.
    env: { GITLAB_HOST: "" },
  },
});
