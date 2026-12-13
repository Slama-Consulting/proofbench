// Pure helpers of setup.mjs, kept apart so that they can be tested.
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

export const VALUE_OPTIONS = ["project", "scope", "home", "jira-url", "gitlab-host", "jadx"];

/** The client name: the first argument that is neither an option nor an option's value. */
export function findClient(argv) {
  return argv.find((a, i) => !a.startsWith("--") && !(i > 0 && VALUE_OPTIONS.includes(argv[i - 1].replace(/^--/, "")) && argv[i - 1].startsWith("--")));
}

/** Characters cmd.exe interprets, which a Jira URL never needs. */
const SHELL_CHARS = /[&|<>^%"!\s]/;
/** What double quotes do not protect on a cmd.exe command line. */
const UNQUOTABLE = /["%!\r\n]/;

export const validators = {
  JIRA_BASE_URL(v) {
    if (SHELL_CHARS.test(v)) return "must not contain spaces or any of & | < > ^ % \" !";
    let u;
    try { u = new URL(v); } catch { return "not a URL"; }
    if (u.protocol !== "https:") return "must start with https://";
    if (u.username || u.password) return "must not contain credentials";
    if (u.search || u.hash || v.includes("?") || v.includes("#")) return "must be the Jira address only, with no ? or #";
    return null;
  },
  GITLAB_HOST(v) {
    return /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(v) && !v.includes("..") ? null : "must be a bare host name, for example gitlab.example.com (no scheme, port or path)";
  },
  /** Same rule as the apk-inspector server: the word `auto`, or an absolute path to a file. */
  APK_INSPECTOR_JADX(v) {
    if (v === "auto") return null;
    if (!isAbsolute(v)) return "must be an absolute path, or the word auto to search PATH";
    if (UNQUOTABLE.test(v)) return "must not contain \" % or !";
    try { return statSync(v).isFile() ? null : "not a file"; } catch { return "file not found"; }
  },
};

/**
 * One command line for cmd.exe, which `shell: true` runs verbatim: every argument with a space or a
 * shell character is quoted, and what quotes cannot protect is refused.
 */
export function winCommandLine(command, args) {
  return [command, ...args].map((a) => {
    if (UNQUOTABLE.test(a)) throw new Error(`Argument refused for the Windows command line: ${JSON.stringify(a)}`);
    return /[\s&|<>^()]/.test(a) ? `"${a}"` : a;
  }).join(" ");
}
