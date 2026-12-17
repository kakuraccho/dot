import { describe, expect, test } from "bun:test";

import {
  assertExplicitCoversNonDeps,
  assertQiCoversAllPackages,
  assertQueryOk,
  compareWithStore,
  factsFromQi,
  parseList,
  parseQi,
  SystemQueryError,
} from "../lib/system.ts";
import type { DecmanStore } from "../lib/system.ts";
import type { State } from "../lib/types.ts";

/**
 * `pacman -Qi` のパースのテスト。
 *
 * ここの書式は実機で検証中（docs/system-queries.md）。検証で得た生の出力が
 * `tests/fixtures/system/pacman-qi.txt` に入ったら、それを入力にしたテストを足す。
 * このファイルは「どういう書式に耐えるべきか」を先に固定しておくためのもの。
 */

describe("parseQi", () => {
  test("空行区切りのレコードを分解する", () => {
    const out = `Name            : bash
Version         : 5.2.037-1
Install Reason  : Explicitly installed
Required By     : None

Name            : glibc
Version         : 2.41-1
Install Reason  : Installed as a dependency for another package
Required By     : bash gcc-libs
`;
    const recs = parseQi(out);
    expect(recs).toHaveLength(2);
    expect(recs[0]!["Name"]).toBe("bash");
    expect(recs[0]!["Required By"]).toBe("None");
    expect(recs[1]!["Name"]).toBe("glibc");
    expect(recs[1]!["Required By"]).toBe("bash gcc-libs");
  });

  test("折り返された値を連結する（端末幅に依存する書式への耐性）", () => {
    const out = `Name            : glibc
Required By     : acl attr audit bash binutils bzip2 coreutils cryptsetup curl
                  dbus device-mapper diffutils e2fsprogs expat file findutils
Install Reason  : Installed as a dependency for another package
`;
    const recs = parseQi(out);
    expect(recs).toHaveLength(1);
    const req = recs[0]!["Required By"]!;
    expect(req).toContain("acl");
    expect(req).toContain("curl");
    expect(req).toContain("dbus");
    expect(req).toContain("findutils");
    // 折り返しが別フィールドとして混入していないこと
    expect(recs[0]!["Install Reason"]).toBe(
      "Installed as a dependency for another package",
    );
  });

  test("値に ':' を含んでも壊れない（URL など）", () => {
    const out = `Name            : curl
URL             : https://curl.se/
Install Reason  : Explicitly installed
`;
    const recs = parseQi(out);
    expect(recs[0]!["URL"]).toBe("https://curl.se/");
    expect(recs[0]!["Name"]).toBe("curl");
  });

  test("末尾に空行が無くても最後のレコードを取りこぼさない", () => {
    const recs = parseQi(`Name            : zlib\nRequired By     : None`);
    expect(recs).toHaveLength(1);
    expect(recs[0]!["Name"]).toBe("zlib");
  });

  test("空入力は空配列", () => {
    expect(parseQi("")).toEqual([]);
    expect(parseQi("\n\n")).toEqual([]);
  });
});

describe("parseList", () => {
  test("None は空配列", () => {
    expect(parseList("None")).toEqual([]);
  });

  test("空白区切りを分解し、連続空白を潰す", () => {
    expect(parseList("bash   gcc-libs  systemd")).toEqual([
      "bash",
      "gcc-libs",
      "systemd",
    ]);
  });

  test("undefined と空文字は空配列", () => {
    expect(parseList(undefined)).toEqual([]);
    expect(parseList("   ")).toEqual([]);
  });
});

