import { describe, expect, it } from "vitest";
import { connect } from "./helpers/mcp.js";

describe("tool descriptions", () => {
  it("every tool says what it is not for", async () => {
    const c = await connect({ env: {} });
    const { tools } = await c.client.listTools();
    for (const tool of tools) expect(tool.description, tool.name).toMatch(/(^|\. )Not /);
    await c.close();
  });
});
