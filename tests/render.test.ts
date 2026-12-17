/**
 * lib/render.ts のテスト（plan の表示）。
 *
 * 検証するのは plan.md §4 FR-7 が出力に課している要件:
 * - 削除候補は赤で強調し、**件数を最後にもう一度**表示する
 * - `--asdeps` 降格は削除とは別カテゴリで、削除件数には数えない
 * - 各行に出自（どのモジュールか）を表示する
 * - `pacman -Syu` が常に走ることを最後に明記する（差分が空でも）
 * - 配置先が読めないものは「確認できない（要 sudo）」と正直に出す
 *
 * `PlanDiff` と `State` は全部手で組み立てる。lib/plan.ts も
 * ファイルシステムも触らない。
 */

import { describe, expect, test } from "bun:test";

import { bold, red } from "../lib/output.ts";
import { renderPlan } from "../lib/render.ts";
import {
  AUR_BUILD_DIR,
  EXECUTION_ORDER,
  STATE_VERSION,
  type Origins,
  type PackageDiff,
  type PathChange,
  type PlanDiff,
  type State,
  type UnitDiff,
} from "../lib/types.ts";

// ---------------------------------------------------------------------------
// 組み立て用のヘルパー
// ---------------------------------------------------------------------------

/**
 * 色を落とす。
 *
 * lib/output.ts の色は `process.stdout.isTTY` 次第なので、端末で `bun test` を
 * 叩いたときとパイプに流したときで出力が変わる。テストを環境依存にしないため、
 * エスケープを落としてから**内容**で検証する（ANSI の並びは仕様ではない）。
 * 正規表現はソースに生の制御文字を置かないよう、ESC を文字列エスケープで
 * 書いた new RegExp で組む。
 */
const ANSI = new RegExp("\\u001b\\[[0-9;]*m", "g");

function strip(s: string): string {
  return s.replace(ANSI, "");
}

/** この環境で色が付くか（TTY かつ NO_COLOR 無し）。色の有無で分ける検証に使う。 */
const colorEnabled = red("x") !== "x";

function emptyOrigins(): Origins {
  return {
    pacman: {},
    aur: {},
    ignorePacman: {},
    ignoreAur: {},
    units: {},
    userUnits: {},
    files: {},
    dirs: {},
    symlinks: {},
  };
}

function makeState(origins: Partial<Origins> = {}): State {
  return {
    version: STATE_VERSION,
    host: { user: "owner", home: "/home/owner" },
    pacman: [],
    aur: [],
    ignore: { pacman: [], aur: [] },
    units: [],
    userUnits: {},
    files: {},
    dirs: {},
    symlinks: {},
    origins: { ...emptyOrigins(), ...origins },
    decman: {
      executionOrder: [...EXECUTION_ORDER],
      aurBuildDir: AUR_BUILD_DIR,
    },
  };
}

function pkg(d: Partial<PackageDiff> = {}): PackageDiff {
  return {
    install: d.install ?? [],
    remove: d.remove ?? [],
    demote: d.demote ?? [],
  };
}

function unit(d: Partial<UnitDiff> = {}): UnitDiff {
  return { enable: d.enable ?? [], disable: d.disable ?? [] };
}

type DiffInput = {
  pacman?: Partial<PackageDiff>;
  aur?: Partial<PackageDiff>;
  units?: Partial<UnitDiff>;
  userUnits?: Record<string, Partial<UnitDiff>>;
  paths?: PathChange[];
  firstRun?: boolean;
};

function makeDiff(input: DiffInput = {}): PlanDiff {
  const userUnits: Record<string, UnitDiff> = {};
  for (const [user, ud] of Object.entries(input.userUnits ?? {})) {
    userUnits[user] = unit(ud);
  }
  return {
    pacman: pkg(input.pacman),
    aur: pkg(input.aur),
    units: unit(input.units),
    userUnits,
    paths: input.paths ?? [],
    firstRun: input.firstRun ?? false,
  };
}

/** 色を落としたうえで行に割る。 */
function render(diff: PlanDiff, state: State = makeState()): string[] {
  return strip(renderPlan(diff, state)).split("\n");
}

function linesWith(out: string[], needle: string): string[] {
  return out.filter((l) => l.includes(needle));
}

function hasLineWith(out: string[], needle: string): boolean {
  return linesWith(out, needle).length > 0;
}