describe("factsFromQi", () => {
  test("Install Reason から依存パッケージを拾う", () => {
    const { depPackages } = factsFromQi([
      { Name: "bash", "Install Reason": "Explicitly installed" },
      {
        Name: "glibc",
        "Install Reason": "Installed as a dependency for another package",
      },
      {
        Name: "acl",
        "Install Reason": "Installed as a dependency for another package",
      },
    ]);
    expect(depPackages).toEqual(["acl", "glibc"]);
  });

  test("requiredBy を作り、Optional For は無視する", () => {
    // decman の compute_requiredby() は optdepends を含まない。
    // 含めてしまうと orphan 判定が decman と食い違う（notes §5）。
    // 実機でも 188 件全件で pyalpm と一致した（system-queries.md §3.5）。
    const { requiredBy } = factsFromQi([
      {
        Name: "gzip",
        "Install Reason": "Installed as a dependency for another package",
        "Required By": "None",
        "Optional For": "mkinitcpio",
      },
    ]);
    expect(requiredBy["gzip"]).toEqual([]);
  });

  test("未知の Install Reason は例外になる（dep へのフォールバックは危険）", () => {
    // explicit 扱いにフォールバックすると orphan が消え、dep 扱いに
    // フォールバックすると削除候補が全パッケージに爆発する。
    expect(() =>
      factsFromQi([{ Name: "bash", "Install Reason": "インストール済み" }]),
    ).toThrow(SystemQueryError);
  });

  test("requiredBy はソートされる", () => {
    const { requiredBy } = factsFromQi([
      {
        Name: "glibc",
        "Install Reason": "Installed as a dependency for another package",
        "Required By": "systemd bash acl",
      },
    ]);
    expect(requiredBy["glibc"]).toEqual(["acl", "bash", "systemd"]);
  });

  test("Name の無いレコードは例外になる（黙って無視しない）", () => {
    // 黙って飛ばすと、ロケール事故で全レコードが飛んで
    // 「orphan 0 件 = 削除するものは無い」という嘘になる。
    // docs/system-queries.md §1.6-5 の必須ガード。
    expect(() => factsFromQi([{ Version: "1.0" }])).toThrow(SystemQueryError);
  });

  test("Install Reason が無いレコードは例外になる", () => {
    expect(() => factsFromQi([{ Name: "glibc" }])).toThrow(SystemQueryError);
  });

  test("0 レコードは例外になる（空を『orphan 0 件』に変換しない）", () => {
    // pacman が動いているシステムでパッケージが 0 件はありえない。空のまま
    // 通すと depPackages / requiredBy が空になり、computeOrphans が native /
    // foreign の両方で [] を返して plan が削除候補を 1 件も出さなくなる。
    expect(() => factsFromQi([])).toThrow(SystemQueryError);
    expect(() => factsFromQi(parseQi(""))).toThrow(SystemQueryError);
  });
});

// ---------------------------------------------------------------------------
// 問い合わせの健全性（docs/system-queries.md §1.6 / §2.1 の必須ガード）
// ---------------------------------------------------------------------------

describe("assertQueryOk", () => {
  test("成功なら何も起きない", () => {
    expect(() =>
      assertQueryOk("pacman -Qqm", { code: 0, stdout: "foo\n", stderr: "" }),
    ).not.toThrow();
  });

  test("該当 0 件で exit 1 は正常系として通す（-Qqem / -Qqm）", () => {
    // foreign パッケージが 1 つも無いシステムでは `-Qqem` / `-Qqm` が
    // 0 件 + exit 1 になる（§2.1）。ここで落とすと、AUR を使っていない
    // システムで plan が動かなくなる。
    expect(() =>
      assertQueryOk("pacman -Qqem", { code: 1, stdout: "", stderr: "" }),
    ).not.toThrow();
  });

  test("stderr に何か出ていれば本当の失敗として落とす", () => {
    // 「0 件で exit 1」と区別できる材料は stderr しかない。
    expect(() =>
      assertQueryOk("pacman -Qqm", {
        code: 1,
        stdout: "",
        stderr: "error: database not found\n",
      }),
    ).toThrow(SystemQueryError);
  });

  test("エラーメッセージにコマンド名と stderr を載せる（NF-6）", () => {
    expect(() =>
      assertQueryOk("pacman -Qi", { code: 1, stdout: "", stderr: "boom" }),
    ).toThrow(/pacman -Qi.*boom/s);
  });
});

describe("assertQiCoversAllPackages", () => {
  test("母集団が一致していれば通る", () => {
    expect(() =>
      assertQiCoversAllPackages(["bash", "glibc", "paru-bin"], ["bash", "glibc"], ["paru-bin"]),
    ).not.toThrow();
  });

  test("-Qi に出ていないパッケージがあれば例外（出力の切り詰め検出）", () => {
    // レコード境界で切り詰められると静かに短い一覧になり、requiredBy と
    // depPackages が欠ける。orphan が実際より少なく出る = plan が削除を見落とす。
    expect(() =>
      assertQiCoversAllPackages(["bash"], ["bash", "glibc"], []),
    ).toThrow(SystemQueryError);

    expect(() =>
      assertQiCoversAllPackages(["bash"], ["bash"], ["paru-bin"]),
    ).toThrow(/paru-bin/);
  });

  test("-Qi だけに出ているパッケージがあれば例外（-Qqn / -Qqm の欠け検出）", () => {
    // とくに `-Qqm` が空になると foreign の orphan が必ず 0 件になる。
    expect(() =>
      assertQiCoversAllPackages(["bash", "paru-bin"], ["bash"], []),
    ).toThrow(SystemQueryError);
  });

  test("-Qi が完全に空なら例外（空集合を『一致』と誤判定しない）", () => {
    expect(() => assertQiCoversAllPackages([], ["bash"], [])).toThrow(
      SystemQueryError,
    );
  });

  test("foreign が 0 件でも異常にしない（AUR を使っていないシステム）", () => {
    // `-Qqem` / `-Qqm` の 0 件は正常系。0 件そのものを異常にしてはいけない。
    expect(() =>
      assertQiCoversAllPackages(["bash", "glibc"], ["bash", "glibc"], []),
    ).not.toThrow();
  });

  test("例外メッセージに件数と例を載せる（NF-6）", () => {
    expect(() =>
      assertQiCoversAllPackages([], ["a", "b", "c"], []),
    ).toThrow(/3 件.*a, b, c/s);
  });

  test("メッセージで原因の切り分けができる（並行 pacman か切り詰めか）", () => {
    // assertExplicitCoversNonDeps と同じクラスの症状なので文面を揃えている。
    // 両方向のメッセージで案内すること。
    const cases = [
      () => assertQiCoversAllPackages([], ["a"], []), // -Qi 側が欠ける
      () => assertQiCoversAllPackages(["a"], [], []), // -Qqn / -Qqm 側が欠ける
    ];

    for (const run of cases) {
      expect(run).toThrow(/矛盾/);
      expect(run).toThrow(/pacman -S/);
      expect(run).toThrow(/もう一度実行/);
      expect(run).toThrow(/切り詰め/);
    }
  });
});

