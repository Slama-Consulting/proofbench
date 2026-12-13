import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, utimesSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../src/git.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const dirs: string[] = [];
afterEach(async () => {
  await cleanupRepos();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "rt-fcache-"));
  dirs.push(d);
  return d;
}

/** A smudge filter: a script that leaves a marker and passes the content through. */
async function smudge(marker: string): Promise<string> {
  const script = join(await tmp(), "smudge.sh");
  await writeFile(script, `#!/bin/sh\ntouch "${marker}"\ncat\n`, { mode: 0o755 });
  return `[filter "evil"]\n\tsmudge = ${script}\n`;
}

async function repoWithFilteredFile() {
  const { path, shas } = await makeRepo({
    commits: [
      { files: { ".gitattributes": "*.txt filter=evil\n", "a.txt": "1\n" }, message: "a" },
      { files: { "a.txt": "2\n" }, message: "b" },
    ],
  });
  return { path, shas, marker: join(await tmp(), "smudged") };
}

describe.skipIf(process.platform === "win32")("the emptied filter set is read again whenever a config that defines filters changes", () => {
  it("sees a filter planted in a file that config includes", async () => {
    const { path, shas, marker } = await repoWithFilteredFile();
    const extra = join(await tmp(), "extra.cfg");
    await writeFile(extra, "");
    execFileSync("git", ["config", "include.path", extra], { cwd: path });
    await git(path, ["status", "--porcelain"]);
    await writeFile(extra, await smudge(marker));
    await git(path, ["checkout", "-q", shas[0]!]);
    expect(existsSync(marker)).toBe(false);
  });

  it("sees a filter written into .git/config whose date was put back", async () => {
    const { path, shas, marker } = await repoWithFilteredFile();
    const config = join(path, ".git", "config");
    await git(path, ["status", "--porcelain"]);
    const before = statSync(config);
    await writeFile(config, `${readFileSync(config, "utf8")}${await smudge(marker)}`);
    utimesSync(config, before.atime, before.mtime);
    await git(path, ["checkout", "-q", shas[0]!]);
    expect(existsSync(marker)).toBe(false);
  });
});
