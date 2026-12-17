/**
 * lib/deps.ts のテスト（`PlanDeps` の実装）。
 *
 * ここだけは**本物のファイルシステム**を見る。lib/plan.ts は PlanDeps を
 * 手で組んだテストで担保しているので（tests/plan.test.ts）、
 * 「fsDeps が PlanDeps の契約どおりに実ファイルを読むか」をここで担保する。
 *
 * 特に重要なのが `listTargetFiles` の 3 値:
 * - 存在しない → `[]`
 * - 読めない   → `null`
 * `null` は plan が「削除を確認できない（要 sudo）」と出す根拠なので、
 * ここを取り違えると削除を黙って見逃す。
 *
 * 一時ディレクトリは `os.tmpdir()` の下に作り、テスト後に消す。
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fsDeps } from "../lib/deps.ts";

/** root では chmod 000 でも読めてしまうので、権限由来のケースは分ける。 */
const isRoot = process.getuid?.() === 0;

let root = "";

/** 一時ツリーのパス。 */
const p = (...parts: string[]) => join(root, ...parts);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "dot-deps-"));

  // --- 読める普通のツリー（作る順はソート順とわざと違える） ---
  mkdirSync(p("tree", "sub", "deep"), { recursive: true });
  writeFileSync(p("tree", "z.txt"), "Z");
  writeFileSync(p("tree", "sub", "deep", "c.txt"), "C");
  writeFileSync(p("tree", "sub", "b.txt"), "B");
  writeFileSync(p("tree", "a.txt"), "A");

  // --- 空のディレクトリ ---
  mkdirSync(p("empty"));

  // --- 単体のファイル ---
  writeFileSync(p("plain.txt"), "hello");
  writeFileSync(p("bin.dat"), new Uint8Array([0, 1, 2, 255, 128]));

  // --- リンク ---
  // リンク先のディレクトリ（中身が列挙に混ざってはいけない）
  mkdirSync(p("outside"));
  writeFileSync(p("outside", "must-not-appear.txt"), "H");
  symlinkSync(p("outside"), p("tree", "linkdir"));
  symlinkSync(p("tree", "a.txt"), p("link-to-file"));
  // 自分の親を指すリンク。たどるとループする。
  mkdirSync(p("loop"));
  writeFileSync(p("loop", "one.txt"), "1");
  symlinkSync(p("loop"), p("loop", "self"));

  // --- 権限で読めないもの（root では意味を持たない） ---
  mkdirSync(p("noread-dir"));
  writeFileSync(p("noread-dir", "x.txt"), "x");
  writeFileSync(p("noread-file.txt"), "secret");
  if (!isRoot) {
    chmodSync(p("noread-dir"), 0o000);
    chmodSync(p("noread-file.txt"), 0o000);
  }

  // 一部だけ読めないツリー
  mkdirSync(p("partial", "locked"), { recursive: true });
  writeFileSync(p("partial", "ok.txt"), "ok");
  writeFileSync(p("partial", "locked", "secret.txt"), "s");
  if (!isRoot) chmodSync(p("partial", "locked"), 0o000);
});

