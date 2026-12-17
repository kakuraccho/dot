import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  assertExplicitCoversNonDeps,
  assertQiCoversAllPackages,
  factsFromQi,
  parseQi,
  REASON_DEPENDENCY,
  SystemQueryError,
} from "../lib/system.ts";
import { computeOrphans } from "../lib/plan.ts";
import { parseEnablementSymlinks, parseUnitFiles } from "../lib/import.ts";
import type { SystemFacts } from "../lib/types.ts";

/**
 * 実機（archlinux:latest コンテナ、pacman 7.1.0）で採取した生の出力に対する
 * テスト。採取方法と各ケースの意図は docs/system-queries.md にある。
 *
 * ここが通ることが Phase 3 の肝。`pacman -Qi` の折り返しは**端末幅に依存する**ので、
 * 折り返しの有無で orphan 集合が変わってはいけない。
 */

const DIR = join(import.meta.dir, "fixtures", "system");
const read = (name: string) => readFileSync(join(DIR, name), "utf-8");

const expected = JSON.parse(read("expected-orphans.json")) as {
  native: string[];
  foreign: string[];
};

/** 1 行 1 件の `pacman -Qq*` の出力を集合（ソート済み）にする。 */
function packageLines(name: string): string[] {
  return read(name)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .sort();
}

/** `-Qqm` を読んで foreign の集合にする。 */
const foreignPackages = packageLines("pacman-qqm.txt");

function factsFrom(qiFixture: string): SystemFacts {
  const { depPackages, requiredBy } = factsFromQi(parseQi(read(qiFixture)));
  return {
    // orphan の計算に使うのは depPackages / requiredBy / foreignPackages だけ。
    explicitNative: [],
    explicitForeign: [],
    foreignPackages,
    depPackages,
    requiredBy,
  };
}

describe("orphan 判定が decman 1.2.2 の実測値と一致する", () => {
  // docs/system-queries.md §1.7 の必須ケース。
  const fixtures = [
    "pacman-qi.txt",
    "pacman-qi-subset.txt",
    "pacman-qi-subset-wrapped80.txt",
    "pacman-qi-subset-wrapped40.txt",
  ];

  for (const f of fixtures) {
    test(`${f}: native orphan が expected-orphans.json と一致`, () => {
      const facts = factsFrom(f);
      expect(computeOrphans(facts, "native").sort()).toEqual([...expected.native].sort());
    });

    test(`${f}: foreign orphan が expected-orphans.json と一致`, () => {
      const facts = factsFrom(f);
      expect(computeOrphans(facts, "foreign").sort()).toEqual([...expected.foreign].sort());
    });
  }

  test("折り返しの有無で結果が変わらない（COLUMNS 漏れへの耐性）", () => {
    const plain = factsFrom("pacman-qi-subset.txt");
    const w80 = factsFrom("pacman-qi-subset-wrapped80.txt");
    const w40 = factsFrom("pacman-qi-subset-wrapped40.txt");

    expect(w80.depPackages).toEqual(plain.depPackages);
    expect(w40.depPackages).toEqual(plain.depPackages);
    expect(w80.requiredBy).toEqual(plain.requiredBy);
    expect(w40.requiredBy).toEqual(plain.requiredBy);
  });

  test("折り返された Install Reason が正しく復元される", () => {
    // COLUMNS=40 では "Installed as a dependency for another package" が 3 行に割れる。
    // 継続行を空白 1 個で連結しないとこの比較が壊れる。
    const recs = parseQi(read("pacman-qi-subset-wrapped40.txt"));
    const deps = recs.filter((r) => r["Install Reason"] === REASON_DEPENDENCY);
    expect(deps.length).toBeGreaterThan(0);
  });

  test("折り返された Required By の要素が失われない", () => {
    // dotwide は Required By が 8 要素あり、80 桁でも折り返す。
    const plain = factsFrom("pacman-qi-subset.txt");
    const w40 = factsFrom("pacman-qi-subset-wrapped40.txt");
    const wide = plain.requiredBy["dotwide"];
    expect(wide).toBeDefined();
    expect(wide!.length).toBe(8);
    expect(w40.requiredBy["dotwide"]).toEqual(wide);
  });
});