describe("assertExplicitCoversNonDeps", () => {
  // 不変条件は `all − dep ⊆ explicit`。インストール理由は explicit と dep の
  // 2 値しかないので、全体から dep を除いた残りは必ず explicit に出る。

  test("explicit と dep で全体を覆っていれば通る", () => {
    expect(() =>
      assertExplicitCoversNonDeps(
        "native",
        ["bash", "glibc", "linux"],
        ["glibc"],
        ["bash", "linux"],
      ),
    ).not.toThrow();
  });

  test("-Qqen が欠けていれば例外（削除の過少報告を防ぐ）", () => {
    // linux は dep でもないのに -Qqen に出ていない = -Qqen が切り詰められている。
    // 通すと削除候補（(explicit ∪ orphan) − 宣言）から linux が消える。
    expect(() =>
      assertExplicitCoversNonDeps(
        "native",
        ["bash", "glibc", "linux"],
        ["glibc"],
        ["bash"],
      ),
    ).toThrow(SystemQueryError);
  });

  test("-Qqem が欠けていれば例外", () => {
    expect(() =>
      assertExplicitCoversNonDeps("foreign", ["paru-bin", "decman"], [], ["decman"]),
    ).toThrow(/paru-bin/);
  });

  test("-Qqen が完全に空なら例外（空集合を『一致』と誤判定しない）", () => {
    expect(() =>
      assertExplicitCoversNonDeps("native", ["bash"], [], []),
    ).toThrow(SystemQueryError);
  });

  test("foreign が 0 件のシステムで誤検知しない（AUR 未使用）", () => {
    // `-Qqm` と `-Qqem` が両方 0 件になる。∅ − dep = ∅ なので通る。
    expect(() =>
      assertExplicitCoversNonDeps("foreign", [], ["glibc"], []),
    ).not.toThrow();
  });

  test("全部が dep なら explicit が 0 件でも通る（0 件そのものは異常ではない）", () => {
    expect(() =>
      assertExplicitCoversNonDeps("native", ["glibc", "acl"], ["acl", "glibc"], []),
    ).not.toThrow();
  });

  test("explicit に余分なものがあっても、この関数は落とさない", () => {
    // 逆方向（explicit ⊆ all）の破れは assertQiCoversAllPackages が拾う
    // （explicit なものは必ずインストール済みなので -Qi に出る）。
    // ここで二重に落とすと、原因の切り分けがしづらくなる。
    expect(() =>
      assertExplicitCoversNonDeps("native", ["bash"], [], ["bash", "extra"]),
    ).not.toThrow();
  });

  test("メッセージにコマンド名・件数・例と、原因の切り分けを載せる（NF-6）", () => {
    const run = () =>
      assertExplicitCoversNonDeps("native", ["a", "b", "c"], [], []);

    expect(run).toThrow(/pacman -Qqn/);
    expect(run).toThrow(/pacman -Qqen/);
    expect(run).toThrow(/3 件.*a, b, c/s);
    // 並行する pacman 操作との区別（もう一度実行する）と、切り詰めの可能性。
    expect(run).toThrow(/pacman -S/);
    expect(run).toThrow(/もう一度実行/);
    expect(run).toThrow(/切り詰め/);
    expect(run).toThrow(/過少報告/);
  });
});

// ---------------------------------------------------------------------------

function emptyState(over: Partial<State> = {}): State {
  return {
    version: 1,
    host: { user: "u", home: "/home/u" },
    pacman: [],
    aur: [],
    ignore: { pacman: [], aur: [] },
    units: [],
    userUnits: {},
    files: {},
    dirs: {},
    symlinks: {},
    origins: {
      pacman: {},
      aur: {},
      ignorePacman: {},
      ignoreAur: {},
      units: {},
      userUnits: {},
      files: {},
      dirs: {},
      symlinks: {},
    },
    decman: { executionOrder: [], aurBuildDir: "/var/tmp/decman/build" },
    ...over,
  };
}

