/**
 * lib/validate.ts のテスト（plan.md Phase 1 の完了条件）。
 *
 * V-1 〜 V-10 のそれぞれについて「違反するケース」と「違反しないケース」を書く。
 * MergeResult は基本的に手で組み立てる（validate は MergeResult を引数で
 * 受け取るので、merge の実装と独立にテストできる）。
 *
 * **ただし末尾の「merge との結合テスト」だけは lib/merge.ts に依存する。**
 * 手書きの placements には、実際の merge が作る値と食い違っていても気づけない
 * という弱点がある。実際にあった事故:
 * - kind をまたいだ衝突（V-3）のテストが手書きの別 fingerprint（"f" と "s"）を
 *   渡していたため、`files` と `dirs` に同じ src を書くと fingerprint が一致して
 *   V-3 がすり抜ける、という抜け穴を隠していた。
 * - V-5 の src は merge が `path.join(repoRoot, "files", rawSrc)` で解決するので、
 *   `files/` の外へ出るかは rawSrc と absSrc の関係を実経路で見ないと検証できない。
 * これらは merge() を通した結合テストでだけ落ちるので、依存を承知で置いている。
 */

import { describe, expect, test } from "bun:test";

import { merge } from "../lib/merge.ts";
import { validate } from "../lib/validate.ts";
import {
  AUR_BUILD_DIR,
  DEFAULT_REQUIRED_AUR,
  DEFAULT_REQUIRED_PACMAN,
  EXECUTION_ORDER,
  STATE_VERSION,
  defineModule,
} from "../lib/types.ts";
import type {
  Host,
  MergeResult,
  Module,
  Origins,
  Placement,
  State,
  StateFile,
  StateSymlink,
  ValidateDeps,
  Violation,
  ViolationId,
} from "../lib/types.ts";

// ---------------------------------------------------------------------------
// ヘルパー
// ---------------------------------------------------------------------------

const USER = "u";
const HOME = "/home/u";

function makeOrigins(partial: Partial<Origins> = {}): Origins {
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
    ...partial,
  };
}

/** 違反ゼロの最小 State。必要な部分だけ上書きして使う。 */
function makeState(partial: Partial<State> = {}): State {
  return {
    version: STATE_VERSION,
    host: { user: USER, home: HOME },
    pacman: [],
    aur: [],
    ignore: { pacman: [], aur: [] },
    units: [],
    userUnits: { [USER]: [] },
    files: {},
    dirs: {},
    symlinks: {},
    origins: makeOrigins(),
    decman: {
      executionOrder: [...EXECUTION_ORDER],
      aurBuildDir: AUR_BUILD_DIR,
    },
    ...partial,
  };
}

/**
 * 必須パッケージは既定で空にする。V-7 を見ないテストに V-7 のノイズが
 * 混ざらないようにするため（V-7 のテストだけが明示的に指定する）。
 */
function makeHost(partial: Partial<Host> = {}): Host {
  return {
    user: USER,
    home: HOME,
    modules: [],
    requiredPacman: [],
    requiredAur: [],
    ...partial,
  };
}

type PlacementInput = {
  kind?: Placement["kind"];
  target: string;
  module: string;
  /** 省略すると target から作る（同じ target の重複宣言は同一指紋になる）。 */
  fingerprint?: string;
  absSrc?: string;
  rawSrc?: string;
};

function placement(p: PlacementInput): Placement {
  const out: Placement = {
    kind: p.kind ?? "file",
    target: p.target,
    module: p.module,
    fingerprint: p.fingerprint ?? `fp:${p.target}`,
  };
  if (p.absSrc !== undefined) out.absSrc = p.absSrc;
  if (p.rawSrc !== undefined) out.rawSrc = p.rawSrc;
  return out;
}

function makeResult(
  state: State,
  placements: Placement[] = [],
): MergeResult {
  return { state, placements };
}

/** 全部存在する（V-5 を黙らせる）。 */
const depsAllExist: ValidateDeps = { srcExists: () => true };
/** 何も存在しない。「存在チェックをしない」ことの確認に使う。 */
const depsNoneExist: ValidateDeps = { srcExists: () => false };
function depsOnly(existing: string[]): ValidateDeps {
  const set = new Set(existing);
  return { srcExists: (p) => set.has(p) };
}

function ids(violations: Violation[]): ViolationId[] {
  return violations.map((v) => v.id);
}

function onlyId(violations: Violation[], id: ViolationId): Violation[] {
  return violations.filter((v) => v.id === id);
}

function file(entry: StateFile = {}): StateFile {
  return entry;
}

function symlink(target: string): StateSymlink {
  return { target };
}

// ---------------------------------------------------------------------------
// V-1: 同じパッケージが pacman と aur の両方にある
// ---------------------------------------------------------------------------