describe("問い合わせの整合性ガードが実機の出力を誤検知しない", () => {
  // ガードはどれも「データが無い」を「問題が無い」に変換しないためのもので、
  // 失敗すると plan が止まる。実測の出力で誤検知しないことを確認しておく。
  const nativeAll = packageLines("pacman-qqn.txt");
  const foreignAll = packageLines("pacman-qqm.txt");
  const explicitNative = packageLines("pacman-qqen.txt");
  const explicitForeign = packageLines("pacman-qqem.txt");
  const { depPackages, requiredBy } = factsFromQi(parseQi(read("pacman-qi.txt")));

  test("-Qi の母集団が -Qqn ∪ -Qqm と一致する", () => {
    expect(() =>
      assertQiCoversAllPackages(Object.keys(requiredBy), nativeAll, foreignAll),
    ).not.toThrow();
    // 全 188 パッケージ（§1.7）。母集団が欠けていないことの念押し。
    expect(Object.keys(requiredBy).length).toBe(nativeAll.length + foreignAll.length);
  });

  test("explicit と dep で全体を覆っている（all − dep ⊆ explicit）", () => {
    expect(() =>
      assertExplicitCoversNonDeps("native", nativeAll, depPackages, explicitNative),
    ).not.toThrow();
    expect(() =>
      assertExplicitCoversNonDeps("foreign", foreignAll, depPackages, explicitForeign),
    ).not.toThrow();
  });

  test("-Qqen を 1 件削ると例外になる（切り詰めの検出）", () => {
    // explicit 側が短くなると削除候補も短くなる = plan が削除を過少報告する。
    expect(explicitNative.length).toBeGreaterThan(1);
    expect(() =>
      assertExplicitCoversNonDeps(
        "native",
        nativeAll,
        depPackages,
        explicitNative.slice(1),
      ),
    ).toThrow(SystemQueryError);
  });

  test("-Qqem を 1 件削ると例外になる", () => {
    expect(explicitForeign.length).toBeGreaterThan(1);
    expect(() =>
      assertExplicitCoversNonDeps(
        "foreign",
        foreignAll,
        depPackages,
        explicitForeign.slice(1),
      ),
    ).toThrow(SystemQueryError);
  });

  test("-Qi をレコード境界で切り詰めると例外になる", () => {
    // レコードの途中で切れた場合は factsFromQi が（`Install Reason` が無いので）
    // 落とす。危ないのは**空行で綺麗に切れた**場合で、パースは成功したまま
    // 「静かに短い一覧」になり orphan が実際より少なく出る。そこを母集団の
    // 突き合わせで捕まえる。
    const records = read("pacman-qi.txt").split("\n\n");
    const cut = records.slice(0, Math.floor(records.length / 2)).join("\n\n");

    const truncated = factsFromQi(parseQi(cut));
    expect(Object.keys(truncated.requiredBy).length).toBeGreaterThan(0);
    expect(Object.keys(truncated.requiredBy).length).toBeLessThan(
      nativeAll.length + foreignAll.length,
    );

    expect(() =>
      assertQiCoversAllPackages(Object.keys(truncated.requiredBy), nativeAll, foreignAll),
    ).toThrow(SystemQueryError);
  });
});

describe("ロケール事故を黙って通さない", () => {
  test("日本語に翻訳された出力は例外になる（orphan 0 件という嘘を防ぐ）", () => {
    // docs/system-queries.md §1.5: Name が「名前」に、Install Reason の値も翻訳される。
    // ここで落ちずに undefined を返すと、plan が「削除するものは無い」と嘘をつく。
    expect(() => factsFromQi(parseQi(read("pacman-qi-ja.txt")))).toThrow(SystemQueryError);
  });

  test("未知の Install Reason は例外になる", () => {
    expect(() =>
      factsFromQi([{ Name: "foo", "Install Reason": "Installed somehow" }]),
    ).toThrow(SystemQueryError);
  });

  test("Name の無いレコードは例外になる", () => {
    expect(() => factsFromQi([{ 名前: "bash" }])).toThrow(SystemQueryError);
  });
});

