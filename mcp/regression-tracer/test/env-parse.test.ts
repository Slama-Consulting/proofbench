import { describe, expect, it } from "vitest";
import { programBehindEnv } from "../src/bisect.js";

describe("programBehindEnv", () => {
  it("skips the options that take a value", () => {
    expect(programBehindEnv(["-u", "X", "bash", "-c", "id"])).toBe("bash");
    expect(programBehindEnv(["-C", "/tmp", "sh"])).toBe("sh");
    expect(programBehindEnv(["-iu", "X", "zsh"])).toBe("zsh");
    expect(programBehindEnv(["--unset", "X", "dash"])).toBe("dash");
    expect(programBehindEnv(["--chdir=/tmp", "CI=1", "node"])).toBe("node");
    expect(programBehindEnv(["--", "bash"])).toBe("bash");
  });

  it("refuses -S and --split-string, and says when there is no program", () => {
    expect(programBehindEnv(["-S", "bash -c id"])).toBeNull();
    expect(programBehindEnv(["--split-string=sh -c id"])).toBeNull();
    expect(programBehindEnv(["-iS", "bash -c id"])).toBeNull();
    expect(programBehindEnv(["CI=1"])).toBeUndefined();
  });
});
