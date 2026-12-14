import { describe, expect, it } from "vitest";
import { namesFirstBad } from "../src/bisect.js";

const SHA = "55462e95b72bd693536c734b60df0208faee6536";
const OTHER = "6b76c96ad46e47afaf8b1de91985afb969d87016";
const show = `commit ${SHA}\nAuthor: a <a@b>\nDate:   Mon Dec 14 01:33:46 2026 +0100\n\n    c2\n\n f | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n`;

describe("the end of a bisect, as each git version words it", () => {
  it("git 2.34: `<sha> is the first bad commit`", () => {
    expect(namesFirstBad(`${SHA} is the first bad commit\n${show}`, SHA)).toBe(true);
  });

  it("git 2.56: `<sha> is the first 'bad' commit`", () => {
    expect(namesFirstBad(`${SHA} is the first 'bad' commit\n${show}`, SHA)).toBe(true);
  });

  it("Windows line ends are read too", () => {
    expect(namesFirstBad(`${SHA} is the first 'bad' commit\r\n${show.replace(/\n/g, "\r\n")}`, SHA)).toBe(true);
  });

  it("another commit, or the sentence inside a commit message, confirms nothing", () => {
    expect(namesFirstBad(`${OTHER} is the first 'bad' commit\n${show}`, SHA)).toBe(false);
    const forged = `${OTHER} is the first bad commit\ncommit ${OTHER}\n\n    ${SHA} is the first bad commit\n`;
    expect(namesFirstBad(forged, SHA)).toBe(false);
  });
});