describe("systemctl list-unit-files を実機の出力でパースする", () => {
  // lib/import.ts のテストは合成データなので、実機で採取した出力でも確認する。
  test("--no-legend --plain の出力から名前と PRESET を取れる", () => {
    const units = parseUnitFiles(read("systemctl-list-unit-files-enabled.txt"));
    expect(units.length).toBeGreaterThan(10);

    // すべてユニット名の形をしていること（ヘッダや凡例が混ざっていない）。
    for (const u of units) {
      expect(u.name).toMatch(/\.[a-z]+$/);
      expect(u.name).not.toContain(" ");
    }

    // PRESET が両方の値で取れていること（§4.4 の区別の材料）。
    const presets = new Set(units.map((u) => u.preset));
    expect(presets.has("enabled")).toBe(true);
    expect(presets.has("disabled")).toBe(true);
  });

  test("テンプレートユニットがそのまま通る", () => {
    const units = parseUnitFiles(read("systemctl-list-unit-files-enabled.txt"));
    const names = units.map((u) => u.name);
    // getty@.service は DefaultInstance を持つため列挙される（§4.5）。
    expect(names).toContain("getty@.service");
  });

  test("--no-legend を付けない出力でもヘッダと凡例を落とす", () => {
    const withLegend = parseUnitFiles(read("systemctl-list-unit-files-enabled-legend.txt"));
    const plain = parseUnitFiles(read("systemctl-list-unit-files-enabled.txt"));
    expect(withLegend.map((u) => u.name)).toEqual(plain.map((u) => u.name));
  });

  test("テンプレートのインスタンスは一覧に出ないが、有効化リンクから拾える（§4.5）", () => {
    // 以前はここで「import がこれを拾えないのは仕様」としていたが、
    // plan.md FR-8 は有効化シンボリックリンクから拾ってコメントとして出すことを
    // 要求しており、lib/import.ts がそれを実装した。事実の対比に書き換えてある。
    const names = parseUnitFiles(read("systemctl-list-unit-files-enabled.txt")).map(
      (u) => u.name,
    );
    const paths = read("systemctl-enablement-symlinks.txt")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    const instances = parseEnablementSymlinks(paths);

    // systemctl 側の事実: 一覧には出ない（テンプレート本体も出ないことがある）。
    expect(names).not.toContain("dottmpl@inst1.service");
    expect(names).not.toContain("getty@tty1.service");

    // dot 側の対応: 有効化シンボリックリンクから拾う。
    // 「一覧に出ない」を「有効になっていない」に変換しない。
    expect(instances).toEqual(["dottmpl@inst1.service", "getty@tty1.service"]);

    // 拾うのはインスタンスだけ。テンプレート本体（`getty@.service`）は
    // 一覧側に出るので、こちらでは拾わない（二重に出さない）。
    expect(names).toContain("getty@.service");
    expect(instances).not.toContain("getty@.service");
  });
});

describe("CLI の -Qqdt / -Qqdtt では代用できないことの確認", () => {
  const strip = (s: string) =>
    s.split("\n").map((l) => l.trim()).filter((l) => l !== "").sort();

  test("-Qqdtt は decman の orphan に足りない（再帰が 1 段しか効かない）", () => {
    const qqdtt = strip(read("pacman-qqdtt.txt"));
    const all = [...expected.native, ...expected.foreign].sort();
    const missing = all.filter((p) => !qqdtt.includes(p));
    // oniguruma（jq 経由）と dotmid（dotleaf 経由）が抜ける。
    expect(missing).toEqual(["dotmid", "oniguruma"]);
  });

  test("-Qqdt は optdepends のみで必要とされるものも落とす", () => {
    const qqdt = strip(read("pacman-qqdt.txt"));
    expect(qqdt).not.toContain("bash-completion");
    expect(qqdt).not.toContain("dotopt");
  });

  test("native/foreign を先に絞らないと tree を誤って削除候補にする", () => {
    // tree は dep 理由だが、必要としているのは foreign の orphan である dotfpkg だけ。
    // 先に native で絞れば「候補外から必要とされている」ので orphan ではない。
    const facts = factsFrom("pacman-qi-subset.txt");
    expect(facts.depPackages).toContain("tree");
    expect(computeOrphans(facts, "native")).not.toContain("tree");
    expect(facts.requiredBy["tree"]).toEqual(["dotfpkg"]);
  });
});