describe("V-1 pacman と aur の重複", () => {
  test("両方にあると違反", () => {
    const state = makeState({
      pacman: ["docker", "vim"],
      aur: ["docker"],
      origins: makeOrigins({
        pacman: { docker: ["dev/docker"], vim: ["base/editor"] },
        aur: { docker: ["dev/aur"] },
      }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-1"]);
    expect(got[0]!.value).toBe("docker");
    expect(got[0]!.field).toBe("pacman");
    // 関係するモジュールを全部、ソートして入れる（NF-6）。
    expect(got[0]!.modules).toEqual(["dev/aur", "dev/docker"]);
    expect(got[0]!.message).toContain("docker");
    expect(got[0]!.message).toContain("dev/docker");
  });

  test("別々のパッケージなら違反しない", () => {
    const state = makeState({ pacman: ["docker"], aur: ["yay"] });
    expect(validate(makeResult(state), makeHost(), depsAllExist)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-2: 宣言したパッケージが ignore にも入っている
// ---------------------------------------------------------------------------

describe("V-2 宣言と ignore の重複", () => {
  test("pacman と ignore.pacman の重複は違反", () => {
    const state = makeState({
      pacman: ["vim"],
      ignore: { pacman: ["vim"], aur: [] },
      origins: makeOrigins({
        pacman: { vim: ["base/editor"] },
        ignorePacman: { vim: ["base/ignore"] },
      }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-2"]);
    expect(got[0]!.field).toBe("ignore.pacman");
    expect(got[0]!.value).toBe("vim");
    expect(got[0]!.modules).toEqual(["base/editor", "base/ignore"]);
  });

  test("aur と ignore.aur の重複は違反", () => {
    const state = makeState({
      aur: ["yay"],
      ignore: { pacman: [], aur: ["yay"] },
      origins: makeOrigins({
        aur: { yay: ["dev/aur"] },
        ignoreAur: { yay: ["dev/aur"] },
      }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-2"]);
    expect(got[0]!.field).toBe("ignore.aur");
    expect(got[0]!.value).toBe("yay");
    expect(got[0]!.modules).toEqual(["dev/aur"]);
  });

  test("pacman × ignore.aur の交差は見ない", () => {
    // decman は native / foreign を厳密に分けており ignore も別管理なので、
    // 交差は違反にしない（docs/decman-notes.md §5）。
    const state = makeState({
      pacman: ["vim"],
      aur: ["yay"],
      ignore: { pacman: ["yay"], aur: ["vim"] },
    });
    expect(validate(makeResult(state), makeHost(), depsAllExist)).toEqual([]);
  });

  test("別々のパッケージなら違反しない", () => {
    const state = makeState({
      pacman: ["vim"],
      ignore: { pacman: ["nano"], aur: [] },
    });
    expect(validate(makeResult(state), makeHost(), depsAllExist)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-3: 同じ配置先に異なる中身
// ---------------------------------------------------------------------------

describe("V-3 配置先の衝突", () => {
  test("同じ配置先で fingerprint が違えば違反", () => {
    const target = `${HOME}/.config/a.conf`;
    const got = validate(
      makeResult(makeState(), [
        placement({ target, module: "desktop/hyprland", fingerprint: "f1" }),
        placement({ target, module: "dev/docker", fingerprint: "f2" }),
      ]),
      makeHost(),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-3"]);
    expect(got[0]!.value).toBe(target);
    expect(got[0]!.field).toBe("files");
    expect(got[0]!.modules).toEqual(["desktop/hyprland", "dev/docker"]);
    expect(got[0]!.message).toContain(target);
    expect(got[0]!.message).toContain("desktop/hyprland");
    expect(got[0]!.message).toContain("dev/docker");
  });

  test("fingerprint が全部同じなら違反しない（重複宣言は許す）", () => {
    const target = `${HOME}/.config/a.conf`;
    const got = validate(
      makeResult(makeState(), [
        placement({ target, module: "desktop/hyprland", fingerprint: "same" }),
        placement({ target, module: "dev/docker", fingerprint: "same" }),
        placement({ target, module: "base/core", fingerprint: "same" }),
      ]),
      makeHost(),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });

  test("kind が食い違えば fingerprint が同じでも違反", () => {
    // 手書きで同じ fingerprint を渡しても落ちること。実経路（merge で
    // files と dirs に同じ src を書くと指紋が一致する）は末尾の結合テストで見る。
    const target = `${HOME}/.config/b.conf`;
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "file", target, module: "m/file", fingerprint: "same" }),
        placement({
          kind: "symlink",
          target,
          module: "m/link",
          fingerprint: "same",
        }),
      ]),
      makeHost(),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-3"]);
    expect(got[0]!.value).toBe(target);
    expect(got[0]!.modules).toEqual(["m/file", "m/link"]);
    expect(got[0]!.message).toContain("files");
    expect(got[0]!.message).toContain("symlinks");
  });

  test("別々の配置先なら違反しない", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({ target: `${HOME}/.config/a.conf`, module: "m/a" }),
        placement({ target: `${HOME}/.config/b.conf`, module: "m/b" }),
      ]),
      makeHost(),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-3: モジュール名の重複（types.ts の Module.name は「必須。一意。」）
// ---------------------------------------------------------------------------

describe("V-3 モジュール名の重複", () => {
  function hostWithNames(...names: string[]): Host {
    return makeHost({ modules: names.map((name) => defineModule({ name })) });
  }

  test("同じ name のモジュールが 2 つあると違反", () => {
    const got = validate(
      makeResult(makeState()),
      hostWithNames("dev/docker", "system/base", "dev/docker"),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-3"]);
    expect(got[0]!.field).toBe("name");
    expect(got[0]!.value).toBe("dev/docker");
    expect(got[0]!.modules).toEqual(["dev/docker"]);
    expect(got[0]!.message).toContain("dev/docker");
    expect(got[0]!.message).toContain("2");
  });

  test("3 つ以上あっても 1 件で、件数を message に入れる", () => {
    const got = validate(
      makeResult(makeState()),
      hostWithNames("m/a", "m/a", "m/a"),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-3"]);
    expect(got[0]!.message).toContain("3");
  });

  test("重複が複数あれば value の昇順で並ぶ（決定的）", () => {
    const got = validate(
      makeResult(makeState()),
      hostWithNames("z/dup", "a/dup", "z/dup", "a/dup", "unique"),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-3", "V-3"]);
    expect(got.map((v) => v.value)).toEqual(["a/dup", "z/dup"]);
  });

  test("name が全部違えば違反しない", () => {
    const got = validate(
      makeResult(makeState()),
      hostWithNames("system/base", "system/boot", "dev/docker"),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });

  test("モジュールが 1 つでも 0 個でも違反しない", () => {
    expect(validate(makeResult(makeState()), hostWithNames("m/a"), depsAllExist)).toEqual(
      [],
    );
    expect(validate(makeResult(makeState()), hostWithNames(), depsAllExist)).toEqual([]);
  });

  test("配置先の衝突と同時に出ても ID は V-3 で、field で区別できる", () => {
    const target = `${HOME}/.config/a.conf`;
    const got = validate(
      makeResult(makeState(), [
        placement({ target, module: "m/dup", fingerprint: "f1" }),
        placement({ target, module: "m/dup", fingerprint: "f2" }),
      ]),
      hostWithNames("m/dup", "m/dup"),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-3", "V-3"]);
    // value の昇順: "/home/u/.config/a.conf" < "m/dup"
    expect(got.map((v) => v.field)).toEqual(["files", "name"]);
  });
});

// ---------------------------------------------------------------------------
// V-4: 管理対象ディレクトリの内側の配置先
// ---------------------------------------------------------------------------

describe("V-4 dir の内側の配置先", () => {
  const dir = `${HOME}/.config/hypr`;

  test("dir の内側に file があると違反", () => {
    const inner = `${dir}/a.conf`;
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "dir", target: dir, module: "desktop/hyprland" }),
        placement({ kind: "file", target: inner, module: "dev/docker" }),
      ]),
      makeHost(),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-4"]);
    expect(got[0]!.value).toBe(inner);
    expect(got[0]!.field).toBe("files");
    expect(got[0]!.modules).toEqual(["desktop/hyprland", "dev/docker"]);
    expect(got[0]!.message).toContain(dir);
    expect(got[0]!.message).toContain(inner);
  });

  test("dir の内側に dir があっても違反", () => {
    const inner = `${dir}/sub`;
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "dir", target: dir, module: "m/outer" }),
        placement({ kind: "dir", target: inner, module: "m/inner" }),
      ]),
      makeHost(),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-4"]);
    expect(got[0]!.value).toBe(inner);
    expect(got[0]!.field).toBe("dirs");
  });

  test("dir の内側に symlink があっても違反", () => {
    const inner = `${dir}/link`;
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "dir", target: dir, module: "m/outer" }),
        placement({ kind: "symlink", target: inner, module: "m/link" }),
      ]),
      makeHost(),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-4"]);
    expect(got[0]!.field).toBe("symlinks");
  });

  test("dir 自身のパスは違反にしない（V-3 の担当）", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "dir", target: dir, module: "m/a" }),
        // 同じパス・同じ指紋の重複宣言。V-3 も V-4 も立たない。
        placement({ kind: "dir", target: dir, module: "m/b" }),
      ]),
      makeHost(),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });

  test("接頭辞が共通なだけの別パスは違反にしない", () => {
    // startsWith だけで判定すると ~/.config/hyprland.conf を
    // ~/.config/hypr の内側だと誤検出する。
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "dir", target: dir, module: "desktop/hyprland" }),
        placement({
          kind: "file",
          target: `${HOME}/.config/hyprland.conf`,
          module: "desktop/hyprland",
        }),
        placement({
          kind: "file",
          target: `${HOME}/.config/hyprpaper.conf`,
          module: "desktop/hyprland",
        }),
      ]),
      makeHost(),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });

  test("末尾スラッシュつきの dir でも接頭辞だけの別パスは誤検出しない", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "dir", target: `${dir}/`, module: "m/a" }),
        placement({
          kind: "file",
          target: `${HOME}/.config/hyprland.conf`,
          module: "m/a",
        }),
      ]),
      makeHost(),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });

  test("dir の外側のパスは違反にしない", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "dir", target: dir, module: "m/a" }),
        placement({
          kind: "file",
          target: `${HOME}/.config/waybar/config`,
          module: "m/b",
        }),
        placement({ kind: "file", target: "/etc/hosts", module: "m/c" }),
      ]),
      makeHost(),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });

  test("内側のパスに複数の kind が来ても結果は入力順に依存しない", () => {
    const inner = `${dir}/a.conf`;
    const placements = [
      placement({ kind: "dir", target: dir, module: "m/outer" }),
      placement({
        kind: "file",
        target: inner,
        module: "m/file",
        fingerprint: "same",
      }),
      placement({
        kind: "symlink",
        target: inner,
        module: "m/link",
        fingerprint: "same",
      }),
    ];
    const forward = validate(
      makeResult(makeState(), placements),
      makeHost(),
      depsAllExist,
    );
    const backward = validate(
      makeResult(makeState(), [...placements].reverse()),
      makeHost(),
      depsAllExist,
    );

    // 同じ配置先に file と symlink があるので V-3 も立つ（指紋が同じでも
    // kind が食い違えば違反。V-3 のテストを参照）。ここで見たいのは V-4 の
    // 中身が入力順に依存しないこと。
    expect(ids(forward)).toEqual(["V-3", "V-4"]);
    const v4 = onlyId(forward, "V-4");
    expect(v4).toHaveLength(1);
    expect(v4[0]!.value).toBe(inner);
    expect(v4[0]!.modules).toEqual(["m/file", "m/link", "m/outer"]);
    expect(JSON.stringify(backward)).toBe(JSON.stringify(forward));
  });

  test("dir が無ければ入れ子のパスでも違反しない", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "file", target: `${dir}/a.conf`, module: "m/a" }),
        placement({ kind: "file", target: `${dir}/b.conf`, module: "m/a" }),
      ]),
      makeHost(),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-5: src が存在しない
