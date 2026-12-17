/**
 * lib/plan.ts のテスト（NF-7）。
 *
 * `State` / `SystemFacts` / `PlanDeps` は全部手で組み立てる。外部コマンドも
 * ファイルシステムも触らない。
 */

import { describe, expect, test } from "bun:test";

import { computeOrphans, computePlan, getDependants } from "../lib/plan.ts";
import {
  AUR_BUILD_DIR,
  EXECUTION_ORDER,
  STATE_VERSION,
  type Origins,
  type PlanDeps,
  type State,
  type StateDir,
  type StateFile,
  type StateSymlink,
  type SystemFacts,
} from "../lib/types.ts";

// ---------------------------------------------------------------------------
// 組み立て用のヘルパー
// ---------------------------------------------------------------------------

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

type StateInput = {
  pacman?: string[];
  aur?: string[];
  ignore?: { pacman?: string[]; aur?: string[] };
  units?: string[];
  userUnits?: Record<string, string[]>;
  files?: Record<string, StateFile>;
  dirs?: Record<string, StateDir>;
  symlinks?: Record<string, StateSymlink>;
  origins?: Partial<Origins>;
};

function makeState(input: StateInput = {}): State {
  return {
    version: STATE_VERSION,
    host: { user: "owner", home: "/home/owner" },
    pacman: input.pacman ?? [],
    aur: input.aur ?? [],
    ignore: {
      pacman: input.ignore?.pacman ?? [],
      aur: input.ignore?.aur ?? [],
    },
    units: input.units ?? [],
    userUnits: input.userUnits ?? {},
    files: input.files ?? {},
    dirs: input.dirs ?? {},
    symlinks: input.symlinks ?? {},
    origins: { ...emptyOrigins(), ...input.origins },
    decman: {
      executionOrder: [...EXECUTION_ORDER],
      aurBuildDir: AUR_BUILD_DIR,
    },
  };
}

function makeFacts(input: Partial<SystemFacts> = {}): SystemFacts {
  return {
    explicitNative: input.explicitNative ?? [],
    explicitForeign: input.explicitForeign ?? [],
    depPackages: input.depPackages ?? [],
    foreignPackages: input.foreignPackages ?? [],
    requiredBy: input.requiredBy ?? {},
  };
}

/** 何も読めない deps。パッケージだけのテストで使う。 */
const noDeps: PlanDeps = {
  readSrc: () => null,
  readTarget: () => ({ kind: "missing" }),
  listSrcFiles: () => [],
  listTargetFiles: () => [],
  readLink: () => null,
};

type FakeFs = {
  /** src の絶対パス → 中身。 */
  src?: Record<string, string>;
  /** dir の src → 配下の相対パス（ソート済み）。 */
  srcFiles?: Record<string, string[]>;
  /** 配置先の絶対パス → 中身。`UNREADABLE` は読めない扱い。 */
  target?: Record<string, string | typeof UNREADABLE>;
  /**
   * 配置先の dir → 配下の相対パス。`UNREADABLE` なら列挙できない（null を返す）。
   * 省略したディレクトリは `target` のキーから導出する（偽の FS が矛盾しないように）。
   */
  targetFiles?: Record<string, string[] | typeof UNREADABLE>;
  /** 配置先 → 現在のリンク先。 */
  links?: Record<string, string>;
};

const UNREADABLE = Symbol("unreadable");

const enc = new TextEncoder();

function makeDeps(fs: FakeFs): PlanDeps {
  return {
    readSrc(absPath) {
      const content = fs.src?.[absPath];
      return content === undefined ? null : enc.encode(content);
    },
    readTarget(absPath) {
      const content = fs.target?.[absPath];
      if (content === undefined) return { kind: "missing" };
      if (content === UNREADABLE) return { kind: "unreadable" };
      return { kind: "ok", bytes: enc.encode(content) };
    },
    listSrcFiles(absDir) {
      return fs.srcFiles?.[absDir] ?? [];
    },
    listTargetFiles(absDir) {
      const explicit = fs.targetFiles?.[absDir];
      if (explicit === UNREADABLE) return null;
      if (explicit !== undefined) return [...explicit].sort();
      // 明示していないなら、配置先のファイル一覧から導出する。
      const prefix = `${absDir}/`;
      return Object.keys(fs.target ?? {})
        .filter((p) => p.startsWith(prefix))
        .map((p) => p.slice(prefix.length))
        .sort();
    },
    readLink(absPath) {
      return fs.links?.[absPath] ?? null;
    },
  };
}

// ---------------------------------------------------------------------------
// パッケージ: install
// ---------------------------------------------------------------------------

describe("パッケージの install", () => {
  test("未インストールのものだけが native / foreign に分かれて出る", () => {
    const diff = computePlan(
      makeState({ pacman: ["git", "vim"], aur: ["decman", "yay"] }),
      null,
      makeFacts({
        explicitNative: ["git"],
        explicitForeign: ["decman"],
        foreignPackages: ["decman", "yay"],
      }),
      noDeps,
    );

    expect(diff.pacman.install).toEqual(["vim"]);
    expect(diff.aur.install).toEqual(["yay"]);
  });

  test("ignore に入れたものは install されない", () => {
    const diff = computePlan(
      makeState({
        pacman: ["git", "vim"],
        aur: ["yay", "paru"],
        ignore: { pacman: ["vim"], aur: ["paru"] },
      }),
      null,
      makeFacts({ foreignPackages: ["yay", "paru"] }),
      noDeps,
    );

    expect(diff.pacman.install).toEqual(["git"]);
    expect(diff.aur.install).toEqual(["yay"]);
  });

  test("native と foreign は混ざらない（宣言側の取り違えを検出する）", () => {
    // `yay` を誤って pacman に宣言した場合。foreign explicit は native の
    // install 判定に効かないので、install に残り続ける（= plan が嘘をつかない）。
    const diff = computePlan(
      makeState({ pacman: ["yay"] }),
      null,
      makeFacts({
        explicitForeign: ["yay"],
        foreignPackages: ["yay"],
      }),
      noDeps,
    );

    expect(diff.pacman.install).toEqual(["yay"]);
  });
});

