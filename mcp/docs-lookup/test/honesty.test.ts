import { describe, expect, it } from "vitest";
import { fetchDocs } from "../src/docs.js";
import { Http } from "../src/http.js";
import { fakeFetch, tree, type Route } from "./helpers/fake.js";

const API = "https://api.github.com/repos/acme/widgets";
const RAW = "https://raw.githubusercontent.com/acme/widgets";
const GUIDE = "# Caching guide\n\n## Cache invalidation\n\nCall `invalidateCache()` to drop entries.\n";

const routes = (ref: string): Record<string, Route> => ({
  "https://registry.npmjs.org/widgets/latest": { version: "2.0.0", repository: { url: "git+https://github.com/acme/widgets.git" }, readme: "# widgets\n\nnpm readme.", license: "MIT" },
  [`${API}/git/trees/${ref}`]: tree([{ path: "README.md" }, { path: "docs/caching.md" }]),
  [`${RAW}/${ref}/README.md`]: "# Widgets\n\nA widget library.\n",
  [`${RAW}/${ref}/docs/caching.md`]: GUIDE,
});

const run = (r: Record<string, Route>, input: Parameters<typeof fetchDocs>[1]) => fetchDocs(new Http({ fetchFn: fakeFetch(r).fn }), input);

describe("docs_fetch says what it really served", () => {
  it("never marks the latest version exact when another version was requested", async () => {
    const r = await run(routes("v2.0.0"), { ecosystem: "npm", name: "widgets", version: "0.0.1", query: "cache invalidation" });
    expect(r.versionUsed).toBe("2.0.0");
    expect(r.versionMatch).toBe("latest_not_requested");
    expect(r.chunks.length).toBeGreaterThan(0);
    for (const c of r.chunks) expect(c.versionMatch).toBe("latest_not_requested");
    for (const s of r.sources) expect(s.versionMatch).toBe("latest_not_requested");
  });

  it("says in a field when no chunk matched the query", async () => {
    const r = await run(routes("v2.0.0"), { ecosystem: "npm", name: "widgets", query: "zzzzqqqq" });
    expect(r.queryMatched).toBe(false);
    const hit = await run(routes("v2.0.0"), { ecosystem: "npm", name: "widgets", query: "widget library" });
    expect(hit.queryMatched).toBe(true);
  });
});