// ---------------------------------------------------------------------------

describe("V-5 src の存在", () => {
  const absSrc = "/repo/files/vimrc";

  test("src が無いと違反", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({
          kind: "file",
          target: `${HOME}/.vimrc`,
          module: "base/editor",
          absSrc,
          rawSrc: "vimrc",
        }),
      ]),
      makeHost(),
      depsNoneExist,
    );

    expect(ids(got)).toEqual(["V-5"]);
    expect(got[0]!.value).toBe(absSrc);
    expect(got[0]!.field).toBe("files");
    expect(got[0]!.modules).toEqual(["base/editor"]);
    expect(got[0]!.message).toContain("vimrc");
    expect(got[0]!.message).toContain(`${HOME}/.vimrc`);
  });

  test("dir の src が無くても違反（field は dirs）", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({
          kind: "dir",
          target: `${HOME}/.config/hypr`,
          module: "desktop/hyprland",
          absSrc: "/repo/files/hypr",
          rawSrc: "hypr",
        }),
      ]),
      makeHost(),
      depsNoneExist,
    );

    expect(ids(got)).toEqual(["V-5"]);
    expect(got[0]!.field).toBe("dirs");
  });

  test("src があれば違反しない", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({
          kind: "file",
          target: `${HOME}/.vimrc`,
          module: "base/editor",
          absSrc,
          rawSrc: "vimrc",
        }),
      ]),
      makeHost(),
      depsOnly([absSrc]),
    );
    expect(got).toEqual([]);
  });

  test("repoFile() の symlink は存在を確認する", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({
          kind: "symlink",
          target: `${HOME}/.config/hypr`,
          module: "m/link",
          absSrc: "/repo/files/config/hypr",
          rawSrc: "config/hypr",
        }),
      ]),
      makeHost(),
      depsNoneExist,
    );
    expect(got.map((v) => [v.id, v.field])).toEqual([["V-5", "symlinks"]]);
  });

  test("絶対パスで書いた symlink には適用しない", () => {
    // リンク先は実行時にしか存在しないことがある。srcExists が常に false でも
    // symlink は V-5 にならない。merge は絶対パスのリンク先に rawSrc を付けない。
    const got = validate(
      makeResult(makeState(), [
        placement({
          kind: "symlink",
          target: `${HOME}/.config/link`,
          module: "m/link",
          absSrc: "/run/user/1000/thing",
        }),
      ]),
      makeHost(),
      depsNoneExist,
    );
    expect(got).toEqual([]);
  });

  test("content 指定（absSrc なし）は検査しない", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({
          kind: "file",
          target: `${HOME}/.config/inline.conf`,
          module: "m/inline",
        }),
      ]),
      makeHost(),
      depsNoneExist,
    );
    expect(got).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-6: 配置先が絶対パスでない