// ---------------------------------------------------------------------------
// パッケージ: remove と demote
// ---------------------------------------------------------------------------

describe("パッケージの remove と demote の振り分け", () => {
  test("誰も必要としていない explicit は remove", () => {
    const diff = computePlan(
      makeState({ pacman: ["git"] }),
      null,
      makeFacts({ explicitNative: ["git", "nano"] }),
      noDeps,
    );

    expect(diff.pacman.remove).toEqual(["nano"]);
    expect(diff.pacman.demote).toEqual([]);
  });

  test("native: 宣言済みパッケージの依存なら demote", () => {
    // libfoo は explicit で入っているが宣言に無い。ただし宣言済みの app が
    // 推移的に必要としているので、削除せず --asdeps に降格する。
    const diff = computePlan(
      makeState({ pacman: ["app"] }),
      null,
      makeFacts({
        explicitNative: ["app", "libfoo"],
        requiredBy: { libfoo: ["libmid"], libmid: ["app"] },
      }),
      noDeps,
    );

    expect(diff.pacman.demote).toEqual(["libfoo"]);
    expect(diff.pacman.remove).toEqual([]);
  });

  test("native: 反対側（foreign explicit）の依存でも demote", () => {
    const diff = computePlan(
      makeState({ pacman: [], aur: [] }),
      null,
      makeFacts({
        explicitNative: ["libfoo"],
        explicitForeign: ["some-aur-app"],
        foreignPackages: ["some-aur-app"],
        requiredBy: { libfoo: ["some-aur-app"] },
      }),
      noDeps,
    );

    expect(diff.pacman.demote).toEqual(["libfoo"]);
    expect(diff.pacman.remove).toEqual([]);
  });

  test("foreign: 宣言済み AUR パッケージの依存なら demote", () => {
    const diff = computePlan(
      makeState({ aur: ["aur-app"] }),
      null,
      makeFacts({
        explicitForeign: ["aur-app", "aur-lib"],
        foreignPackages: ["aur-app", "aur-lib"],
        requiredBy: { "aur-lib": ["aur-app"] },
      }),
      noDeps,
    );

    expect(diff.aur.demote).toEqual(["aur-lib"]);
    expect(diff.aur.remove).toEqual([]);
  });

  test("foreign: native explicit の依存でも demote", () => {
    const diff = computePlan(
      makeState({}),
      null,
      makeFacts({
        explicitNative: ["native-app"],
        explicitForeign: ["aur-lib"],
        foreignPackages: ["aur-lib"],
        requiredBy: { "aur-lib": ["native-app"] },
      }),
      noDeps,
    );

    expect(diff.aur.demote).toEqual(["aur-lib"]);
    expect(diff.aur.remove).toEqual([]);
  });

  test("推移的な依存元をたどる（直接の依存元が keep でなくても追う）", () => {
    const diff = computePlan(
      makeState({ pacman: ["top"] }),
      null,
      makeFacts({
        explicitNative: ["top", "a"],
        depPackages: ["b", "c"],
        requiredBy: { a: ["b"], b: ["c"], c: ["top"] },
      }),
      noDeps,
    );

    expect(diff.pacman.demote).toEqual(["a"]);
    expect(diff.pacman.remove).toEqual([]);
  });

  test("orphan も削除候補に入る（explicit だけではない）", () => {
    const diff = computePlan(
      makeState({}),
      null,
      makeFacts({
        depPackages: ["leftover"],
        requiredBy: {},
      }),
      noDeps,
    );

    expect(diff.pacman.remove).toEqual(["leftover"]);
  });

  test("ignore に入れたものは削除候補からも外れる", () => {
    const diff = computePlan(
      makeState({ ignore: { pacman: ["nano"], aur: ["aur-lib"] } }),
      null,
      makeFacts({
        explicitNative: ["nano"],
        explicitForeign: ["aur-lib"],
        foreignPackages: ["aur-lib"],
      }),
      noDeps,
    );

    expect(diff.pacman.remove).toEqual([]);
    expect(diff.pacman.demote).toEqual([]);
    expect(diff.aur.remove).toEqual([]);
    expect(diff.aur.demote).toEqual([]);
  });

  test("keep 集合は非対称: aur 側は ignore.aur ∩ explicitForeign を keep に入れるが、pacman 側は ignore.pacman を入れない", () => {
    // 同じ形（候補 → ignore されている explicit が必要としている）を両側で作る。
    const diff = computePlan(
      makeState({ ignore: { pacman: ["keeper-n"], aur: ["keeper-f"] } }),
      null,
      makeFacts({
        explicitNative: ["cand-n", "keeper-n"],
        explicitForeign: ["cand-f", "keeper-f"],
        foreignPackages: ["cand-f", "keeper-f"],
        requiredBy: { "cand-n": ["keeper-n"], "cand-f": ["keeper-f"] },
      }),
      noDeps,
    );

    // aur 側: keeper-f が ignore.aur ∩ explicitForeign なので keep → demote。
    expect(diff.aur.demote).toEqual(["cand-f"]);
    expect(diff.aur.remove).toEqual([]);

    // pacman 側: ignore.pacman は keep に入らないので remove。decman の実装どおり。
    expect(diff.pacman.remove).toEqual(["cand-n"]);
    expect(diff.pacman.demote).toEqual([]);
  });

  test("ignore.aur にあっても explicitForeign でなければ keep に入らない", () => {
    const diff = computePlan(
      makeState({ ignore: { aur: ["not-installed"] } }),
      null,
      makeFacts({
        explicitForeign: ["cand-f"],
        foreignPackages: ["cand-f"],
        requiredBy: { "cand-f": ["not-installed"] },
      }),
      noDeps,
    );

    expect(diff.aur.remove).toEqual(["cand-f"]);
    expect(diff.aur.demote).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// orphan
// ---------------------------------------------------------------------------

describe("computeOrphans", () => {
  test("単純な 1 件", () => {
    const facts = makeFacts({
      depPackages: ["libx"],
      requiredBy: {},
    });

    expect(computeOrphans(facts, "native")).toEqual(["libx"]);
    expect(computeOrphans(facts, "foreign")).toEqual([]);
  });

  test("explicit から必要とされている dep は orphan にならない", () => {
    const facts = makeFacts({
      explicitNative: ["app"],
      depPackages: ["libx"],
      requiredBy: { libx: ["app"] },
    });

    expect(computeOrphans(facts, "native")).toEqual([]);
  });

  test("optdepends としてのみ必要とされているものは orphan になる", () => {
    // facts.requiredBy は optional dependency を含まない（decman の
    // compute_requiredby() に合わせた契約）。よって player が optdepends として
    // libopt を欲しがっていても、libopt は orphan 扱いになる。
    const facts = makeFacts({
      explicitNative: ["player"],
      depPackages: ["libopt"],
      requiredBy: { libopt: [], player: [] },
    });

    expect(computeOrphans(facts, "native")).toEqual(["libopt"]);
  });

  test("再帰的に畳まれる（orphan にしか必要とされていない dep も orphan）", () => {
    const facts = makeFacts({
      depPackages: ["lib-a", "lib-b", "lib-c"],
      // lib-a ← lib-b ← lib-c、lib-c は誰からも必要とされていない。
      requiredBy: { "lib-a": ["lib-b"], "lib-b": ["lib-c"], "lib-c": [] },
    });

    expect(computeOrphans(facts, "native")).toEqual([
      "lib-a",
      "lib-b",
      "lib-c",
    ]);
  });

  test("鎖の先頭が explicit に繋がっていれば、鎖全体が orphan にならない", () => {
    const facts = makeFacts({
      explicitNative: ["app"],
      depPackages: ["lib-a", "lib-b"],
      requiredBy: { "lib-a": ["lib-b"], "lib-b": ["app"] },
    });

    expect(computeOrphans(facts, "native")).toEqual([]);
  });

  test("native の dep が foreign から必要とされていれば native orphan にならない", () => {
    const facts = makeFacts({
      explicitForeign: ["aur-app"],
      depPackages: ["libnative"],
      foreignPackages: ["aur-app"],
      requiredBy: { libnative: ["aur-app"] },
    });

    expect(computeOrphans(facts, "native")).toEqual([]);
  });

  test("native / foreign の絞り込みを先に行う（反対側の dep は候補集合の外）", () => {
    // aur-lib（foreign の dep）は libnative（native の dep）を必要としている。
    // native 候補集合に aur-lib は入らないので、libnative は orphan にならない。
    const facts = makeFacts({
      depPackages: ["libnative", "aur-lib"],
      foreignPackages: ["aur-lib"],
      requiredBy: { libnative: ["aur-lib"], "aur-lib": [] },
    });

    expect(computeOrphans(facts, "native")).toEqual([]);
    expect(computeOrphans(facts, "foreign")).toEqual(["aur-lib"]);
  });

  test("requiredBy に循環があっても無限ループしない", () => {
    const facts = makeFacts({
      depPackages: ["c1", "c2"],
      requiredBy: { c1: ["c2"], c2: ["c1"] },
    });

    // 相互依存だけで外から誰も必要としていないので、両方 orphan。
    expect(computeOrphans(facts, "native")).toEqual(["c1", "c2"]);
  });

  test("循環の片方が explicit に繋がっていれば、循環全体が orphan から外れる", () => {
    const facts = makeFacts({
      explicitNative: ["app"],
      depPackages: ["c1", "c2"],
      requiredBy: { c1: ["c2"], c2: ["c1", "app"] },
    });

    expect(computeOrphans(facts, "native")).toEqual([]);
  });

  test("requiredBy にエントリが無いパッケージも扱える", () => {
    const facts = makeFacts({ depPackages: ["unknown-pkg"] });
    expect(computeOrphans(facts, "native")).toEqual(["unknown-pkg"]);
  });
});

describe("getDependants", () => {
  test("自分自身を含み、推移的にたどる", () => {
    const dependants = getDependants("a", { a: ["b"], b: ["c"], c: [] });
    expect([...dependants].sort()).toEqual(["a", "b", "c"]);
  });

  test("循環があっても止まる", () => {
    const dependants = getDependants("c1", { c1: ["c2"], c2: ["c1", "app"] });
    expect([...dependants].sort()).toEqual(["app", "c1", "c2"]);
  });

  test("自己参照でも止まる", () => {
    expect([...getDependants("x", { x: ["x"] })]).toEqual(["x"]);
  });

  test("循環を含む巨大なグラフでも終わる", () => {
    const requiredBy: Record<string, string[]> = {};
    for (let i = 0; i < 2000; i++) {
      requiredBy[`p${i}`] = [`p${(i + 1) % 2000}`];
    }
    expect(getDependants("p0", requiredBy).size).toBe(2000);
  });
});

// ---------------------------------------------------------------------------
// ユニット
// ---------------------------------------------------------------------------

describe("ユニットの差分", () => {
  test("初回（applied が null）は宣言の全部が enable で disable は空", () => {
    const diff = computePlan(
      makeState({ units: ["sshd.service", "fstrim.timer"] }),
      null,
      makeFacts(),
      noDeps,
    );

    expect(diff.units.enable).toEqual(["fstrim.timer", "sshd.service"]);
    expect(diff.units.disable).toEqual([]);
    expect(diff.firstRun).toBe(true);
  });

  test("applied 基準で計算する（システムの現状は見ない）", () => {
    const next = makeState({ units: ["a.service", "c.timer"] });
    const applied = makeState({ units: ["a.service", "b.service"] });

    const diff = computePlan(next, applied, makeFacts(), noDeps);

    expect(diff.units.enable).toEqual(["c.timer"]);
    expect(diff.units.disable).toEqual(["b.service"]);
    expect(diff.firstRun).toBe(false);
  });

  test("applied に無ければ、システムで有効でも enable に出る", () => {
    // SystemFacts にユニットの情報が無いこと自体が「applied 基準」の担保。
    // 一度も宣言していないユニットには decman が触らないので、現状との比較は
    // しない（notes §9）。
    const diff = computePlan(
      makeState({ units: ["already-enabled.service"] }),
      makeState({ units: [] }),
      makeFacts(),
      noDeps,
    );

    expect(diff.units.enable).toEqual(["already-enabled.service"]);
    expect(diff.units.disable).toEqual([]);
  });

  test("userUnits はユーザーごとに計算する", () => {
    const next = makeState({
      userUnits: { owner: ["syncthing.service"], other: ["x.service"] },
    });
    const applied = makeState({
      userUnits: { owner: ["old.service"], third: ["y.service"] },
    });

    const diff = computePlan(next, applied, makeFacts(), noDeps);

    expect(Object.keys(diff.userUnits)).toEqual(["other", "owner", "third"]);
    expect(diff.userUnits["owner"]).toEqual({
      enable: ["syncthing.service"],
      disable: ["old.service"],
    });
    expect(diff.userUnits["other"]).toEqual({
      enable: ["x.service"],
      disable: [],
    });
    // applied にだけ出てくるユーザーも disable の対象にする。
    expect(diff.userUnits["third"]).toEqual({
      enable: [],
      disable: ["y.service"],
    });
  });

  test("初回は userUnits の disable も空", () => {
    const diff = computePlan(
      makeState({ userUnits: { owner: ["syncthing.service"] } }),
      null,
      makeFacts(),
      noDeps,
    );

    expect(diff.userUnits["owner"]).toEqual({
      enable: ["syncthing.service"],
      disable: [],
    });
  });
});

// ---------------------------------------------------------------------------
// files
// ---------------------------------------------------------------------------

describe("file の差分", () => {
  test("add: next にあって applied に無い", () => {
    const diff = computePlan(
      makeState({
        files: { "/etc/foo.conf": { src: "/repo/files/foo.conf" } },
        origins: { files: { "/etc/foo.conf": ["base"] } },
      }),
      makeState({}),
      makeFacts(),
      makeDeps({ src: { "/repo/files/foo.conf": "hello\n" } }),
    );

    expect(diff.paths).toEqual([
      {
        kind: "file",
        target: "/etc/foo.conf",
        change: "add",
        fileCount: 1,
        modules: ["base"],
      },
    ]);
  });

  test("modify: 中身が違う", () => {
    const files = { "/etc/foo.conf": { src: "/repo/files/foo.conf" } };
    const diff = computePlan(
      makeState({ files, origins: { files: { "/etc/foo.conf": ["base"] } } }),
      makeState({ files }),
      makeFacts(),
      makeDeps({
        src: { "/repo/files/foo.conf": "new\n" },
        target: { "/etc/foo.conf": "old\n" },
      }),
    );

    expect(diff.paths).toEqual([
      {
        kind: "file",
        target: "/etc/foo.conf",
        change: "modify",
        fileCount: 1,
        modules: ["base"],
      },
    ]);
  });

  test("変更なしなら配列に入らない", () => {
    const files = { "/etc/foo.conf": { src: "/repo/files/foo.conf" } };
    const diff = computePlan(
      makeState({ files }),
      makeState({ files }),
      makeFacts(),
      makeDeps({
        src: { "/repo/files/foo.conf": "same\n" },
        target: { "/etc/foo.conf": "same\n" },
      }),
    );

    expect(diff.paths).toEqual([]);
  });

  test("配置先が無ければ modify", () => {
    const files = { "/etc/foo.conf": { src: "/repo/files/foo.conf" } };
    const diff = computePlan(
      makeState({ files }),
      makeState({ files }),
      makeFacts(),
      makeDeps({ src: { "/repo/files/foo.conf": "x\n" } }),
    );

    expect(diff.paths[0]?.change).toBe("modify");
  });

  test("remove: applied にあって next に無い", () => {
    const diff = computePlan(
      makeState({}),
      makeState({
        files: { "/etc/old.conf": { src: "/repo/files/old.conf" } },
        origins: { files: { "/etc/old.conf": ["legacy"] } },
      }),
      makeFacts(),
      makeDeps({ target: { "/etc/old.conf": "x\n" } }),
    );

    expect(diff.paths).toEqual([
      {
        kind: "file",
        target: "/etc/old.conf",
        change: "remove",
        fileCount: 1,
        modules: ["legacy"],
      },
    ]);
  });

  test("配置先が読めなければ unknown（黙って「変更なし」にしない）", () => {
    const files = { "/etc/secret.conf": { src: "/repo/files/secret.conf" } };
    const diff = computePlan(
      makeState({ files }),
      makeState({ files }),
      makeFacts(),
      makeDeps({
        src: { "/repo/files/secret.conf": "x\n" },
        target: { "/etc/secret.conf": UNREADABLE },
      }),
    );

    expect(diff.paths).toHaveLength(1);
    expect(diff.paths[0]?.change).toBe("unknown");
    expect(diff.paths[0]?.reason).toBe(
      "配置先が読めないため変更の有無を確認できない（要 sudo）",
    );
  });

  test("src が読めなければ unknown", () => {
    const files = { "/etc/foo.conf": { src: "/repo/files/gone.conf" } };
    const diff = computePlan(
      makeState({ files }),
      makeState({ files }),
      makeFacts(),
      makeDeps({ target: { "/etc/foo.conf": "x\n" } }),
    );

    expect(diff.paths[0]?.change).toBe("unknown");
    expect(diff.paths[0]?.reason).toContain("/repo/files/gone.conf");
  });

  test("content 指定も UTF-8 のバイト列として比較する", () => {
    const same = { "/etc/a.conf": { content: "あいう\n" } };
    const diffSame = computePlan(
      makeState({ files: same }),
      makeState({ files: same }),
      makeFacts(),
      makeDeps({ target: { "/etc/a.conf": "あいう\n" } }),
    );
    expect(diffSame.paths).toEqual([]);

    const changed = { "/etc/a.conf": { content: "あいえ\n" } };
    const diffChanged = computePlan(
      makeState({ files: changed }),
      makeState({ files: changed }),
      makeFacts(),
      makeDeps({ target: { "/etc/a.conf": "あいう\n" } }),
    );
    expect(diffChanged.paths[0]?.change).toBe("modify");
  });

  test("mode / owner だけのずれは変更として扱わない", () => {
    const diff = computePlan(
      makeState({
        files: {
          "/etc/foo.conf": {
            src: "/repo/files/foo.conf",
            mode: "0600",
            owner: "root",
          },
        },
      }),
      makeState({
        files: {
          "/etc/foo.conf": {
            src: "/repo/files/foo.conf",
            mode: "0644",
            owner: "owner",
          },
        },
      }),
      makeFacts(),
      makeDeps({
        src: { "/repo/files/foo.conf": "same\n" },
        target: { "/etc/foo.conf": "same\n" },
      }),
    );

    expect(diff.paths).toEqual([]);
  });

  test("applied が content で next が src でも、中身が同じなら変更なし", () => {
    const diff = computePlan(
      makeState({ files: { "/etc/a.conf": { src: "/repo/files/a.conf" } } }),
      makeState({ files: { "/etc/a.conf": { content: "x\n" } } }),
      makeFacts(),
      makeDeps({
        src: { "/repo/files/a.conf": "x\n" },
        target: { "/etc/a.conf": "x\n" },
      }),
    );

    expect(diff.paths).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// dirs
// ---------------------------------------------------------------------------

describe("dir の差分", () => {
  test("add の fileCount は src 配下のファイル数", () => {
    const diff = computePlan(
      makeState({
        dirs: { "/home/owner/.config/hypr": { src: "/repo/files/hypr" } },
        origins: { dirs: { "/home/owner/.config/hypr": ["desktop/hypr"] } },
      }),
      makeState({}),
      makeFacts(),
      makeDeps({
        srcFiles: {
          "/repo/files/hypr": ["hyprland.conf", "keys.conf", "sub/theme.conf"],
        },
      }),
    );

    expect(diff.paths).toEqual([
      {
        kind: "dir",
        target: "/home/owner/.config/hypr",
        change: "add",
        fileCount: 3,
        modules: ["desktop/hypr"],
      },
    ]);
  });

  test("変更されたファイル数を数える", () => {
    const dirs = { "/home/owner/.config/hypr": { src: "/repo/files/hypr" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/hypr": ["a.conf", "b.conf", "sub/c.conf"] },
        src: {
          "/repo/files/hypr/a.conf": "A1",
          "/repo/files/hypr/b.conf": "B",
          "/repo/files/hypr/sub/c.conf": "C1",
        },
        target: {
          "/home/owner/.config/hypr/a.conf": "A0",
          "/home/owner/.config/hypr/b.conf": "B",
          // sub/c.conf は配置先に無い → 変更扱い
        },
      }),
    );

    expect(diff.paths).toEqual([
      {
        kind: "dir",
        target: "/home/owner/.config/hypr",
        change: "modify",
        fileCount: 2,
        modules: [],
      },
    ]);
  });

  test("全部同じなら配列に入らない", () => {
    const dirs = { "/home/owner/.config/hypr": { src: "/repo/files/hypr" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/hypr": ["a.conf"] },
        src: { "/repo/files/hypr/a.conf": "A" },
        target: { "/home/owner/.config/hypr/a.conf": "A" },
      }),
    );

    expect(diff.paths).toEqual([]);
  });

  test("読めない配置先だけなら unknown", () => {
    const dirs = { "/etc/secret.d": { src: "/repo/files/secret.d" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/secret.d": ["a.conf", "b.conf"] },
        src: {
          "/repo/files/secret.d/a.conf": "A",
          "/repo/files/secret.d/b.conf": "B",
        },
        target: {
          "/etc/secret.d/a.conf": UNREADABLE,
          "/etc/secret.d/b.conf": UNREADABLE,
        },
      }),
    );

    expect(diff.paths).toHaveLength(1);
    expect(diff.paths[0]?.change).toBe("unknown");
    expect(diff.paths[0]?.fileCount).toBe(2);
    expect(diff.paths[0]?.reason).toContain("要 sudo");
  });

  test("差分と読めない配置先が混ざれば modify + reason", () => {
    const dirs = { "/etc/mixed.d": { src: "/repo/files/mixed.d" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/mixed.d": ["a.conf", "b.conf"] },
        src: {
          "/repo/files/mixed.d/a.conf": "A1",
          "/repo/files/mixed.d/b.conf": "B",
        },
        target: {
          "/etc/mixed.d/a.conf": "A0",
          "/etc/mixed.d/b.conf": UNREADABLE,
        },
      }),
    );

    expect(diff.paths[0]?.change).toBe("modify");
    expect(diff.paths[0]?.fileCount).toBe(1);
    expect(diff.paths[0]?.reason).toContain("一部の配置先が読めない");
  });

  test("src と配置先が完全一致なら配列に入らない（削除候補も無い）", () => {
    const dirs = { "/home/owner/.config/hypr": { src: "/repo/files/hypr" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/hypr": ["a.conf", "sub/b.conf"] },
        src: {
          "/repo/files/hypr/a.conf": "A",
          "/repo/files/hypr/sub/b.conf": "B",
        },
        target: {
          "/home/owner/.config/hypr/a.conf": "A",
          "/home/owner/.config/hypr/sub/b.conf": "B",
        },
      }),
    );

    expect(diff.paths).toEqual([]);
  });

  test("配置先にだけあるファイルは削除候補として出る（中身が同一でも配列に入る）", () => {
    // `files/hypr/old.conf` を消した apply。内容が一致している他のファイルだけを
    // 見ていると「変更なし」になってしまうので、配置先側も列挙する。
    const dirs = { "/home/owner/.config/hypr": { src: "/repo/files/hypr" } };
    const diff = computePlan(
      makeState({
        dirs,
        origins: { dirs: { "/home/owner/.config/hypr": ["desktop/hypr"] } },
      }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/hypr": ["a.conf"] },
        src: { "/repo/files/hypr/a.conf": "A" },
        target: {
          "/home/owner/.config/hypr/a.conf": "A",
          "/home/owner/.config/hypr/old.conf": "OLD",
          "/home/owner/.config/hypr/sub/gone.conf": "G",
        },
      }),
    );

    expect(diff.paths).toHaveLength(1);
    expect(diff.paths[0]?.kind).toBe("dir");
    expect(diff.paths[0]?.change).toBe("modify");
    expect(diff.paths[0]?.fileCount).toBe(2);
    expect(diff.paths[0]?.modules).toEqual(["desktop/hypr"]);
    // 件数とファイル名、そして「消えるとは限らない」ことが分かる文面。
    expect(diff.paths[0]?.reason).toContain("old.conf");
    expect(diff.paths[0]?.reason).toContain("sub/gone.conf");
    expect(diff.paths[0]?.reason).toContain("decman が作ったファイルなら削除される");
    expect(diff.paths[0]?.reason).toContain("手で置いたファイルは残る");
  });

  test("内容の変更と削除候補が混ざれば fileCount は両方の合計", () => {
    const dirs = { "/home/owner/.config/hypr": { src: "/repo/files/hypr" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/hypr": ["a.conf", "b.conf"] },
        src: {
          "/repo/files/hypr/a.conf": "A1",
          "/repo/files/hypr/b.conf": "B",
        },
        target: {
          "/home/owner/.config/hypr/a.conf": "A0", // 変更 1 件
          "/home/owner/.config/hypr/b.conf": "B",
          "/home/owner/.config/hypr/old.conf": "OLD", // 削除候補 1 件
        },
      }),
    );

    expect(diff.paths[0]?.change).toBe("modify");
    expect(diff.paths[0]?.fileCount).toBe(2);
    expect(diff.paths[0]?.reason).toContain("old.conf");
  });

  test("削除候補が多いときは 5 件まで並べて残りは件数で出す", () => {
    const dirs = { "/etc/many.d": { src: "/repo/files/many.d" } };
    const stale: Record<string, string> = {};
    for (let i = 0; i < 7; i++) stale[`/etc/many.d/f${i}.conf`] = "x";

    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({ srcFiles: { "/repo/files/many.d": [] }, target: stale }),
    );

    expect(diff.paths[0]?.fileCount).toBe(7);
    expect(diff.paths[0]?.reason).toContain("7 件ある");
    expect(diff.paths[0]?.reason).toContain("他 2 件");
    expect(diff.paths[0]?.reason).not.toContain("f6.conf");
  });

  test("配置先のディレクトリを列挙できなければ unknown（黙って「削除なし」にしない）", () => {
    const dirs = { "/etc/locked.d": { src: "/repo/files/locked.d" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/locked.d": ["a.conf"] },
        src: { "/repo/files/locked.d/a.conf": "A" },
        // ファイル自体は読めるが（0711 のディレクトリ）、列挙はできない。
        target: { "/etc/locked.d/a.conf": "A" },
        targetFiles: { "/etc/locked.d": UNREADABLE },
      }),
    );

    expect(diff.paths).toHaveLength(1);
    expect(diff.paths[0]?.change).toBe("unknown");
    expect(diff.paths[0]?.reason).toContain("要 sudo");
    expect(diff.paths[0]?.reason).toContain("列挙できない");
  });

  test("列挙できなくても内容に差があれば modify のまま、列挙できないことは reason に出す", () => {
    const dirs = { "/etc/locked.d": { src: "/repo/files/locked.d" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/locked.d": ["a.conf"] },
        src: { "/repo/files/locked.d/a.conf": "A1" },
        target: { "/etc/locked.d/a.conf": "A0" },
        targetFiles: { "/etc/locked.d": UNREADABLE },
      }),
    );

    expect(diff.paths[0]?.change).toBe("modify");
    expect(diff.paths[0]?.fileCount).toBe(1);
    expect(diff.paths[0]?.reason).toContain("列挙できない");
  });

  test("ファイルが読めないのと列挙できないのが同時に起きても unknown", () => {
    const dirs = { "/etc/locked.d": { src: "/repo/files/locked.d" } };
    const diff = computePlan(
      makeState({ dirs }),
      makeState({ dirs }),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/locked.d": ["a.conf"] },
        src: { "/repo/files/locked.d/a.conf": "A" },
        target: { "/etc/locked.d/a.conf": UNREADABLE },
        targetFiles: { "/etc/locked.d": UNREADABLE },
      }),
    );

    expect(diff.paths[0]?.change).toBe("unknown");
    expect(diff.paths[0]?.reason).toContain("変更の有無を確認できない");
    expect(diff.paths[0]?.reason).toContain("列挙できない");
  });

  test("add の dir では配置先の既存ファイルを削除候補にしない", () => {
    // 新しく宣言した dir の配置先に手置きのファイルがあっても、decman は
    // all_files に入っていないので消さない。
    const diff = computePlan(
      makeState({ dirs: { "/etc/new.d": { src: "/repo/files/new.d" } } }),
      makeState({}),
      makeFacts(),
      makeDeps({
        srcFiles: { "/repo/files/new.d": ["a.conf"] },
        src: { "/repo/files/new.d/a.conf": "A" },
        target: { "/etc/new.d/handmade.conf": "H" },
      }),
    );

    expect(diff.paths).toEqual([
      {
        kind: "dir",
        target: "/etc/new.d",
        change: "add",
        fileCount: 1,
        modules: [],
      },
    ]);
  });

  test("remove の fileCount は配置先にあるファイル数（上限の見積もり）", () => {
    // src はもう宣言に無い（リポジトリを移していればパス自体も無効）ので、
    // 配置先を列挙して数える。
    const diff = computePlan(
      makeState({}),
      makeState({
        dirs: { "/home/owner/.config/old": { src: "/repo/files/old" } },
        origins: { dirs: { "/home/owner/.config/old": ["legacy"] } },
      }),
      makeFacts(),
      makeDeps({
        target: {
          "/home/owner/.config/old/a.conf": "A",
          "/home/owner/.config/old/b.conf": "B",
          "/home/owner/.config/old/sub/c.conf": "C",
        },
      }),
    );

    expect(diff.paths).toHaveLength(1);
    expect(diff.paths[0]?.change).toBe("remove");
    expect(diff.paths[0]?.fileCount).toBe(3);
    expect(diff.paths[0]?.modules).toEqual(["legacy"]);
    expect(diff.paths[0]?.reason).toContain("最大 3 件");
    expect(diff.paths[0]?.reason).toContain("手で置いたファイルは残る");
  });

  test("remove で配置先を列挙できなければ 0 のまま、理由を入れる", () => {
    const diff = computePlan(
      makeState({}),
      makeState({ dirs: { "/etc/locked.d": { src: "/repo/files/locked.d" } } }),
      makeFacts(),
      makeDeps({ targetFiles: { "/etc/locked.d": UNREADABLE } }),
    );

    expect(diff.paths[0]?.fileCount).toBe(0);
    expect(diff.paths[0]?.change).toBe("remove");
    expect(diff.paths[0]?.reason).toBe(
      "配置先のディレクトリを列挙できないため、削除されるファイル数が数えられない（要 sudo）",
    );
  });

  test("remove で配置先が存在しなければ 0 で、免責も付かない", () => {
    const diff = computePlan(
      makeState({}),
      makeState({ dirs: { "/etc/gone.d": { src: "/repo/files/gone.d" } } }),
      makeFacts(),
      makeDeps({}),
    );

    expect(diff.paths).toEqual([
      {
        kind: "dir",
        target: "/etc/gone.d",
        change: "remove",
        fileCount: 0,
        modules: [],
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// symlinks
// ---------------------------------------------------------------------------

describe("symlink の差分", () => {
  test("リンク先が違えば modify", () => {
    const symlinks = { "/etc/localtime": { target: "/usr/share/zoneinfo/A" } };
    const diff = computePlan(
      makeState({ symlinks }),
      makeState({
        symlinks: { "/etc/localtime": { target: "/usr/share/zoneinfo/B" } },
      }),
      makeFacts(),
      makeDeps({ links: { "/etc/localtime": "/usr/share/zoneinfo/B" } }),
    );

    expect(diff.paths).toEqual([
      {
        kind: "symlink",
        target: "/etc/localtime",
        change: "modify",
        fileCount: 1,
        modules: [],
      },
    ]);
  });

  test("リンク先が一致すれば配列に入らない（宣言が変わっても現状が合っていればよい）", () => {
    const diff = computePlan(
      makeState({
        symlinks: { "/etc/localtime": { target: "/usr/share/zoneinfo/A" } },
      }),
      makeState({
        symlinks: { "/etc/localtime": { target: "/usr/share/zoneinfo/B" } },
      }),
      makeFacts(),
      makeDeps({ links: { "/etc/localtime": "/usr/share/zoneinfo/A" } }),
    );

    expect(diff.paths).toEqual([]);
  });

  test("リンクでない / 存在しないなら modify", () => {
    const symlinks = { "/etc/localtime": { target: "/usr/share/zoneinfo/A" } };
    const diff = computePlan(
      makeState({ symlinks }),
      makeState({ symlinks }),
      makeFacts(),
      makeDeps({}),
    );

    expect(diff.paths[0]?.change).toBe("modify");
  });

  test("add と remove", () => {
    const diff = computePlan(
      makeState({
        symlinks: { "/etc/new-link": { target: "/run/x" } },
        origins: { symlinks: { "/etc/new-link": ["m1"] } },
      }),
      makeState({
        symlinks: { "/etc/old-link": { target: "/run/y" } },
        origins: { symlinks: { "/etc/old-link": ["m0"] } },
      }),
      makeFacts(),
      makeDeps({}),
    );

    expect(diff.paths).toEqual([
      {
        kind: "symlink",
        target: "/etc/new-link",
        change: "add",
        fileCount: 1,
        modules: ["m1"],
      },
      {
        kind: "symlink",
        target: "/etc/old-link",
        change: "remove",
        fileCount: 1,
        modules: ["m0"],
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// NF-8 可搬性
// ---------------------------------------------------------------------------

describe("NF-8: src のパスで判定しない", () => {
  test("リポジトリを移して src が全部変わっても、中身が同じなら変更なし", () => {
    // 開発機の ~/dev/private/cli/dot から Arch の ~/dotfiles へ clone した想定。
    const oldRoot = "/home/owner/dev/private/cli/dot/files";
    const newRoot = "/home/owner/dotfiles/files";

    const applied = makeState({
      files: {
        "/etc/a.conf": { src: `${oldRoot}/a.conf` },
        "/etc/b.conf": { src: `${oldRoot}/b.conf` },
      },
      dirs: { "/home/owner/.config/hypr": { src: `${oldRoot}/hypr` } },
      symlinks: { "/etc/localtime": { target: "/usr/share/zoneinfo/Asia/Tokyo" } },
    });
    const next = makeState({
      files: {
        "/etc/a.conf": { src: `${newRoot}/a.conf` },
        "/etc/b.conf": { src: `${newRoot}/b.conf` },
      },
      dirs: { "/home/owner/.config/hypr": { src: `${newRoot}/hypr` } },
      symlinks: { "/etc/localtime": { target: "/usr/share/zoneinfo/Asia/Tokyo" } },
    });

    const diff = computePlan(
      next,
      applied,
      makeFacts(),
      makeDeps({
        // 古い src はもう存在しない（= 読めない）。
        src: {
          [`${newRoot}/a.conf`]: "A\n",
          [`${newRoot}/b.conf`]: "B\n",
          [`${newRoot}/hypr/hyprland.conf`]: "H\n",
        },
        srcFiles: { [`${newRoot}/hypr`]: ["hyprland.conf"] },
        target: {
          "/etc/a.conf": "A\n",
          "/etc/b.conf": "B\n",
          "/home/owner/.config/hypr/hyprland.conf": "H\n",
        },
        links: { "/etc/localtime": "/usr/share/zoneinfo/Asia/Tokyo" },
      }),
    );

    expect(diff.paths).toEqual([]);
  });

  test("src のパスが同じでも中身が変わっていれば modify（判定が中身であることの裏取り）", () => {
    const files = { "/etc/a.conf": { src: "/repo/files/a.conf" } };
    const diff = computePlan(
      makeState({ files }),
      makeState({ files }),
      makeFacts(),
      makeDeps({
        src: { "/repo/files/a.conf": "A1\n" },
        target: { "/etc/a.conf": "A0\n" },
      }),
    );

    expect(diff.paths[0]?.change).toBe("modify");
  });
});

// ---------------------------------------------------------------------------
// 決定性
// ---------------------------------------------------------------------------

describe("NF-4: 返り値の順序が決定的", () => {
  const fsForOrder = makeDeps({
    srcFiles: { "/repo/files/d": ["x"] },
    src: { "/repo/files/d/x": "X" },
  });

  test("paths は target の昇順で、kind ごとにまとめない", () => {
    const diff = computePlan(
      makeState({
        files: {
          "/etc/zzz.conf": { content: "z" },
          "/etc/aaa.conf": { content: "a" },
        },
        dirs: { "/etc/mmm.d": { src: "/repo/files/d" } },
        symlinks: {
          "/etc/bbb-link": { target: "/run/b" },
          "/etc/yyy-link": { target: "/run/y" },
        },
      }),
      makeState({}),
      makeFacts(),
      fsForOrder,
    );

    expect(diff.paths.map((p) => p.target)).toEqual([
      "/etc/aaa.conf",
      "/etc/bbb-link",
      "/etc/mmm.d",
      "/etc/yyy-link",
      "/etc/zzz.conf",
    ]);
  });

  test("宣言の挿入順が違っても結果は同一", () => {
    const makeInput = (reverse: boolean): StateInput => {
      const files: Record<string, StateFile> = {};
      const entries: [string, StateFile][] = [
        ["/etc/a.conf", { content: "a" }],
        ["/etc/b.conf", { content: "b" }],
        ["/etc/c.conf", { content: "c" }],
      ];
      for (const [k, v] of reverse ? [...entries].reverse() : entries) {
        files[k] = v;
      }
      return {
        files,
        pacman: reverse ? ["vim", "git"] : ["git", "vim"],
        units: reverse ? ["b.service", "a.service"] : ["a.service", "b.service"],
        userUnits: reverse
          ? { b: ["u2.service"], a: ["u1.service"] }
          : { a: ["u1.service"], b: ["u2.service"] },
      };
    };

    const facts = makeFacts({
      explicitNative: ["nano", "git"],
      depPackages: ["lib1", "lib2"],
      requiredBy: { lib1: ["lib2"], lib2: [] },
    });

    const a = computePlan(makeState(makeInput(false)), null, facts, fsForOrder);
    const b = computePlan(makeState(makeInput(true)), null, facts, fsForOrder);

    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("同じ target に別 kind が来たら remove と add の 2 行になる", () => {
    const diff = computePlan(
      makeState({ dirs: { "/etc/thing": { src: "/repo/files/d" } } }),
      makeState({ files: { "/etc/thing": { content: "x" } } }),
      makeFacts(),
      fsForOrder,
    );

    expect(diff.paths.map((p) => [p.kind, p.change])).toEqual([
      ["file", "remove"],
      ["dir", "add"],
    ]);
  });
});
