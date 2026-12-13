import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { git } from "../src/git.js";
import { createInvestigation } from "../src/investigation.js";
import { linkChange } from "../src/links.js";
import { resolveRepo } from "../src/repo.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupRepos();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function setup(remote: string) {
  const { path, shas } = await makeRepo({ commits: [{ files: { "a.txt": "x" }, message: "m" }] });
  await git(path, ["remote", "add", "origin", remote]);
  const dir = await mkdtemp(join(tmpdir(), "rt-glhost-"));
  dirs.push(dir);
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify({ repos: {} }));
  const inv = createInvestigation(dir);
  const repo = await resolveRepo(inv, path, undefined, configPath);
  return { inv, repo, sha: shas[0]!, configPath };
}

function router() {
  const calls: string[] = [];
  const fetchFn = (async (url: string | URL) => {
    calls.push(String(url));
    return new Response("[]", { status: 200 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe("GITLAB_HOST, as the plugin settings and setup.mjs give it", () => {
  it("makes a self-hosted GitLab remote a GitLab repository, and the token goes to that host only", async () => {
    vi.stubEnv("GITLAB_HOST", "gitlab.corp.example");
    const { inv, repo, sha, configPath } = await setup("https://gitlab.corp.example/g/p.git");
    expect(repo.forge).toBe("gitlab");
    const { fetchFn, calls } = router();
    await linkChange(inv, repo.repoId, sha, { env: { GITLAB_TOKEN: "t", GITLAB_HOST: "gitlab.corp.example" }, fetchFn, configPath, runGlab: async () => null });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((u) => u.startsWith("https://gitlab.corp.example/"))).toBe(true);
  });

  it("is ignored when it is not a bare host name", async () => {
    vi.stubEnv("GITLAB_HOST", "https://gitlab.corp.example/x");
    const { repo } = await setup("https://gitlab.corp.example/g/p.git");
    expect(repo.forge).toBe("unknown");
  });
});