/** 最初に `needle` を含む行の位置。無ければ -1。 */
function indexWith(out: string[], needle: string): number {
  return out.findIndex((l) => l.includes(needle));
}

/** まとめの見出しの位置。 */
function summaryIndex(out: string[]): number {
  return out.findIndex((l) => l.trim() === "まとめ");
}

/** 「… : N 件」の N を取り出す。行が無ければ null。 */
function countOf(out: string[], label: string): number | null {
  const re = new RegExp(`${label}:\\s*(\\d+) 件`);
  for (const line of out) {
    const m = re.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

function path(input: Partial<PathChange> & { target: string }): PathChange {
  return {
    kind: input.kind ?? "file",
    target: input.target,
    change: input.change ?? "add",
    fileCount: input.fileCount ?? 1,
    modules: input.modules ?? [],
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

// ---------------------------------------------------------------------------
// 削除候補の件数（FR-7: 件数を最後にもう一度表示する）
// ---------------------------------------------------------------------------

describe("削除候補の強調と件数", () => {
  test("パッケージ削除が 3 件あれば末尾のまとめに「3 件」が出る", () => {
    const out = render(
      makeDiff({
        pacman: { remove: ["foo", "bar"] },
        aur: { remove: ["baz"] },
      }),
    );

    expect(countOf(out, "削除候補")).toBe(3);

    // 「最後にもう一度」なので、まとめより後に出ること。
    const summary = summaryIndex(out);
    expect(summary).toBeGreaterThanOrEqual(0);
    expect(indexWith(out, "削除候補")).toBeGreaterThan(summary);

    // 個々のパッケージ名は（まとめより前の）本体に出ていること。
    for (const p of ["foo", "bar", "baz"]) {
      const at = indexWith(out, p);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(summary);
    }
  });

  test("native と foreign の削除を合算して数える", () => {
    const out = render(
      makeDiff({ pacman: { remove: ["a"] }, aur: { remove: ["b", "c", "d"] } }),
    );
    expect(countOf(out, "削除候補")).toBe(4);
  });

  test("パッケージの削除候補の件数に降格やパスの削除は混ざらない", () => {
    const out = render(
      makeDiff({
        pacman: { remove: ["foo", "bar"], demote: ["libx", "liby"] },
        aur: { remove: ["baz"] },
        paths: [
          path({ target: "/etc/old.conf", change: "remove" }),
          path({ target: "/etc/old2.conf", change: "remove" }),
        ],
      }),
    );
    // パッケージは 3 件。降格 2 件とパス 2 箇所は別の行で数える。
    expect(countOf(out, "削除候補")).toBe(3);
    expect(linesWith(out, "配置先の削除")[0]!).toContain("2 箇所");
  });

  test("削除が 0 件なら強調行が出ない", () => {
    const out = render(
      makeDiff({
        pacman: { install: ["git"], demote: ["libx"] },
        units: { enable: ["docker.service"] },
        paths: [path({ target: "/etc/foo.conf", change: "add" })],
      }),
    );

    expect(hasLineWith(out, "削除候補")).toBe(false);
    expect(countOf(out, "削除候補")).toBeNull();
    // パッケージもパスも削除が無いので、強調ブロック自体が出ない。
    expect(hasLineWith(out, "配置先の削除")).toBe(false);
    expect(hasLineWith(out, "⚠")).toBe(false);
    // 強調の有無だけの話で、まとめ自体は出る。
    expect(summaryIndex(out)).toBeGreaterThanOrEqual(0);
  });

  test("削除される行には「削除」が出る", () => {
    const out = render(makeDiff({ pacman: { remove: ["foo"] } }));
    const line = linesWith(out, "foo")[0]!;
    expect(line).toContain("削除");
  });

  /**
   * 「赤で強調」の検証。
   *
   * ANSI の並びを直書きすると環境依存になるので、実装と同じ `red()` を
   * 通した文字列で比べる。色が無効な環境では `red(s) === s` に退化するため、
   * 「赤くない」側の確認だけは色が有効なときに限る。
   */
  test("削除されるパッケージ名は red() を通して出る", () => {
    const raw = renderPlan(makeDiff({ pacman: { remove: ["foo"] } }), makeState());
    expect(raw).toContain(red("foo"));
  });

  test.skipIf(!colorEnabled)("色が有効なら削除だけが赤く、降格は赤くない", () => {
    const raw = renderPlan(
      makeDiff({ pacman: { remove: ["foo"], demote: ["libx"], install: ["git"] } }),
      makeState(),
    );
    expect(raw).toContain(red("foo"));
    expect(raw).not.toContain(red("libx"));
    expect(raw).not.toContain(red("git"));
  });
});

// ---------------------------------------------------------------------------
// パス（ファイル・ディレクトリ・リンク）の削除も末尾で強調する
//
// FR-7: 末尾の強調にはパスの削除件数も含める。パッケージ削除が 0 件でも
// ファイル削除が多数ある plan はありえるので、パッケージだけを数えると
// 強調行が出ずに見落とす。パッケージとパスは別の行で数える。
// ---------------------------------------------------------------------------

describe("配置先の削除の強調", () => {
  test("パッケージ削除が 0 件でもファイル削除があれば強調行が出る", () => {
    const out = render(
      makeDiff({
        paths: [
          path({ target: "/etc/a.conf", change: "remove" }),
          path({ target: "/etc/b.conf", change: "remove" }),
          path({ kind: "symlink", target: "/etc/old-link", change: "remove" }),
        ],
      }),
    );

    const line = linesWith(out, "配置先の削除")[0];
    expect(line).toBeDefined();
    expect(line!).toContain("3 箇所");
    // 「最後にもう一度」なので、まとめより後に出ること。
    expect(indexWith(out, "配置先の削除")).toBeGreaterThan(summaryIndex(out));
    // パッケージ側の強調行は出ない（削除が無いので）。
    expect(hasLineWith(out, "削除候補")).toBe(false);
  });

  test("パッケージとパスの両方に削除があれば 2 行に分かれる", () => {
    const out = render(
      makeDiff({
        pacman: { remove: ["foo"] },
        aur: { remove: ["baz"] },
        paths: [
          path({ target: "/etc/a.conf", change: "remove" }),
          path({ target: "/etc/b.conf", change: "remove" }),
        ],
      }),
    );

    const warned = out.filter((l) => l.includes("⚠"));
    expect(warned).toHaveLength(2);

    // 1 つの数に混ぜていないこと（パッケージ 2 件 / パス 2 箇所）。
    expect(countOf(out, "削除候補")).toBe(2);
    expect(warned[0]!).toContain("削除候補: 2 件");
    expect(warned[1]!).toContain("配置先の削除");
    expect(warned[1]!).toContain("2 箇所");
    expect(warned[1]!).not.toContain("4");
  });

  test("パッケージもパスも削除が 0 件なら強調行が出ない", () => {
    const out = render(
      makeDiff({
        pacman: { install: ["git"], demote: ["libx"] },
        paths: [
          path({ target: "/etc/a.conf", change: "add" }),
          path({ kind: "dir", target: "/etc/tree", change: "modify", fileCount: 4 }),
          path({ target: "/etc/c.conf", change: "unknown", reason: "要 sudo" }),
        ],
      }),
    );

    expect(hasLineWith(out, "⚠")).toBe(false);
    expect(hasLineWith(out, "配置先の削除")).toBe(false);
  });

  test("dir の削除は箇所の数と「最大 N ファイル」を分けて出す", () => {
    const out = render(
      makeDiff({
        paths: [
          path({ kind: "dir", target: "/etc/tree", change: "remove", fileCount: 10 }),
          path({ target: "/etc/a.conf", change: "remove" }),
        ],
      }),
    );

    const line = linesWith(out, "配置先の削除")[0]!;
    // 箇所は 2、消えうるファイルは最大 11。足して 1 つの数にしないこと。
    expect(line).toContain("2 箇所");
    expect(line).toContain("最大 11 ファイル");
    expect(line).not.toContain("13");
  });

  test("file / symlink だけなら 1 箇所 = 1 ファイルなのでファイル数を重ねて出さない", () => {
    const out = render(
      makeDiff({
        paths: [
          path({ target: "/etc/a.conf", change: "remove" }),
          path({ kind: "symlink", target: "/etc/old-link", change: "remove" }),
        ],
      }),
    );

    const line = linesWith(out, "配置先の削除")[0]!;
    expect(line).toContain("2 箇所");
    // 箇所と同じ数を「最大 2 ファイル」として二度出さない。
    expect(line).not.toContain("最大");
  });

  test("配置先を列挙できない dir は「最大 0 ファイル」と言わず、確認できない旨を出す", () => {
    // lib/plan.ts は listTargetFiles が null の dir 削除を fileCount 0 で返す。
    // これを件数として出すと削除を過少報告することになる。
    const out = render(
      makeDiff({
        paths: [
          path({ kind: "dir", target: "/etc/tree", change: "remove", fileCount: 0 }),
        ],
      }),
    );

    const line = linesWith(out, "配置先の削除")[0]!;
    expect(line).toContain("1 箇所");
    expect(line).not.toContain("最大 0 ファイル");
    expect(line).toContain("確認できない");
    expect(line).toContain("要 sudo");
  });

  test("数えられた dir と数えられない dir が混ざっても両方が分かる", () => {
    const out = render(
      makeDiff({
        paths: [
          path({ kind: "dir", target: "/etc/a", change: "remove", fileCount: 12 }),
          path({ kind: "dir", target: "/etc/b", change: "remove", fileCount: 0 }),
        ],
      }),
    );

    const line = linesWith(out, "配置先の削除")[0]!;
    expect(line).toContain("2 箇所");
    expect(line).toContain("最大 12 ファイル");
    expect(line).toContain("うち 1 箇所");
    expect(line).toContain("要 sudo");
  });

  test("削除以外の変更は箇所に数えない", () => {
    const out = render(
      makeDiff({
        paths: [
          path({ target: "/etc/keep.conf", change: "modify" }),
          path({ target: "/etc/new.conf", change: "add" }),
          path({ target: "/etc/unknown.conf", change: "unknown", reason: "要 sudo" }),
          path({ target: "/etc/gone.conf", change: "remove" }),
        ],
      }),
    );

    expect(linesWith(out, "配置先の削除")[0]!).toContain("1 箇所");
  });

  test.skipIf(!colorEnabled)("色が有効なら配置先の削除の強調も赤い", () => {
    const raw = renderPlan(
      makeDiff({ paths: [path({ target: "/etc/a.conf", change: "remove" })] }),
      makeState(),
    );
    expect(raw).toContain(red(bold("  ⚠ 配置先の削除: 1 箇所")));
  });
});

// ---------------------------------------------------------------------------
// --asdeps 降格（FR-7: 削除とは別カテゴリ、強調しない）
// ---------------------------------------------------------------------------

describe("--asdeps 降格", () => {
  test("降格は削除とは別カテゴリで表示され、削除件数には数えない", () => {
    const out = render(
      makeDiff({ pacman: { demote: ["libx", "liby"] }, aur: { demote: ["libz"] } }),
    );

    expect(countOf(out, "依存へ降格")).toBe(3);
    // 削除は 1 件も無いので、削除候補の強調行は出ない。
    expect(hasLineWith(out, "削除候補")).toBe(false);

    // 各パッケージの行が「削除ではない」と分かること。
    const line = linesWith(out, "libx")[0]!;
    expect(line).toContain("依存へ降格");
    expect(line).toContain("削除はされない");
  });

  test("削除と降格が同時にあれば件数が別々に出る", () => {
    const out = render(
      makeDiff({ pacman: { remove: ["gone"], demote: ["libx", "liby"] } }),
    );
    expect(countOf(out, "削除候補")).toBe(1);
    expect(countOf(out, "依存へ降格")).toBe(2);
  });

  test("降格が 0 件ならまとめに降格の行が出ない", () => {
    const out = render(makeDiff({ pacman: { install: ["git"] } }));
    expect(hasLineWith(out, "依存へ降格")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// pacman -Syu（FR-7: 常に走ることを最後に明記する）
// ---------------------------------------------------------------------------

describe("pacman -Syu の明記", () => {
  test("差分が空でも pacman -Syu が走る旨が出る", () => {
    const out = render(makeDiff());
    expect(hasLineWith(out, "pacman -Syu")).toBe(true);
    expect(hasLineWith(out, "システム全体")).toBe(true);
  });

  test("差分があるときも出る", () => {
    const out = render(
      makeDiff({ pacman: { install: ["git"], remove: ["foo"] } }),
    );
    expect(hasLineWith(out, "pacman -Syu")).toBe(true);
  });

  test("初回でも出る", () => {
    const out = render(makeDiff({ firstRun: true }));
    expect(hasLineWith(out, "pacman -Syu")).toBe(true);
  });

  test("最後に出る（削除候補の強調より後）", () => {
    const out = render(makeDiff({ pacman: { remove: ["foo"] } }));
    expect(indexWith(out, "pacman -Syu")).toBeGreaterThan(
      indexWith(out, "削除候補"),
    );
  });
});

// ---------------------------------------------------------------------------
// 出自（FR-7: 各行に出自を表示する）
// ---------------------------------------------------------------------------

describe("出自の表示", () => {
  test("パッケージの追加行に state.origins のモジュール名が出る", () => {
    const out = render(
      makeDiff({ pacman: { install: ["docker"] }, aur: { install: ["decman"] } }),
      makeState({
        pacman: { docker: ["dev/docker", "dev/tools"] },
        aur: { decman: ["base"] },
      }),
    );

    const docker = linesWith(out, "docker")[0]!;
    expect(docker).toContain("dev/docker");
    expect(docker).toContain("dev/tools");

    expect(linesWith(out, "decman")[0]!).toContain("base");
  });

  test("出自が無いパッケージでも行は壊れない", () => {
    const out = render(makeDiff({ pacman: { install: ["git"] } }));
    expect(hasLineWith(out, "git")).toBe(true);
  });

  test("system ユニットの行に出自が出る", () => {
    const out = render(
      makeDiff({ units: { enable: ["docker.service"] } }),
      makeState({ units: { "docker.service": ["dev/docker"] } }),
    );
    expect(linesWith(out, "docker.service")[0]!).toContain("dev/docker");
  });

  test("ユーザーユニットの行に出自が出る（origins.userUnits はユニット名キー）", () => {
    const out = render(
      makeDiff({ userUnits: { owner: { enable: ["pipewire.service"] } } }),
      makeState({ userUnits: { "pipewire.service": ["desktop/audio"] } }),
    );
    expect(linesWith(out, "pipewire.service")[0]!).toContain("desktop/audio");
  });

  test("ファイル・ディレクトリ・リンクの行に出自が出る", () => {
    const out = render(
      makeDiff({
        paths: [
          path({ target: "/etc/foo.conf", change: "add", modules: ["base", "net"] }),
          path({
            kind: "dir",
            target: "/home/owner/.config/hypr",
            change: "modify",
            fileCount: 2,
            modules: ["desktop/hypr"],
          }),
          path({
            kind: "symlink",
            target: "/etc/localtime",
            change: "add",
            modules: ["base/time"],
          }),
        ],
      }),
    );

    expect(linesWith(out, "/etc/foo.conf")[0]!).toContain("base");
    expect(linesWith(out, "/etc/foo.conf")[0]!).toContain("net");
    expect(linesWith(out, "/home/owner/.config/hypr")[0]!).toContain("desktop/hypr");
    expect(linesWith(out, "/etc/localtime")[0]!).toContain("base/time");
  });
});

// ---------------------------------------------------------------------------
// 配置先が読めないもの（FR-7: 要 sudo を正直に出す）
// ---------------------------------------------------------------------------

describe("確認できない配置先", () => {
  const reason = "配置先が読めないため変更の有無を確認できない（要 sudo）";

  test("change が unknown なら理由が表示される", () => {
    const out = render(
      makeDiff({
        paths: [
          path({
            target: "/etc/shadow.conf",
            change: "unknown",
            modules: ["base"],
            reason,
          }),
        ],
      }),
    );

    expect(hasLineWith(out, "/etc/shadow.conf")).toBe(true);
    // 理由がそのまま出ること（表示側で文言を作り直していないこと）。
    expect(hasLineWith(out, reason)).toBe(true);
    // 「要 sudo」が読み手に伝わること。
    expect(hasLineWith(out, "要 sudo")).toBe(true);
    // 「変更なし」と誤解させないこと。
    expect(hasLineWith(out, "不明")).toBe(true);
  });

  test("まとめに確認できなかった件数が出る", () => {
    const out = render(
      makeDiff({
        paths: [
          path({ target: "/etc/a.conf", change: "unknown", reason }),
          path({ target: "/etc/b.conf", change: "unknown", reason }),
          path({ target: "/etc/c.conf", change: "add" }),
        ],
      }),
    );

    expect(countOf(out, "確認できず")).toBe(2);
    const summary = summaryIndex(out);
    expect(indexWith(out, "確認できず")).toBeGreaterThan(summary);
    // まとめの側にも要 sudo が出ること。
    expect(linesWith(out, "確認できず")[0]!).toContain("要 sudo");
  });

  test("unknown が無ければ確認できずの行は出ない", () => {
    const out = render(
      makeDiff({ paths: [path({ target: "/etc/a.conf", change: "add" })] }),
    );
    expect(hasLineWith(out, "確認できず")).toBe(false);
  });

  test("理由が無い変更では理由の行が増えない", () => {
    const out = render(
      makeDiff({ paths: [path({ target: "/etc/a.conf", change: "modify" })] }),
    );
    expect(hasLineWith(out, "要 sudo")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 初回（firstRun）
// ---------------------------------------------------------------------------

describe("初回の説明", () => {
  test("firstRun なら初回であることの説明が出る", () => {
    const out = render(makeDiff({ firstRun: true }));
    expect(hasLineWith(out, "初回")).toBe(true);
    expect(hasLineWith(out, ".state/applied.json")).toBe(true);
    // 「無効化は起きない」ことまで説明すること（decman の挙動の説明）。
    expect(hasLineWith(out, "無効化")).toBe(true);
  });

  test("2 回目以降は初回の説明が出ない", () => {
    const out = render(
      makeDiff({ firstRun: false, pacman: { install: ["git"] } }),
    );
    expect(hasLineWith(out, "初回")).toBe(false);
    expect(hasLineWith(out, ".state/applied.json")).toBe(false);
  });

  test("初回の説明は一番上に出る", () => {
    const out = render(
      makeDiff({ firstRun: true, pacman: { install: ["git"] } }),
    );
    expect(indexWith(out, ".state/applied.json")).toBeLessThan(
      indexWith(out, "git"),
    );
  });
});

// ---------------------------------------------------------------------------
// 差分なし
// ---------------------------------------------------------------------------

describe("差分が無いとき", () => {
  test("「差分はありません」が出る", () => {
    const out = render(makeDiff());
    expect(hasLineWith(out, "差分はありません")).toBe(true);
  });

  test("差分が空のユーザーのキーがあっても「差分はありません」になる", () => {
    const out = render(
      makeDiff({ userUnits: { owner: {}, other: {} } }),
    );
    expect(hasLineWith(out, "差分はありません")).toBe(true);
  });

  test("何か 1 つでもあれば出ない", () => {
    const cases: DiffInput[] = [
      { pacman: { install: ["git"] } },
      { pacman: { remove: ["foo"] } },
      { pacman: { demote: ["libx"] } },
      { aur: { install: ["decman"] } },
      { units: { enable: ["docker.service"] } },
      { units: { disable: ["old.service"] } },
      { userUnits: { owner: { enable: ["pipewire.service"] } } },
      { paths: [path({ target: "/etc/a.conf", change: "add" })] },
      { paths: [path({ target: "/etc/a.conf", change: "unknown", reason: "要 sudo" })] },
    ];

    for (const input of cases) {
      const out = render(makeDiff(input));
      expect(hasLineWith(out, "差分はありません")).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// dirs のファイル数
// ---------------------------------------------------------------------------

describe("ディレクトリのファイル数", () => {
  test("dir の変更でファイル数が出る", () => {
    const out = render(
      makeDiff({
        paths: [
          path({
            kind: "dir",
            target: "/home/owner/.config/hypr",
            change: "modify",
            fileCount: 3,
            modules: ["desktop/hypr"],
          }),
        ],
      }),
    );

    const line = linesWith(out, "/home/owner/.config/hypr")[0]!;
    expect(line).toContain("3 ファイル");
    expect(line).toContain("ディレクトリ");
    expect(line).toContain("変更");
  });

  test("dir の削除でもファイル数が出る", () => {
    const out = render(
      makeDiff({
        paths: [
          path({
            kind: "dir",
            target: "/etc/old-tree",
            change: "remove",
            fileCount: 7,
            modules: [],
          }),
        ],
      }),
    );

    const line = linesWith(out, "/etc/old-tree")[0]!;
    expect(line).toContain("7 ファイル");
    expect(line).toContain("削除");
  });

  test("file / symlink の 1 件はファイル数を出さない（冗長なので）", () => {
    const out = render(
      makeDiff({
        paths: [
          path({ target: "/etc/foo.conf", change: "add", fileCount: 1 }),
          path({ kind: "symlink", target: "/etc/localtime", change: "add", fileCount: 1 }),
        ],
      }),
    );

    expect(linesWith(out, "/etc/foo.conf")[0]!).not.toContain("1 ファイル");
    expect(linesWith(out, "/etc/localtime")[0]!).not.toContain("1 ファイル");
    // 種別は出ること。
    expect(linesWith(out, "/etc/localtime")[0]!).toContain("リンク");
  });
});

// ---------------------------------------------------------------------------
// ユーザーユニットのセクション
// ---------------------------------------------------------------------------

describe("ユーザーユニットのセクション", () => {
  test("ユーザーごとに見出しが出る", () => {
    const out = render(
      makeDiff({
        userUnits: {
          owner: { enable: ["pipewire.service"] },
          guest: { disable: ["old.service"] },
        },
      }),
      makeState({ userUnits: { "pipewire.service": ["desktop/audio"] } }),
    );

    expect(hasLineWith(out, "(owner)")).toBe(true);
    expect(hasLineWith(out, "(guest)")).toBe(true);
    expect(hasLineWith(out, "pipewire.service")).toBe(true);
    expect(hasLineWith(out, "old.service")).toBe(true);
  });

  test("差分が空のユーザーの見出しは出ない", () => {
    // lib/plan.ts は差分が空のユーザーも {enable:[],disable:[]} で返すので、
    // 表示側で落とす必要がある。
    const out = render(
      makeDiff({
        userUnits: {
          owner: { enable: ["pipewire.service"] },
          guest: {},
          nobody: {},
        },
      }),
    );

    expect(hasLineWith(out, "(owner)")).toBe(true);
    expect(hasLineWith(out, "(guest)")).toBe(false);
    expect(hasLineWith(out, "(nobody)")).toBe(false);
  });

  test("全ユーザーが空ならユーザーユニットのセクション自体が出ない", () => {
    const out = render(
      makeDiff({ pacman: { install: ["git"] }, userUnits: { owner: {}, guest: {} } }),
    );
    expect(hasLineWith(out, "ユーザーユニット")).toBe(false);
  });

  test("ユーザーの見出しは名前順に出る（NF-4 の決定性）", () => {
    const out = render(
      makeDiff({
        userUnits: {
          zoe: { enable: ["z.service"] },
          alice: { enable: ["a.service"] },
        },
      }),
    );
    expect(indexWith(out, "(alice)")).toBeLessThan(indexWith(out, "(zoe)"));
  });
});

// ---------------------------------------------------------------------------
// セクションの見出し
// ---------------------------------------------------------------------------

describe("セクションの出し分け", () => {
  test("差分のあるセクションだけが出る", () => {
    const out = render(makeDiff({ aur: { install: ["decman"] } }));

    expect(hasLineWith(out, "パッケージ (AUR)")).toBe(true);
    expect(hasLineWith(out, "パッケージ (pacman)")).toBe(false);
    expect(hasLineWith(out, "systemd ユニット")).toBe(false);
    expect(hasLineWith(out, "ファイル・ディレクトリ・リンク")).toBe(false);
  });

  test("native と foreign は別のセクションに出る", () => {
    const out = render(
      makeDiff({ pacman: { install: ["git"] }, aur: { install: ["decman"] } }),
    );

    const native = indexWith(out, "パッケージ (pacman)");
    const foreign = indexWith(out, "パッケージ (AUR)");
    expect(native).toBeGreaterThanOrEqual(0);
    expect(foreign).toBeGreaterThan(native);
    expect(indexWith(out, "git")).toBeGreaterThan(native);
    expect(indexWith(out, "git")).toBeLessThan(foreign);
  });

  test("インストール件数はまとめに必ず出る", () => {
    expect(countOf(render(makeDiff()), "インストール")).toBe(0);
    expect(
      countOf(
        render(makeDiff({ pacman: { install: ["git"] }, aur: { install: ["decman"] } })),
        "インストール",
      ),
    ).toBe(2);
  });
});
