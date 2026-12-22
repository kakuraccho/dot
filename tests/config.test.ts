import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigError, linkSelf } from "../lib/config.ts";

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "dot-link-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("linkSelf はリンクを作り、場所が変われば張り直す", () => {
  withTemp((dir) => {
    const link = join(dir, "node_modules", "dot");
    linkSelf(dir, "/old/dot");
    expect(readlinkSync(link)).toBe("/old/dot");
    linkSelf(dir, "/new/dot");
    expect(readlinkSync(link)).toBe("/new/dot");
  });
});

test("linkSelf は実ディレクトリを消さずにエラーにする", () => {
  withTemp((dir) => {
    mkdirSync(join(dir, "node_modules", "dot"), { recursive: true });
    expect(() => linkSelf(dir, "/new/dot")).toThrow(ConfigError);
  });
});