function store(over: Partial<DecmanStore> = {}): DecmanStore {
  return { allFiles: [], units: [], sourceFile: null, ...over };
}

describe("compareWithStore", () => {
  test("ずれが無ければ警告なし", () => {
    const applied = emptyState({ units: ["sshd.service"] });
    const w = compareWithStore(
      applied,
      applied,
      store({ units: ["sshd.service"], sourceFile: "/repo/source.py" }),
    );
    expect(w).toEqual([]);
  });

  test("decman だけが知っているユニットを警告する（apply 途中失敗の兆候）", () => {
    const applied = emptyState({ units: [] });
    const w = compareWithStore(applied, applied, store({ units: ["docker.service"] }));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("docker.service");
    expect(w[0]).toContain("途中で失敗");
  });

  test("applied だけが知っているユニットを警告する（store 作り直しの兆候）", () => {
    const applied = emptyState({ units: ["docker.service"] });
    const w = compareWithStore(applied, applied, store());
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("docker.service");
  });

  test("管理対象 dir の内側のファイルはずれとみなさない", () => {
    const applied = emptyState({
      dirs: { "/home/u/.config/hypr": { src: "/repo/files/hypr" } },
    });
    const w = compareWithStore(
      applied,
      applied,
      store({
        allFiles: [
          "/home/u/.config/hypr/hyprland.conf",
          "/home/u/.config/hypr/sub/a.conf",
        ],
      }),
    );
    expect(w).toEqual([]);
  });

  test("宣言から辿れない管理ファイルを件数で警告する", () => {
    const applied = emptyState({ files: { "/etc/a.conf": { src: "/repo/files/a" } } });
    const w = compareWithStore(
      applied,
      applied,
      store({ allFiles: ["/etc/a.conf", "/etc/stale.conf", "/etc/stale2.conf"] }),
    );
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("2 件");
  });

  test("applied が null でも store のファイルを next と突き合わせて警告する", () => {
    // **このテストは書き換えてある。** 以前は「applied が無いのでファイル側は
    // 比較しない」ことを仕様として固定していたが、それがまさに
    // 「plan が削除を 1 件も報告しない」抜け穴だった:
    // applied が無いと computePlan のパス差分は全部「追加」になり削除を出せない。
    // そこで突き合わせまで飛ばすと、decman が次の apply で消すファイルが
    // どこにも出ないまま「警告ゼロ」になる。基準が無いときは**今回の宣言**と
    // 突き合わせる（decman の削除判定は store.all_files - 今回の宣言。notes §3）。
    const next = emptyState({ files: { "/etc/a.conf": { src: "/repo/files/a" } } });
    const w = compareWithStore(
      next,
      null,
      store({
        allFiles: ["/etc/a.conf", "/etc/stale.conf"],
        units: ["docker.service"],
      }),
    );

    expect(w).toHaveLength(2);
    expect(w.some((m) => m.includes("docker.service"))).toBe(true);

    const files = w.find((m) => m.includes("stale.conf"));
    expect(files).toBeDefined();
    expect(files).toContain("1 件");
    // 宣言されている側は「辿れない」に数えない。
    expect(files).not.toContain("/etc/a.conf");
    // 利用者が「plan が全部『追加』なのに削除される」と混乱しないよう、
    // applied.json が無いことと削除の見込みを両方書く。
    expect(files).toContain("applied.json");
    expect(files).toContain("削除");
  });

  test("applied が null で next の宣言が store を覆っていれば警告しない", () => {
    const next = emptyState({
      files: { "/etc/a.conf": { src: "/repo/files/a" } },
      dirs: { "/etc/d": { src: "/repo/files/d" } },
      symlinks: { "/etc/link": { target: "/run/x" } },
    });
    const w = compareWithStore(
      next,
      null,
      store({ allFiles: ["/etc/a.conf", "/etc/d/sub/b.conf", "/etc/link"] }),
    );
    expect(w).toEqual([]);
  });

  test("applied が null でも store が空なら警告しない（初回の正常系）", () => {
    expect(compareWithStore(emptyState(), null, store())).toEqual([]);
  });

  test("applied があるときの基準は applied（next ではない）", () => {
    // applied にあって next に無いファイルは computePlan が削除として出せるので、
    // store との突き合わせが拾うのは「store だけが知っているファイル」。
    // next を基準にすると同じ削除を 2 回報告することになる。
    const applied = emptyState({ files: { "/etc/a.conf": { src: "/repo/files/a" } } });
    const next = emptyState();
    const w = compareWithStore(next, applied, store({ allFiles: ["/etc/a.conf"] }));
    expect(w).toEqual([]);
  });
});
