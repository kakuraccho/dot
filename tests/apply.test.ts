import { describe, expect, test } from "bun:test";

import { buildDecmanCommand, decideSourceArg } from "../lib/apply.ts";

describe("decideSourceArg", () => {
  test("初回は --source を渡す", () => {
    const r = decideSourceArg("/repo/source.py", null);
    expect(r.passSource).toBe(true);
    expect(r.reason).toContain("初回");
  });

  test("前回と同じパスなら --source を渡さない", () => {
    const r = decideSourceArg("/repo/source.py", { sourcePath: "/repo/source.py" });
    expect(r.passSource).toBe(false);
  });

  test("パスが変わったら --source を渡す（リポジトリを移したケース。NF-8）", () => {
    const r = decideSourceArg("/home/u/dotfiles/source.py", {
      sourcePath: "/home/u/dev/dot/source.py",
    });
    expect(r.passSource).toBe(true);
    expect(r.reason).toContain("/home/u/dev/dot/source.py");
  });
});

describe("buildDecmanCommand", () => {
  test("umask 022 を設定してから sudo decman を exec する", () => {
    const cmd = buildDecmanCommand("/repo/source.py", false);
    expect(cmd[0]).toBe("sh");
    expect(cmd[1]).toBe("-c");
    expect(cmd[2]).toBe("umask 022; exec sudo decman");
  });

  test("passSource のとき --source が付く", () => {
    const cmd = buildDecmanCommand("/repo/source.py", true);
    expect(cmd[2]).toBe("umask 022; exec sudo decman --source /repo/source.py");
  });

  test("追加引数は decman の前段に入る", () => {
    const cmd = buildDecmanCommand("/repo/source.py", false, ["--only", "files"]);
    expect(cmd[2]).toBe("umask 022; exec sudo decman --only files");
  });

  test("空白やクォートを含むパスを安全にクォートする", () => {
    const cmd = buildDecmanCommand("/home/my repo/source.py", true);
    expect(cmd[2]).toBe(
      "umask 022; exec sudo decman --source '/home/my repo/source.py'",
    );
  });

  test("シングルクォートを含むパスもエスケープされる", () => {
    const cmd = buildDecmanCommand("/home/o'brien/source.py", true);
    // sh から見て元のパスに戻ること
    expect(cmd[2]).toContain(`'/home/o'\\''brien/source.py'`);
  });

  test("umask は必ず decman より前にある（ディレクトリが 0777 で作られるのを防ぐ）", () => {
    const script = buildDecmanCommand("/repo/source.py", true)[2]!;
    expect(script.indexOf("umask 022")).toBeLessThan(script.indexOf("decman"));
  });
});
