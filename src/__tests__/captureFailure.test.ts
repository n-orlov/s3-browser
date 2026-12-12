import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const script = path.resolve(__dirname, "../../ci/capture.sh");

function run(args: string[], dir: string) {
  return spawnSync("sh", [script, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, TMPDIR: dir } });
}

describe("ci/capture.sh", () => {
  it("keeps the exit code, streams the output and writes reports/failure.txt with the last 60 plain lines", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "capture-"));
    try {
      const result = run(["npm run audit:prod", "sh", "-c", "i=1; while [ $i -le 70 ]; do printf '\\033[31mline %s\\033[0m\\n' $i; i=$((i+1)); done; exit 7"], dir);
      expect(result.status).toBe(7);
      expect(result.stdout).toContain("\u001b[31mline 1\u001b[0m");
      const lines = readFileSync(path.join(dir, "reports/failure.txt"), "utf8").trimEnd().split("\n");
      expect(lines[0]).toBe("failed: npm run audit:prod");
      expect(lines).toHaveLength(61);
      expect(lines[1]).toBe("line 11");
      expect(lines[60]).toBe("line 70");
      expect(readdirSync(dir).sort()).toEqual(["reports"]);
      // The first failure wins.
      run(["second step", "sh", "-c", "exit 1"], dir);
      expect(readFileSync(path.join(dir, "reports/failure.txt"), "utf8")).toContain("failed: npm run audit:prod");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves no file and exits 0 on success, and includes stderr on failure", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "capture-"));
    try {
      const ok = run(["fine", "sh", "-c", "echo hello"], dir);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toBe("hello\n");
      expect(existsSync(path.join(dir, "reports"))).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
      expect(run(["bad", "sh", "-c", "echo oops >&2; exit 3"], dir).status).toBe(3);
      expect(readFileSync(path.join(dir, "reports/failure.txt"), "utf8")).toBe("failed: bad\noops\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
