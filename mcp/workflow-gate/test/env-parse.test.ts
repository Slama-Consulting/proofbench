import { describe, expect, it } from "vitest";
import { resolveCommand } from "../src/exec.js";

const root = process.cwd();
const refused = (command: string[]) => () => resolveCommand(command, root, "linux");

describe("a shell behind env", () => {
  it("is found after options that take a value", () => {
    for (const command of [
      ["env", "-u", "X", "bash", "-c", "id"],
      ["env", "-C", "/tmp", "sh", "-c", "id"],
      ["env", "-iu", "X", "zsh", "-c", "id"],
      ["env", "--unset", "X", "dash", "-c", "id"],
      ["env", "--chdir=/tmp", "bash", "-c", "id"],
      ["env", "-P", "/bin", "sh"],
      ["env", "--", "bash", "-c", "id"],
    ]) {
      expect(refused(command), command.join(" ")).toThrow(/shell/);
    }
  });

  it("refuses -S and --split-string, which hide the program in one argument", () => {
    for (const command of [["env", "-S", "bash -c id"], ["env", "--split-string=sh -c id"], ["env", "-iS", "bash -c id"]]) {
      expect(refused(command), command.join(" ")).toThrow(/split|-S/);
    }
  });

  it("still accepts env with assignments in front of a real program", () => {
    expect(refused(["env", "-u", "HOME", "CI=1", process.execPath, "test.js"])).not.toThrow();
    expect(refused(["env", "-i", "PATH=/usr/bin", process.execPath, "test.js"])).not.toThrow();
  });
});