afterAll(() => {
  // 消す前に権限を戻す（000 のままだと rm できない）。
  if (!isRoot) {
    for (const d of [p("noread-dir"), p("partial", "locked")]) {
      try {
        chmodSync(d, 0o700);
      } catch {
        // すでに消えていてもよい
      }
    }
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

// ---------------------------------------------------------------------------
// readSrc
// ---------------------------------------------------------------------------

describe("readSrc", () => {
  test("存在するファイルの中身をバイト列で返す", () => {
    const bytes = fsDeps.readSrc(p("plain.txt"));
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(text(bytes!)).toBe("hello");
  });

  test("バイナリをそのまま返す（文字列化で壊れない）", () => {
    const bytes = fsDeps.readSrc(p("bin.dat"));
    expect(Array.from(bytes!)).toEqual([0, 1, 2, 255, 128]);
  });

  test("存在しなければ null", () => {
    expect(fsDeps.readSrc(p("nope.txt"))).toBeNull();
  });

  test("ディレクトリを渡しても null（例外を投げない）", () => {
    expect(fsDeps.readSrc(p("tree"))).toBeNull();
  });

  test("シンボリックリンクはたどってリンク先の中身を返す", () => {
    expect(text(fsDeps.readSrc(p("link-to-file"))!)).toBe("A");
  });
});

// ---------------------------------------------------------------------------
// readTarget（3 値。missing と unreadable の区別が本質）
// ---------------------------------------------------------------------------

describe("readTarget", () => {
  test("存在すれば ok と中身を返す", () => {
    const got = fsDeps.readTarget(p("plain.txt"));
    expect(got.kind).toBe("ok");
    if (got.kind !== "ok") throw new Error("unreachable");
    expect(text(got.bytes)).toBe("hello");
  });

  test("存在しなければ missing", () => {
    expect(fsDeps.readTarget(p("nope.txt"))).toEqual({ kind: "missing" });
  });

  test("ディレクトリは unreadable（missing にしてはいけない）", () => {
    // 「読めない」を root でも成立させるための作り方。
    // chmod 000 は root だと素通りしてしまうので、権限に依存しない
    // EISDIR（ディレクトリを read しようとした）を使う。配置先に
    // ディレクトリが居座っている状況は実際に起こるし、plan としては
    // 「中身を比べられない＝確認できない」が正しい答えになる。
    expect(fsDeps.readTarget(p("tree"))).toEqual({ kind: "unreadable" });
  });

  test("親がファイルのパスも unreadable（ENOTDIR。権限に依存しない）", () => {
    expect(fsDeps.readTarget(p("plain.txt", "child"))).toEqual({
      kind: "unreadable",
    });
  });

  test.skipIf(isRoot)("権限が無ければ unreadable（chmod 000。非 root のみ）", () => {
    // root は chmod 000 のファイルも読めるので、このケースだけは skip する。
    expect(fsDeps.readTarget(p("noread-file.txt"))).toEqual({
      kind: "unreadable",
    });
  });
});

// ---------------------------------------------------------------------------
// listSrcFiles
// ---------------------------------------------------------------------------

describe("listSrcFiles", () => {
  test("再帰的に集めて、渡したディレクトリからの相対パスをソート済みで返す", () => {
    const got = fsDeps.listSrcFiles(p("tree"));
    expect(got).toEqual([
      "a.txt",
      join("sub", "b.txt"),
      join("sub", "deep", "c.txt"),
      "linkdir",
      "z.txt",
    ].sort());
    // 絶対パスではないこと。
    expect(got.some((r) => r.startsWith("/"))).toBe(false);
    // サブディレクトリの中身が入っていること。
    expect(got).toContain(join("sub", "deep", "c.txt"));
  });

  test("ソート済みであること（作成順に依存しない）", () => {
    const got = fsDeps.listSrcFiles(p("tree"));
    expect(got).toEqual([...got].sort());
  });

  test("ディレクトリ自体は結果に入らない", () => {
    expect(fsDeps.listSrcFiles(p("tree"))).not.toContain("sub");
  });

  test("存在しないディレクトリなら空配列", () => {
    expect(fsDeps.listSrcFiles(p("nope"))).toEqual([]);
  });

  test("空のディレクトリなら空配列", () => {
    expect(fsDeps.listSrcFiles(p("empty"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// listTargetFiles（存在しない → [] / 読めない → null）
// ---------------------------------------------------------------------------

describe("listTargetFiles", () => {
  test("再帰的に集めて相対パスをソート済みで返す", () => {
    const got = fsDeps.listTargetFiles(p("tree"));
    expect(got).not.toBeNull();
    expect(got).toEqual(fsDeps.listSrcFiles(p("tree")));
    expect(got!).toContain(join("sub", "deep", "c.txt"));
  });

  test("存在しなければ空配列（null ではない）", () => {
    const got = fsDeps.listTargetFiles(p("nope"));
    // ここを null にすると plan が「削除を確認できない」と誤報する。
    expect(got).not.toBeNull();
    expect(got).toEqual([]);
  });

  test("空のディレクトリなら空配列", () => {
    expect(fsDeps.listTargetFiles(p("empty"))).toEqual([]);
  });

  test("ディレクトリではないものを渡したら null", () => {
    expect(fsDeps.listTargetFiles(p("plain.txt"))).toBeNull();
  });

  test("シンボリックリンク越しのディレクトリは列挙できる", () => {
    // statSync はリンクをたどるので、リンクがディレクトリを指していれば
    // 列挙できる（中身が本当に見えるのは配置先として正しい）。
    expect(fsDeps.listTargetFiles(p("tree", "linkdir"))).toEqual([
      "must-not-appear.txt",
    ]);
  });

  test("リンクがファイルを指していれば null", () => {
    expect(fsDeps.listTargetFiles(p("link-to-file"))).toBeNull();
  });

  test("親がファイルのパスは null（ENOTDIR）", () => {
    expect(fsDeps.listTargetFiles(p("plain.txt", "sub"))).toBeNull();
  });

  test.skipIf(isRoot)("読めないディレクトリは null（chmod 000。非 root のみ）", () => {
    // 「存在しない」と取り違えないこと。null だけが
    // plan の「削除を確認できない（要 sudo）」の根拠になる。
    expect(fsDeps.listTargetFiles(p("noread-dir"))).toBeNull();
  });

  test.skipIf(isRoot)("途中のサブディレクトリが読めなければ null（非 root のみ）", () => {
    // 一部でも読めないなら「全部見えた」と言ってはいけない。
    expect(fsDeps.listTargetFiles(p("partial"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// readLink
// ---------------------------------------------------------------------------

describe("readLink", () => {
  test("シンボリックリンクならリンク先を返す", () => {
    expect(fsDeps.readLink(p("link-to-file"))).toBe(p("tree", "a.txt"));
  });

  test("ディレクトリを指すリンクでもリンク先を返す", () => {
    expect(fsDeps.readLink(p("tree", "linkdir"))).toBe(p("outside"));
  });

  test("通常のファイルなら null", () => {
    expect(fsDeps.readLink(p("plain.txt"))).toBeNull();
  });

  test("ディレクトリなら null", () => {
    expect(fsDeps.readLink(p("tree"))).toBeNull();
  });

  test("存在しなければ null", () => {
    expect(fsDeps.readLink(p("nope"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// シンボリックリンクのディレクトリをたどらない（ループ対策）
// ---------------------------------------------------------------------------

describe("シンボリックリンクのディレクトリをたどらない", () => {
  test("listSrcFiles はリンク先のディレクトリの中身を列挙しない", () => {
    const got = fsDeps.listSrcFiles(p("tree"));
    expect(got).toContain("linkdir"); // リンク自体は 1 エントリとして出る
    expect(got).not.toContain(join("linkdir", "must-not-appear.txt"));
    expect(got.some((r) => r.includes("must-not-appear.txt"))).toBe(false);
  });

  test("listTargetFiles もリンク先のディレクトリの中身を列挙しない", () => {
    const got = fsDeps.listTargetFiles(p("tree"));
    expect(got!.some((r) => r.includes("must-not-appear.txt"))).toBe(false);
  });

  test("自分の親を指すリンクがあっても無限ループしない", () => {
    const got = fsDeps.listTargetFiles(p("loop"));
    expect(got).toEqual(["one.txt", "self"].sort());
  });
});
