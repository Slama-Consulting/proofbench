import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30000,
    // The developer's own audit log and stop file stay out of the tests; a test that needs them stubs them.
    env: { PROOFBENCH_AUDIT_FILE: join(tmpdir(), "proofbench-tests", "audit.log"), PROOFBENCH_STOP_FILE: join(tmpdir(), "proofbench-tests", "no-STOP") },
  },
});
