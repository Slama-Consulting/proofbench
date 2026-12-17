import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30000,
    // The developer's own GitLab, config, audit log and stop file must not change what the tests see or touch; a test
    // that needs one stubs it.
    env: {
      GITLAB_HOST: "",
      PROOFBENCH_AUDIT_FILE: join(tmpdir(), "proofbench-tests", "audit.log"),
      PROOFBENCH_STOP_FILE: join(tmpdir(), "proofbench-tests", "no-STOP"),
      PROOFBENCH_CONFIG_FILE: join(tmpdir(), "proofbench-tests", "no-config.json"),
      // The bisect tests keep their check scripts in the system /tmp, which the sandbox replaces with its own: they
      // test the bisect, not the sandbox. sandbox-default.test.ts clears this to test the default.
      PROOFBENCH_SANDBOX: "0",
    },
  },
});