// ---------------------------------------------------------------------------

describe("V-6 配置先の絶対パス", () => {
  test("相対パスの配置先は違反", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({
          kind: "file",
          target: ".config/a.conf",
          module: "desktop/hyprland",
        }),
      ]),
      makeHost(),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-6"]);
    expect(got[0]!.value).toBe(".config/a.conf");
    expect(got[0]!.field).toBe("files");
    expect(got[0]!.modules).toEqual(["desktop/hyprland"]);
  });

  test("展開されずに残った ~ も違反", () => {
    const got = validate(
      makeResult(makeState(), [
        placement({ kind: "dir", target: "~/.config/hypr", module: "m/a" }),
        placement({ kind: "symlink", target: "relative/link", module: "m/b" }),
      ]),
      makeHost(),
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-6", "V-6"]);
    // 同じ ID の中では value の昇順。
    expect(got.map((v) => v.value)).toEqual(["relative/link", "~/.config/hypr"]);
    expect(got.map((v) => v.field)).toEqual(["symlinks", "dirs"]);
  });

  test("state のキーだけにある相対パスも拾う", () => {
    const state = makeState({
      files: { "etc/foo.conf": file({ content: "x" }) },
      origins: makeOrigins({ files: { "etc/foo.conf": ["m/a"] } }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-6"]);
    expect(got[0]!.value).toBe("etc/foo.conf");
    expect(got[0]!.modules).toEqual(["m/a"]);
  });

  test("絶対パスなら違反しない", () => {
    const state = makeState({
      files: { "/etc/hosts": file({ content: "x" }) },
      dirs: {},
      symlinks: {},
    });
    const got = validate(
      makeResult(state, [
        placement({ kind: "file", target: "/etc/hosts", module: "m/a" }),
        placement({
          kind: "dir",
          target: `${HOME}/.config/hypr`,
          module: "m/a",
        }),
      ]),
      makeHost(),
      depsAllExist,
    );
    expect(got).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-7: 必須パッケージ
// ---------------------------------------------------------------------------

describe("V-7 必須パッケージ", () => {
  test("欠けていると違反（1 パッケージ 1 件）", () => {
    const host = makeHost({
      requiredPacman: ["git", "sudo", "linux"],
      requiredAur: ["decman"],
    });
    const state = makeState({ pacman: ["sudo"], aur: [] });
    const got = validate(makeResult(state), host, depsAllExist);

    expect(onlyId(got, "V-7")).toHaveLength(3);
    expect(got.map((v) => v.value)).toEqual(["decman", "git", "linux"]);
    expect(got.map((v) => v.field)).toEqual(["aur", "pacman", "pacman"]);
    // どこにも宣言されていないので modules は空。message で補う（NF-6）。
    for (const v of got) {
      expect(v.modules).toEqual([]);
      expect(v.message).toContain(v.value!);
    }
  });

  test("required が未指定なら既定リストを使う", () => {
    const missing = "git";
    const state = makeState({
      pacman: DEFAULT_REQUIRED_PACMAN.filter((p) => p !== missing),
      aur: [...DEFAULT_REQUIRED_AUR],
    });
    const host = makeHost({ requiredPacman: undefined, requiredAur: undefined });
    const got = validate(makeResult(state), host, depsAllExist);

    expect(ids(got)).toEqual(["V-7"]);
    expect(got[0]!.value).toBe(missing);
    expect(got[0]!.field).toBe("pacman");
  });

  test("既定の aur（decman）が無ければ違反", () => {
    const state = makeState({
      pacman: [...DEFAULT_REQUIRED_PACMAN],
      aur: [],
    });
    const host = makeHost({ requiredPacman: undefined, requiredAur: undefined });
    const got = validate(makeResult(state), host, depsAllExist);

    expect(ids(got)).toEqual(["V-7"]);
    expect(got[0]!.value).toBe("decman");
    expect(got[0]!.field).toBe("aur");
  });

  test("全部揃っていれば違反しない（既定リスト）", () => {
    const state = makeState({
      pacman: [...DEFAULT_REQUIRED_PACMAN],
      aur: [...DEFAULT_REQUIRED_AUR],
    });
    const host = makeHost({ requiredPacman: undefined, requiredAur: undefined });
    expect(validate(makeResult(state), host, depsAllExist)).toEqual([]);
  });

  test("host で上書きしたリストが使われる", () => {
    const state = makeState({ pacman: ["git"], aur: ["yay"] });
    const host = makeHost({ requiredPacman: ["git"], requiredAur: ["yay"] });
    expect(validate(makeResult(state), host, depsAllExist)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-8: ユニット名
// ---------------------------------------------------------------------------

describe("V-8 ユニット名のサフィックス", () => {
  test("サフィックスが無いと違反（units）", () => {
    const state = makeState({
      units: ["docker"],
      origins: makeOrigins({ units: { docker: ["dev/docker"] } }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-8"]);
    expect(got[0]!.field).toBe("units");
    expect(got[0]!.value).toBe("docker");
    expect(got[0]!.modules).toEqual(["dev/docker"]);
    expect(got[0]!.message).toContain("docker");
  });

  test("サフィックスが無いと違反（userUnits）", () => {
    const state = makeState({
      userUnits: { [USER]: ["syncthing", "ok.timer"] },
      origins: makeOrigins({ userUnits: { syncthing: ["desktop/sync"] } }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-8"]);
    expect(got[0]!.field).toBe("userUnits");
    expect(got[0]!.value).toBe("syncthing");
    expect(got[0]!.modules).toEqual(["desktop/sync"]);
    expect(got[0]!.message).toContain(USER);
  });

  test("userUnits は全ユーザー分を検査する", () => {
    const state = makeState({
      userUnits: { [USER]: ["bad1"], other: ["bad2"] },
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-8", "V-8"]);
    expect(got.map((v) => v.value)).toEqual(["bad1", "bad2"]);
  });

  test("似ているだけの拡張子も違反", () => {
    const state = makeState({ units: ["docker.service.bak", "foo.svc"] });
    const got = validate(makeResult(state), makeHost(), depsAllExist);
    expect(ids(got)).toEqual(["V-8", "V-8"]);
  });

  test("許されたサフィックスなら違反しない", () => {
    const state = makeState({
      units: [
        "docker.service",
        "fstrim.timer",
        "docker.socket",
        "systemd-ask-password-wall.path",
        "mnt-data.mount",
        "multi-user.target",
        "proc-sys-fs-binfmt_misc.automount",
        "user.slice",
        "dev-sda2.swap",
      ],
      userUnits: { [USER]: ["pipewire.service"] },
    });
    expect(validate(makeResult(state), makeHost(), depsAllExist)).toEqual([]);
  });

  test("インスタンス名つき foo@bar.service とテンプレート foo@.service は許可", () => {
    const state = makeState({
      units: ["getty@tty1.service", "foo@.service"],
      userUnits: { [USER]: ["app@main.timer"] },
    });
    expect(validate(makeResult(state), makeHost(), depsAllExist)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-9: パッケージ名の命名規則
// ---------------------------------------------------------------------------

describe("V-9 パッケージ名", () => {
  test("使えない文字は違反", () => {
    const state = makeState({
      pacman: ["Docker"],
      origins: makeOrigins({ pacman: { Docker: ["dev/docker"] } }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-9"]);
    expect(got[0]!.field).toBe("pacman");
    expect(got[0]!.value).toBe("Docker");
    expect(got[0]!.modules).toEqual(["dev/docker"]);
  });

  test("ハイフン始まり・ドット始まりは違反", () => {
    const state = makeState({
      pacman: ["-bad"],
      aur: [".hidden"],
      origins: makeOrigins({
        pacman: { "-bad": ["m/a"] },
        aur: { ".hidden": ["m/b"] },
      }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(onlyId(got, "V-9")).toHaveLength(2);
    expect(got.map((v) => v.value)).toEqual(["-bad", ".hidden"]);
    expect(got.map((v) => v.field)).toEqual(["pacman", "aur"]);
    expect(got[0]!.message).toContain("ハイフン");
    expect(got[1]!.message).toContain("ドット");
  });

  test("ignore 側も検査する", () => {
    const state = makeState({
      ignore: { pacman: ["Bad Name"], aur: ["nope!"] },
      origins: makeOrigins({
        ignorePacman: { "Bad Name": ["m/a"] },
        ignoreAur: { "nope!": ["m/b"] },
      }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(onlyId(got, "V-9")).toHaveLength(2);
    expect(got.map((v) => v.field)).toEqual(["ignore.pacman", "ignore.aur"]);
    expect(got.map((v) => v.value)).toEqual(["Bad Name", "nope!"]);
  });

  test("規則に合う名前は違反しない", () => {
    const state = makeState({
      pacman: ["base-devel", "gtk+", "7zip", "lib32-mesa", "a.b_c@1"],
      aur: ["decman", "visual-studio-code-bin"],
      ignore: { pacman: ["linux-lts"], aur: ["yay-bin"] },
    });
    expect(validate(makeResult(state), makeHost(), depsAllExist)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// V-10: symlink のリンク先
// ---------------------------------------------------------------------------

describe("V-10 symlink のリンク先", () => {
  test("リンク先が相対パスなら違反", () => {
    const link = `${HOME}/.config/kitty`;
    const state = makeState({
      symlinks: { [link]: symlink("relative/dest") },
      origins: makeOrigins({ symlinks: { [link]: ["desktop/kitty"] } }),
    });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-10"]);
    expect(got[0]!.field).toBe("symlinks");
    expect(got[0]!.value).toBe("relative/dest");
    expect(got[0]!.modules).toEqual(["desktop/kitty"]);
    expect(got[0]!.message).toContain(link);
    expect(got[0]!.message).toContain("relative/dest");
  });

  test("リンク先が絶対パスなら違反しない（存在チェックもしない）", () => {
    const state = makeState({
      symlinks: {
        [`${HOME}/.config/sock`]: symlink("/run/user/1000/sock"),
        "/etc/localtime": symlink("/usr/share/zoneinfo/Asia/Tokyo"),
      },
    });
    // srcExists は常に false。それでも V-10 も V-5 も立たない。
    expect(validate(makeResult(state), makeHost(), depsNoneExist)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 複数違反・順序の決定性
// ---------------------------------------------------------------------------

describe("複数の違反と順序", () => {
  const missingSrc = "/repo/files/missing.conf";

  function brokenState(): State {
    return makeState({
      pacman: ["Bad", "docker", "vim"],
      aur: ["docker"],
      ignore: { pacman: ["vim"], aur: [] },
      units: ["bad"],
      userUnits: { [USER]: ["ok.service"] },
      files: { [`${HOME}/.config/a.conf`]: file({ content: "x" }) },
      symlinks: { [`${HOME}/.config/link`]: symlink("relative/dest") },
      origins: makeOrigins({
        pacman: { Bad: ["m/bad"], docker: ["dev/docker"], vim: ["base/editor"] },
        aur: { docker: ["dev/aur"] },
        ignorePacman: { vim: ["base/ignore"] },
        units: { bad: ["m/unit"] },
        files: { [`${HOME}/.config/a.conf`]: ["m/a", "m/b"] },
        symlinks: { [`${HOME}/.config/link`]: ["m/link"] },
      }),
    });
  }

  function brokenPlacements(): Placement[] {
    return [
      // V-3: 同じ配置先で指紋が違う
      placement({
        target: `${HOME}/.config/a.conf`,
        module: "m/a",
        fingerprint: "f1",
      }),
      placement({
        target: `${HOME}/.config/a.conf`,
        module: "m/b",
        fingerprint: "f2",
      }),
      // V-4: dir の内側に file
      placement({
        kind: "dir",
        target: `${HOME}/.config/hypr`,
        module: "m/c",
      }),
      placement({
        kind: "file",
        target: `${HOME}/.config/hypr/x.conf`,
        module: "m/c",
      }),
      // V-5: src が無い
      placement({
        kind: "file",
        target: `${HOME}/.local/share/missing.conf`,
        module: "m/d",
        absSrc: missingSrc,
        rawSrc: "missing.conf",
      }),
      // V-6: 相対パスの配置先
      placement({ kind: "file", target: "relative/path.conf", module: "m/e" }),
    ];
  }

  const host = makeHost({ requiredPacman: ["git"], requiredAur: [] });
  const deps: ValidateDeps = {
    srcExists: (p) => p !== missingSrc,
  };

  test("V-1 から V-10 まで全部まとめて返る（打ち切らない）", () => {
    const got = validate(
      makeResult(brokenState(), brokenPlacements()),
      host,
      deps,
    );

    expect(ids(got)).toEqual([
      "V-1",
      "V-2",
      "V-3",
      "V-4",
      "V-5",
      "V-6",
      "V-7",
      "V-8",
      "V-9",
      "V-10",
    ]);
  });

  test("同じ入力なら毎回同じ結果（決定的）", () => {
    const a = validate(makeResult(brokenState(), brokenPlacements()), host, deps);
    const b = validate(makeResult(brokenState(), brokenPlacements()), host, deps);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  test("入力の順番が変わっても結果は同じ", () => {
    const base = validate(
      makeResult(brokenState(), brokenPlacements()),
      host,
      deps,
    );

    const shuffled = brokenState();
    // 配列の順番とキーの挿入順を変える。
    shuffled.pacman = ["vim", "docker", "Bad"];
    shuffled.units = ["bad"];
    const reordered = validate(
      makeResult(shuffled, brokenPlacements().reverse()),
      host,
      deps,
    );

    expect(JSON.stringify(reordered)).toBe(JSON.stringify(base));
  });

  test("同じ ID の中では value の昇順", () => {
    const state = makeState({ units: ["zzz", "aaa", "mmm"] });
    const got = validate(makeResult(state), makeHost(), depsAllExist);

    expect(ids(got)).toEqual(["V-8", "V-8", "V-8"]);
    expect(got.map((v) => v.value)).toEqual(["aaa", "mmm", "zzz"]);
  });

  test("違反が無ければ空配列", () => {
    const state = makeState({
      pacman: ["git", "vim"],
      aur: ["decman"],
      ignore: { pacman: ["linux-lts"], aur: [] },
      units: ["docker.service"],
      userUnits: { [USER]: ["pipewire.service"] },
      files: { [`${HOME}/.vimrc`]: file({ src: "/repo/files/vimrc" }) },
      dirs: {},
      symlinks: { [`${HOME}/.config/sock`]: symlink("/run/user/1000/sock") },
    });
    const got = validate(
      makeResult(state, [
        placement({
          kind: "file",
          target: `${HOME}/.vimrc`,
          module: "base/editor",
          absSrc: "/repo/files/vimrc",
          rawSrc: "vimrc",
        }),
        placement({
          kind: "symlink",
          target: `${HOME}/.config/sock`,
          module: "m/sock",
        }),
      ]),
      makeHost({ requiredPacman: ["git"], requiredAur: ["decman"] }),
      depsOnly(["/repo/files/vimrc"]),
    );
    expect(got).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 純粋性（NF-7）
// ---------------------------------------------------------------------------

describe("NF-7 純粋関数", () => {
  test("存在確認は deps.srcExists だけを通る", () => {
    const asked: string[] = [];
    const deps: ValidateDeps = {
      srcExists: (p) => {
        asked.push(p);
        return true;
      },
    };
    validate(
      makeResult(makeState(), [
        placement({
          kind: "file",
          target: `${HOME}/.vimrc`,
          module: "m/a",
          absSrc: "/repo/files/vimrc",
        }),
        placement({
          kind: "symlink",
          target: `${HOME}/.config/link`,
          module: "m/b",
          absSrc: "/run/x",
        }),
      ]),
      makeHost(),
      deps,
    );
    // symlink は問い合わせない。
    expect(asked).toEqual(["/repo/files/vimrc"]);
  });

  test("入力を書き換えない", () => {
    const state = brokenishState();
    const placements = [
      placement({
        target: `${HOME}/.config/a.conf`,
        module: "m/b",
        fingerprint: "f2",
      }),
      placement({
        target: `${HOME}/.config/a.conf`,
        module: "m/a",
        fingerprint: "f1",
      }),
    ];
    const before = JSON.stringify({ state, placements });
    validate({ state, placements }, makeHost(), depsAllExist);
    expect(JSON.stringify({ state, placements })).toBe(before);
  });

  function brokenishState(): State {
    return makeState({
      pacman: ["vim", "docker"],
      aur: ["docker"],
      origins: makeOrigins({ aur: { docker: ["dev/aur"] } }),
    });
  }
});

// ---------------------------------------------------------------------------
// merge との結合テスト（ここだけ lib/merge.ts に依存する。冒頭のコメント参照）
//
// 手書きの placements では「merge が実際に作る値」を取り違えていても気づけない。
// V-3 の kind またぎと V-5 の src の包含は、merge() を通して初めて落ちる。
// ---------------------------------------------------------------------------

describe("merge との結合（V-3 kind またぎ）", () => {
  const REPO = "/repo";

  /** merge → validate を実際に通す。 */
  function run(
    modules: Module[],
    deps: ValidateDeps = depsAllExist,
  ): { host: Host; result: MergeResult; violations: Violation[] } {
    const host = makeHost({ modules });
    const result = merge(host, { repoRoot: REPO });
    return { host, result, violations: validate(result, host, deps) };
  }

  test("同じ配置先を files と dirs に同じ src で宣言すると違反（指紋は一致する）", () => {
    const target = "/etc/thing";
    const { result, violations } = run([
      defineModule({
        name: "m/both",
        files: { [target]: "shared" },
        dirs: { [target]: "shared" },
      }),
    ]);

    // 抜け穴の正体: 解決後のエントリがどちらも { src } だけなので指紋が一致する。
    const hits = result.placements.filter((p) => p.target === target);
    expect(hits).toHaveLength(2);
    expect(hits[0]!.fingerprint).toBe(hits[1]!.fingerprint);
    // それでも state.files と state.dirs の両方にエントリができてしまう
    // （dot_loader.py が同じパスへ File と Directory を登録する）。
    expect(target in result.state.files).toBe(true);
    expect(target in result.state.dirs).toBe(true);

    expect(ids(violations)).toEqual(["V-3"]);
    expect(violations[0]!.value).toBe(target);
    expect(violations[0]!.field).toBe("dirs");
    expect(violations[0]!.modules).toEqual(["m/both"]);
    expect(violations[0]!.message).toContain("files");
    expect(violations[0]!.message).toContain("dirs");
    expect(violations[0]!.message).toContain("m/both");
  });

  test("2 モジュールにまたがる file と dir の衝突も違反", () => {
    const target = `${HOME}/.config/thing`;
    const { violations } = run([
      defineModule({ name: "m/file", files: { [target]: "shared" } }),
      defineModule({ name: "m/dir", dirs: { [target]: "shared" } }),
    ]);

    expect(ids(violations)).toEqual(["V-3"]);
    expect(violations[0]!.value).toBe(target);
    expect(violations[0]!.modules).toEqual(["m/dir", "m/file"]);
  });

  test("file と symlink / dir と symlink も違反（配置先ごとに 1 件）", () => {
    const { violations } = run([
      defineModule({
        name: "m/mixed",
        files: { "/etc/a": "a" },
        dirs: { "/etc/b": "b" },
        symlinks: { "/etc/a": "/opt/a", "/etc/b": "/opt/b" },
      }),
    ]);

    expect(ids(violations)).toEqual(["V-3", "V-3"]);
    expect(violations.map((v) => v.value)).toEqual(["/etc/a", "/etc/b"]);
    expect(violations[0]!.message).toContain("symlinks");
    expect(violations[1]!.message).toContain("symlinks");
  });

  test("同じ kind 同士で中身が同じ重複宣言は許す（files / dirs / symlinks）", () => {
    // kind を見るようにしても、ここが違反になってはいけない。
    const decl = {
      files: { "/etc/a.conf": { src: "etc/a.conf", mode: "0600" } },
      dirs: { "/etc/d": "etc/d" },
      symlinks: { "/etc/l": "/opt/l" },
    } as const;
    const { violations } = run([
      defineModule({ name: "m/a", ...decl }),
      defineModule({ name: "m/b", ...decl }),
      defineModule({ name: "m/c", ...decl }),
    ]);
    expect(violations).toEqual([]);
  });

  test("同じ kind で中身が違えば「異なる中身」として違反", () => {
    const { violations } = run([
      defineModule({ name: "m/a", files: { "/etc/a.conf": "etc/a.conf" } }),
      defineModule({
        name: "m/b",
        files: { "/etc/a.conf": { src: "etc/a.conf", mode: "0600" } },
      }),
    ]);

    expect(ids(violations)).toEqual(["V-3"]);
    expect(violations[0]!.field).toBe("files");
    expect(violations[0]!.message).toContain("異なる中身");
  });

  test("配置先が違えば file / dir / symlink は共存できる", () => {
    const { violations } = run([
      defineModule({
        name: "m/ok",
        files: { "/etc/f": "f" },
        dirs: { "/etc/d": "d" },
        symlinks: { "/etc/s": "/opt/s" },
      }),
    ]);
    expect(violations).toEqual([]);
  });

  test("モジュールの宣言順を変えても違反は同一（NF-4、merge 経路）", () => {
    const a = defineModule({ name: "m/a", files: { "/etc/c": "c1" } });
    const b = defineModule({
      name: "m/b",
      files: { "/etc/c": "c2" },
      dirs: { "/etc/d": "d" },
    });
    const c = defineModule({ name: "m/c", symlinks: { "/etc/d": "/opt/d" } });

    const forward = run([a, b, c]).violations;
    const backward = run([c, b, a]).violations;

    // 「異なる中身」（/etc/c）と「kind 違い」（/etc/d）の 2 件。
    expect(ids(forward)).toEqual(["V-3", "V-3"]);
    expect(forward.map((v) => v.value)).toEqual(["/etc/c", "/etc/d"]);
    expect(JSON.stringify(backward)).toBe(JSON.stringify(forward));
  });

  test("同名モジュールは merge 経路でも違反（origins が混ざる）", () => {
    const { result, violations } = run([
      defineModule({ name: "dup", pacman: ["git"] }),
      defineModule({ name: "dup", pacman: ["vim"] }),
    ]);

    // 出自が 1 つに見えてしまう（plan の表示が誤る）のが問題。
    expect(result.state.origins.pacman["git"]).toEqual(["dup"]);
    expect(result.state.origins.pacman["vim"]).toEqual(["dup"]);

    expect(ids(violations)).toEqual(["V-3"]);
    expect(violations[0]!.field).toBe("name");
    expect(violations[0]!.value).toBe("dup");
  });
});

describe("merge との結合（V-5 src の包含）", () => {
  const REPO = "/repo";

  function run(
    modules: Module[],
    deps: ValidateDeps = depsAllExist,
  ): Violation[] {
    const host = makeHost({ modules });
    return validate(merge(host, { repoRoot: REPO }), host, deps);
  }

  test("files/ の外へ出る src は実在しても違反", () => {
    // 解決後は /etc/shadow。srcExists が true を返しても（実在しても）違反。
    const got = run(
      [defineModule({ name: "m/evil", files: { "/etc/x": "../../etc/shadow" } })],
      depsAllExist,
    );

    expect(ids(got)).toEqual(["V-5"]);
    expect(got[0]!.field).toBe("files");
    expect(got[0]!.value).toBe("/etc/shadow");
    expect(got[0]!.modules).toEqual(["m/evil"]);
    expect(got[0]!.message).toContain("../../etc/shadow");
    expect(got[0]!.message).toContain("/etc/x");
    expect(got[0]!.message).toContain("m/evil");
    expect(got[0]!.message).toContain("files/");
  });

  test("正規化して初めて外に出る形も違反（`..` の文字列検査では落ちない）", () => {
    const got = run([
      defineModule({
        name: "m/norm",
        files: {
          // files/a/../../x → /repo/x
          "/etc/x": "a/../../x",
          // files//../etc/shadow → /repo/etc/shadow（先頭スラッシュつき）
          "/etc/y": "/../etc/shadow",
          // 深いところから一気に戻る
          "/etc/z": "a/b/c/../../../../../outside",
        },
      }),
    ]);

    expect(ids(got)).toEqual(["V-5", "V-5", "V-5"]);
    expect(got.map((v) => v.value).sort()).toEqual([
      "/outside",
      "/repo/etc/shadow",
      "/repo/x",
    ]);
  });

  test("dirs の src も見る（field は dirs）", () => {
    const got = run([
      defineModule({ name: "m/dir", dirs: { "/etc/d": "../../etc" } }),
    ]);

    expect(ids(got)).toEqual(["V-5"]);
    expect(got[0]!.field).toBe("dirs");
    expect(got[0]!.value).toBe("/etc");
  });

  test("dirs の src も正規化後に判定する（'..' 単独も脱出）", () => {
    const got = run([
      defineModule({
        name: "m/dir",
        dirs: { "/etc/d1": "..", "/etc/d2": "etc/../../outside" },
      }),
    ]);

    expect(ids(got)).toEqual(["V-5", "V-5"]);
    expect(got.map((v) => v.field)).toEqual(["dirs", "dirs"]);
    // value の昇順。
    expect(got.map((v) => v.value)).toEqual([REPO, `${REPO}/outside`]);
  });

  test("先頭スラッシュつきの src は files/ 配下に落ちる（脱出ではない）", () => {
    // merge は path.join(repoRoot, "files", rawSrc) で解決するので、後続引数の
    // 先頭スラッシュは区切りとして潰れて files/etc/shadow になる。これを
    // 「脱出」と誤判定すると、files/etc/ 以下に置いた正当な src が使えなくなる。
    const got = run(
      [defineModule({ name: "m/abs", files: { "/etc/x": "/etc/shadow" } })],
      depsNoneExist,
    );

    expect(ids(got)).toEqual(["V-5"]);
    expect(got[0]!.value).toBe(`${REPO}/files/etc/shadow`);
    // 脱出ではなく「存在しないだけ」として報告される。
    expect(got[0]!.message).toContain("見つかりません");
    expect(got[0]!.message).not.toContain("外を指しています");
    // 実在すれば違反なし。
    expect(
      run(
        [defineModule({ name: "m/abs", files: { "/etc/x": "/etc/shadow" } })],
        depsOnly([`${REPO}/files/etc/shadow`]),
      ),
    ).toEqual([]);
  });

  test("脱出判定は merge が実際に作った absSrc と一致する（path.join と同じ解釈）", () => {
    // validate の深さ数えが merge の path.join とずれると、「validate は内側だと
    // 思っているのに absSrc は files/ の外」という抜け穴が開く。期待値を
    // 再実装せず、merge が返した absSrc から求めて突き合わせる。
    const raws = [
      "etc/a.conf",
      "sub/../a.conf",
      "sub/./nested/..",
      "a//b",
      "./.",
      "x/..",
      "",
      "/etc/shadow",
      "..",
      "../..",
      "/../etc/shadow",
      "a/../../x",
      "a/b/c/../../../../../outside",
    ];
    const host = makeHost({
      modules: [
        defineModule({
          name: "m/table",
          files: Object.fromEntries(raws.map((raw, i) => [`/etc/t${i}`, raw])),
        }),
      ],
    });
    const result = merge(host, { repoRoot: REPO });
    const violations = validate(result, host, depsAllExist);

    // depsAllExist なので、残る V-5 は「files/ の外」だけ。
    const escaped = new Set(
      violations
        .filter((v) => v.message.includes("外を指しています"))
        .map((v) => v.value),
    );
    const filesDir = `${REPO}/files`;

    const actual = result.placements.map(
      (p) => `${p.rawSrc} -> ${p.absSrc} escaped=${escaped.has(p.absSrc)}`,
    );
    const expected = result.placements.map((p) => {
      const inside =
        p.absSrc === filesDir || p.absSrc!.startsWith(`${filesDir}/`);
      return `${p.rawSrc} -> ${p.absSrc} escaped=${!inside}`;
    });

    expect(actual).toEqual(expected);
    // 片方が空だと素通りするので、両方のケースが入っていることを確かめる。
    expect(escaped.size).toBeGreaterThan(0);
    expect(escaped.size).toBeLessThan(raws.length);
  });

  test("files/ の外へ出る src は deps.srcExists に問い合わせない", () => {
    const asked: string[] = [];
    const deps: ValidateDeps = {
      srcExists: (p) => {
        asked.push(p);
        return true;
      },
    };
    run(
      [
        defineModule({
          name: "m/mix",
          files: { "/etc/x": "../../etc/shadow", "/etc/ok": "etc/ok" },
        }),
      ],
      deps,
    );
    expect(asked).toEqual([`${REPO}/files/etc/ok`]);
  });

  test("`..` を含んでも files/ の外に出なければ違反しない", () => {
    const got = run(
      [
        defineModule({
          name: "m/ok",
          files: { "/etc/a": "sub/../a.conf" },
          dirs: { "/etc/d": "sub/./nested/.." },
        }),
      ],
      depsOnly([`${REPO}/files/a.conf`, `${REPO}/files/sub`]),
    );
    expect(got).toEqual([]);
  });

  test("普通の src が存在すれば違反しない", () => {
    const got = run(
      [
        defineModule({
          name: "m/ok",
          files: { "/etc/a": "etc/a.conf" },
          dirs: { "/etc/d": "etc/d" },
        }),
      ],
      depsOnly([`${REPO}/files/etc/a.conf`, `${REPO}/files/etc/d`]),
    );
    expect(got).toEqual([]);
  });

  test("files/ の内側だが存在しない src は従来どおり「見つかりません」", () => {
    const got = run(
      [defineModule({ name: "m/typo", files: { "/etc/a": "etc/typo.conf" } })],
      depsNoneExist,
    );

    expect(ids(got)).toEqual(["V-5"]);
    expect(got[0]!.value).toBe(`${REPO}/files/etc/typo.conf`);
    expect(got[0]!.message).toContain("見つかりません");
  });
});
