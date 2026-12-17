/**
 * lib/import.ts（FR-8）のテスト。
 *
 * 純粋関数（`parseUnitFiles` / `renderImportedModule`）だけを対象にする。
 * `gatherFacts()` / `gatherEnabledUnits()` / `runImport()` は副作用なので呼ばない（NF-7）。
 *
 * tests/fixtures/import/*.txt は**手で書いた合成データ**（ファイル名の
 * `-synthetic` がその印）。実機で採った `systemctl list-unit-files` の出力は
 * 別途 docs/system-queries.md で検証中なので、確定したら実測の fixture を足す。
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  IMPORTED_MODULE_NAME,
  IMPORTED_MODULE_RELPATH,
  ImportError,
  PRESET_ENABLED_COMMENT,
  listEnablementSymlinks,
  parseEnablementSymlinks,
  parseUnitFiles,
  renderImportedModule,
  runImport,
  summarizeImport,
} from "../lib/import.ts";
import type { EnabledUnit, ImportInput } from "../lib/import.ts";
import type { Module } from "../lib/types.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const FIXTURES = join(import.meta.dir, "fixtures", "import");
const SYSTEM_FIXTURES = join(import.meta.dir, "fixtures", "system");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf-8");
}

/** 実機で採取した fixture（docs/system-queries.md §4.6）。 */
function systemFixture(name: string): string {
  return readFileSync(join(SYSTEM_FIXTURES, name), "utf-8");
}

function fixtureLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

function names(units: EnabledUnit[]): string[] {
  return units.map((u) => u.name);
}

function presetOf(units: EnabledUnit[], name: string): string | null | undefined {
  return units.find((u) => u.name === name)?.preset;
}

// ---------------------------------------------------------------------------
// parseUnitFiles
// ---------------------------------------------------------------------------

describe("parseUnitFiles", () => {
  test("3 列（UNIT FILE / STATE / PRESET）をパースする", () => {
    const units = parseUnitFiles(fixture("list-unit-files-3col-synthetic.txt"));

    // 名前の昇順（コードユニット比較なので大文字が先）。
    expect(names(units)).toEqual([
      "NetworkManager.service",
      "bluetooth.service",
      "docker.socket",
      "fstrim.timer",
      "getty@.service",
      "remote-fs.target",
      "sshd.service",
      "systemd-resolved.service",
      "systemd-timesyncd.service",
    ]);
    expect(presetOf(units, "bluetooth.service")).toBe("enabled");
    expect(presetOf(units, "sshd.service")).toBe("disabled");
  });

  test("2 列（PRESET 列が無い）なら preset は null になる", () => {
    const units = parseUnitFiles(fixture("list-unit-files-2col-synthetic.txt"));

    expect(names(units)).toEqual([
      "cronie.service",
      "cups.socket",
      "getty@.service",
      "paccache.timer",
    ]);
    for (const u of units) expect(u.preset).toBeNull();
  });

  test("--no-legend 無しのヘッダ行と末尾の凡例行を落とす", () => {
    const units = parseUnitFiles(fixture("list-unit-files-with-legend-synthetic.txt"));
    expect(names(units)).not.toContain("UNIT");
    expect(names(units)).toContain("dbus-broker.service");
    expect(names(units)).toContain("systemd-networkd.service");
    // 凡例の "6 unit files listed." は 1 列目がユニット名の形でないので落ちる。
    expect(units.every((u) => /\.[a-z]+$/.test(u.name))).toBe(true);
  });

  test("enabled 以外の STATE（disabled / static / generated）は捨てる", () => {
    const units = parseUnitFiles(fixture("list-unit-files-with-legend-synthetic.txt"));
    expect(names(units)).not.toContain("avahi-daemon.service");
    expect(names(units)).not.toContain("emergency.service");
    expect(names(units)).not.toContain("tmp.mount");
  });

  test("enabled-runtime は捨てる（/run の一時的な有効化を宣言にしない）", () => {
    // **このテストは書き換えてある。** 以前は「enabled-runtime も有効として扱う」
    // ことを仕様として固定していたが、plan.md FR-8 と
    // docs/system-queries.md §4.2 / §7 は「含めないのが正しい」としている。
    // `enabled-runtime` は `/run` 配下の一時的な有効化で再起動すると消えるため、
    // 宣言に入れると一時的な有効化が恒久的な宣言に化ける。
    const units = parseUnitFiles(fixture("list-unit-files-with-legend-synthetic.txt"));
    expect(names(units)).not.toContain("dev-sda1.swap");
    // enabled の行は残っている（フィルタが広すぎて全部落ちていない証拠）。
    expect(names(units)).toContain("dbus-broker.service");
  });

  test("実測の --state=enabled,enabled-runtime 出力から runtime 分だけを落とす", () => {
    // docs/system-queries.md §4.2 の実測 fixture。console-getty.service と
    // systemd-remount-fs.service が enabled-runtime。
    const units = parseUnitFiles(
      systemFixture("systemctl-list-unit-files-enabled-runtime.txt"),
    );
    expect(names(units)).not.toContain("console-getty.service");
    expect(names(units)).not.toContain("systemd-remount-fs.service");

    // 残りは `--state=enabled` だけの出力と一致する（落としすぎていない）。
    const enabled = parseUnitFiles(
      systemFixture("systemctl-list-unit-files-enabled.txt"),
    );
    expect(names(units)).toEqual(names(enabled));
  });

  test("空行・CRLF・前後の余分な空白を無視する", () => {
    const units = parseUnitFiles(
      "\r\n   \n  foo.service   enabled   enabled  \r\n\n\tbar.timer\tenabled\tdisabled\n\n",
    );
    expect(names(units)).toEqual(["bar.timer", "foo.service"]);
    expect(presetOf(units, "foo.service")).toBe("enabled");
  });

  test("テンプレートユニットとインスタンスをそのまま通す", () => {
    const units = parseUnitFiles(
      [
        "getty@.service enabled enabled",
        "getty@tty1.service enabled enabled",
        "user@1000.service enabled enabled",
      ].join("\n"),
    );
    expect(names(units)).toEqual([
      "getty@.service",
      "getty@tty1.service",
      "user@1000.service",
    ]);
  });

  test("1 列（ユニット名だけ）なら有効として扱い、preset は null", () => {
    const units = parseUnitFiles("foo.service\nbar.socket\n");
    expect(names(units)).toEqual(["bar.socket", "foo.service"]);
    for (const u of units) expect(u.preset).toBeNull();
  });

  test("4 列以上でも落ちず、4 列目以降は無視する", () => {
    const units = parseUnitFiles("foo.service enabled enabled vendor extra\n");
    expect(units).toEqual([{ name: "foo.service", preset: "enabled" }]);
  });

  test("PRESET が `-` のときは null にする", () => {
    const units = parseUnitFiles("foo.service enabled -\n");
    expect(units).toEqual([{ name: "foo.service", preset: null }]);
  });

  test("空の出力は空配列（0 件でも落ちない）", () => {
    expect(parseUnitFiles("")).toEqual([]);
    expect(parseUnitFiles("\n\n")).toEqual([]);
    expect(parseUnitFiles("0 unit files listed.\n")).toEqual([]);
  });

  test("重複した行は 1 件にまとめ、PRESET が取れている方を残す", () => {
    const units = parseUnitFiles("foo.service enabled\nfoo.service enabled enabled\n");
    expect(units).toEqual([{ name: "foo.service", preset: "enabled" }]);
  });

  test("ユニット以外の行（ヘッダ・区切り・メッセージ）を黙って落とす", () => {
    const units = parseUnitFiles(
      [
        "UNIT FILE STATE PRESET",
        "Failed to list unit files: Connection refused",
        "foo.service enabled enabled",
      ].join("\n"),
    );
    expect(names(units)).toEqual(["foo.service"]);
  });
});

// ---------------------------------------------------------------------------
// parseEnablementSymlinks（FR-8 / docs/system-queries.md §4.5）
// ---------------------------------------------------------------------------

/** 実測の有効化シンボリックリンク一覧。 */
const SYMLINK_FIXTURE = "systemctl-enablement-symlinks.txt";

describe("parseEnablementSymlinks", () => {
  test("実測の一覧からテンプレートのインスタンスだけを取り出す", () => {
    const got = parseEnablementSymlinks(fixtureLines(systemFixture(SYMLINK_FIXTURE)));

    // fixture に入っているインスタンスはこの 2 つだけ（§4.5）。
    expect(got).toEqual(["dottmpl@inst1.service", "getty@tty1.service"]);
  });

  test("@ を含まない普通のユニットは拾わない", () => {
    const got = parseEnablementSymlinks(fixtureLines(systemFixture(SYMLINK_FIXTURE)));
    expect(got).not.toContain("systemd-networkd.service");
    expect(got).not.toContain("remote-fs.target");
    expect(got).not.toContain("systemd-journald-audit.socket");
  });

  test("テンプレート本体（@ の直後が .）はインスタンスではない", () => {
    const got = parseEnablementSymlinks([
      "/etc/systemd/system/multi-user.target.wants/getty@.service",
      "/etc/systemd/system/multi-user.target.wants/getty@tty1.service",
      // `@` で終わる壊れた名前も落ちない。
      "/etc/systemd/system/multi-user.target.wants/broken@",
    ]);
    expect(got).toEqual(["getty@tty1.service"]);
  });

  test("*.requires/ も対象にする", () => {
    const got = parseEnablementSymlinks([
      "/etc/systemd/system/foo.service.requires/bar@1.service",
    ]);
    expect(got).toEqual(["bar@1.service"]);
  });

  test("複数のディレクトリに同じインスタンスがあっても 1 件（NF-4）", () => {
    const got = parseEnablementSymlinks([
      "/etc/systemd/system/multi-user.target.wants/a@1.service",
      "/etc/systemd/system/getty.target.wants/a@1.service",
      "/etc/systemd/system/b.target.wants/b@2.timer",
    ]);
    expect(got).toEqual(["a@1.service", "b@2.timer"]);
  });

  test("有効化ディレクトリ以外のパスは無視する", () => {
    const got = parseEnablementSymlinks([
      "/etc/systemd/system/dottmpl@inst1.service", // ユニットファイル本体
      "/etc/systemd/system/multi-user.target.d/override@1.conf",
      "/etc/systemd/system/multi-user.target.wants/ok@1.service",
    ]);
    expect(got).toEqual(["ok@1.service"]);
  });

  test("ユニットの形でない名前・空行は無視する", () => {
    const got = parseEnablementSymlinks([
      "",
      "   ",
      "/etc/systemd/system/multi-user.target.wants/README@1",
      "/etc/systemd/system/multi-user.target.wants/a@1.service\r",
    ]);
    expect(got).toEqual(["a@1.service"]);
  });

  test("入力が空なら空配列（例外にはしない）", () => {
    // ディレクトリが読めなかった場合もここに来る。空そのものは異常ではないので
    // 落とさず、「無いと確認できたわけではない」は生成物のコメントで伝える。
    expect(parseEnablementSymlinks([])).toEqual([]);
  });

  test("list-unit-files が取りこぼすインスタンスをここで拾える（§4.5 の穴）", () => {
    // これがこの関数の存在理由。`list-unit-files --state=enabled` には
    // dottmpl@inst1.service が出ないが、有効化シンボリックリンクには出る。
    // 「一覧に出ない」を「有効になっていない」に変換してはいけない。
    const listed = names(
      parseUnitFiles(systemFixture("systemctl-list-unit-files-enabled.txt")),
    );
    const fromSymlinks = parseEnablementSymlinks(
      fixtureLines(systemFixture(SYMLINK_FIXTURE)),
    );

    expect(listed).not.toContain("dottmpl@inst1.service");
    expect(listed).not.toContain("getty@tty1.service");
    expect(fromSymlinks).toContain("dottmpl@inst1.service");
    expect(fromSymlinks).toContain("getty@tty1.service");
  });
});

// ---------------------------------------------------------------------------
// renderImportedModule
// ---------------------------------------------------------------------------

const EMPTY_INPUT: ImportInput = {
  explicitNative: [],
  explicitForeign: [],
  enabledUnits: [],
  templateInstances: [],
  nativeOrphans: [],
  foreignOrphans: [],
};

function input(over: Partial<ImportInput>): ImportInput {
  return { ...EMPTY_INPUT, ...over };
}

/** 生成結果から `field: [...]` の中の文字列リテラルを取り出す（コメント行は無視）。 */
function arrayItems(content: string, field: string): string[] {
  const lines = content.split("\n");
  const start = lines.findIndex((l) => l.trimStart().startsWith(`${field}: [`));
  expect(start).toBeGreaterThanOrEqual(0);
  if (lines[start]!.includes("[]")) return [];

  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "],") break;
    const m = /^\s*"((?:[^"\\]|\\.)*)",/.exec(line);
    if (m !== null) out.push(JSON.parse(`"${m[1]}"`) as string);
  }
  return out;
}

/** その名前が出てくる行が全部コメントか。 */
function onlyInComments(content: string, needle: string): boolean {
  return content
    .split("\n")
    .filter((l) => l.includes(needle))
    .every((l) => l.trimStart().startsWith("//") || l.trimStart().startsWith("*"));
}

const SAMPLE: ImportInput = {
  explicitNative: ["linux", "base", "git", "bun", "base"],
  explicitForeign: ["paru-bin", "decman"],
  enabledUnits: [
    { name: "sshd.service", preset: "disabled" },
    { name: "getty@.service", preset: "enabled" },
    { name: "fstrim.timer", preset: "disabled" },
    { name: "NetworkManager.service", preset: "disabled" },
    { name: "systemd-timesyncd.service", preset: "enabled" },
  ],
  templateInstances: ["getty@tty1.service", "dottmpl@inst1.service"],
  nativeOrphans: ["libfoo", "libbar"],
  foreignOrphans: ["python-aur-helper-lib"],
};

describe("renderImportedModule", () => {
  test("pacman / aur / units がソート・重複排除されて入る", () => {
    const content = renderImportedModule(SAMPLE);

    expect(arrayItems(content, "pacman")).toEqual(["base", "bun", "git", "linux"]);
    expect(arrayItems(content, "aur")).toEqual(["decman", "paru-bin"]);
    expect(arrayItems(content, "units")).toEqual([
      "NetworkManager.service",
      "fstrim.timer",
      "getty@.service",
      "sshd.service",
      "systemd-timesyncd.service",
    ]);
  });

  test("入力の順番に依存しない（並べ替えても同じ出力）", () => {
    const shuffled: ImportInput = {
      explicitNative: [...SAMPLE.explicitNative].reverse(),
      explicitForeign: [...SAMPLE.explicitForeign].reverse(),
      enabledUnits: [...SAMPLE.enabledUnits].reverse(),
      templateInstances: [...SAMPLE.templateInstances].reverse(),
      nativeOrphans: [...SAMPLE.nativeOrphans].reverse(),
      foreignOrphans: [...SAMPLE.foreignOrphans].reverse(),
    };
    expect(renderImportedModule(shuffled)).toBe(renderImportedModule(SAMPLE));
  });

  test("同じ入力ならバイト単位で同一（NF-4）", () => {
    const a = new TextEncoder().encode(renderImportedModule(SAMPLE));
    const b = new TextEncoder().encode(renderImportedModule(SAMPLE));
    expect(a.length).toBe(b.length);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  test("日時やホスト名のような揺れる値を埋め込まない", () => {
    const content = renderImportedModule(SAMPLE);
    expect(content).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(content).not.toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  test("orphan はコメントだけに出て、pacman / aur の配列には入らない", () => {
    const content = renderImportedModule(SAMPLE);

    for (const orphan of [...SAMPLE.nativeOrphans, ...SAMPLE.foreignOrphans]) {
      expect(arrayItems(content, "pacman")).not.toContain(orphan);
      expect(arrayItems(content, "aur")).not.toContain(orphan);
      expect(content).toContain(orphan); // コメントには出る
      expect(onlyInComments(content, orphan)).toBe(true);
    }
  });

  test("orphan の ignore ブロックはコメントのままで、有効な ignore キーは作らない", () => {
    const content = renderImportedModule(SAMPLE);
    expect(onlyInComments(content, "ignore:")).toBe(true);
    expect(content).toContain('//     "libbar",');
    expect(content).toContain('//     "python-aur-helper-lib",');
  });

  test("orphan をモジュール本体に入れない理由と選択肢を書く", () => {
    const content = renderImportedModule(SAMPLE);
    expect(content).toContain("explicit");
    expect(content).toContain("pacman -Rns");
    expect(content).toContain("ignore");
  });

  test("orphan が 0 件ならその旨を書き、ignore の下書きは出さない", () => {
    const content = renderImportedModule(input({ explicitNative: ["base"] }));
    expect(content).toContain("orphan はありません");
    expect(content).not.toContain("//   pacman: [");
  });

  test("テンプレートのインスタンスはコメントだけに出て units には入らない", () => {
    const content = renderImportedModule(SAMPLE);

    for (const inst of SAMPLE.templateInstances) {
      expect(content).toContain(inst); // コメントには出る
      expect(arrayItems(content, "units")).not.toContain(inst);
      expect(onlyInComments(content, inst)).toBe(true);
    }
    // 拾い方（有効化シンボリックリンク）と、なぜ units に入れないかを書く。
    expect(content).toContain("/etc/systemd/system/*.wants/");
    expect(content).toContain("/etc/systemd/system/*.requires/");
    expect(content).toContain("list-unit-files");
    expect(content).toContain("§4.5");
  });

  test("インスタンスが 0 件でも「無い」と言い切らない（読めなかった可能性を書く）", () => {
    // ネガティブテスト。ディレクトリが読めなければ 0 件になるので、
    // 「0 件」を「取りこぼしは無い」と読ませてはいけない。
    const content = renderImportedModule(input({ explicitNative: ["base"] }));

    expect(content).toContain("見つかりませんでした");
    expect(content).toContain("確認できたわけではない");
    expect(content).toContain("systemctl is-enabled");
    // ユーザー側を読んでいないことも明記する。
    expect(content).toContain(".config/systemd/user");
  });

  test("units に入っているインスタンスはコメントに重複して出さない", () => {
    // getty@tty1.service が list-unit-files にも出た場合（DefaultInstance）。
    const content = renderImportedModule(
      input({
        enabledUnits: [{ name: "getty@tty1.service", preset: "disabled" }],
        templateInstances: ["getty@tty1.service", "dottmpl@inst1.service"],
      }),
    );

    expect(arrayItems(content, "units")).toEqual(["getty@tty1.service"]);
    expect(content).toContain("dottmpl@inst1.service");
    // 宣言済みのものを「漏れている」と案内しない。
    expect(onlyInComments(content, "getty@tty1.service")).toBe(false);
    const commented = content
      .split("\n")
      .filter((l) => l.trimStart().startsWith("//") && l.includes("getty@tty1.service"));
    expect(commented).toEqual([]);
    expect(content).toContain("テンプレートのインスタンス 1 件");
  });

  test("冒頭コメントに「下書き」「手で振り分ける」ことと件数を書く", () => {
    const content = renderImportedModule(SAMPLE);
    const header = content.slice(0, content.indexOf("import {"));

    expect(header).toContain("dot import");
    expect(header).toContain("下書き");
    expect(header).toContain("振り分け");
    expect(header).toContain("FR-8");
    expect(header).toContain("pacman 4 件");
    expect(header).toContain("aur 2 件");
    expect(header).toContain("units 5 件");
    expect(header).toContain("orphan native 2 件");
  });

  test("PRESET が enabled のユニットにだけコメントが付く", () => {
    const content = renderImportedModule(SAMPLE);
    const lines = content.split("\n");

    const lineOf = (unit: string): string =>
      lines.find((l) => l.trimStart().startsWith(`"${unit}"`)) ?? "";

    expect(lineOf("getty@.service")).toContain(PRESET_ENABLED_COMMENT);
    expect(lineOf("systemd-timesyncd.service")).toContain(PRESET_ENABLED_COMMENT);
    // 管理者が自分で有効にしたもの（PRESET が disabled）には付けない。
    expect(lineOf("sshd.service")).not.toContain(PRESET_ENABLED_COMMENT);
    expect(lineOf("NetworkManager.service")).not.toContain(PRESET_ENABLED_COMMENT);
    // プリセットで有効なものも units には入る（FR-8 はコメントで区別するだけ）。
    expect(arrayItems(content, "units")).toContain("getty@.service");
  });

  test("PRESET が全部 null なら区別せず、その旨を冒頭に書く", () => {
    const content = renderImportedModule(
      input({
        enabledUnits: [
          { name: "cronie.service", preset: null },
          { name: "cups.socket", preset: null },
        ],
      }),
    );

    expect(content).not.toContain(PRESET_ENABLED_COMMENT);
    expect(content).toContain("PRESET 列が取れなかった");
    expect(content).toContain("区別していない");
    expect(arrayItems(content, "units")).toEqual(["cronie.service", "cups.socket"]);
    // 件数は「うちプリセットで有効 0 件」になる。
    expect(content).toContain("うちプリセットで有効 0 件");
  });

  test("PRESET が取れているユニットと null のユニットが混ざってもコメントは enabled だけ", () => {
    const content = renderImportedModule(
      input({
        enabledUnits: [
          { name: "a.service", preset: "enabled" },
          { name: "b.service", preset: null },
          { name: "c.service", preset: "ignored" },
        ],
      }),
    );
    const line = (unit: string): string =>
      content.split("\n").find((l) => l.trimStart().startsWith(`"${unit}"`)) ?? "";

    expect(line("a.service")).toContain(PRESET_ENABLED_COMMENT);
    expect(line("b.service")).not.toContain("//");
    expect(line("c.service")).not.toContain("//");
    expect(content).not.toContain("PRESET 列が取れなかった");
  });

  test("ユニットの重複は 1 件にまとめ、PRESET が取れている方を残す", () => {
    const content = renderImportedModule(
      input({
        enabledUnits: [
          { name: "a.service", preset: null },
          { name: "a.service", preset: "enabled" },
        ],
      }),
    );
    expect(arrayItems(content, "units")).toEqual(["a.service"]);
    expect(content.split("\n").filter((l) => l.includes('"a.service",')).length).toBe(1);
  });

  test("空のシステムでも有効な TS になる（空配列 + 注記）", () => {
    const content = renderImportedModule(EMPTY_INPUT);
    expect(content).toContain("pacman: [],");
    expect(content).toContain("aur: [],");
    expect(content).toContain("units: [],");
    expect(content).toContain("export default defineModule({");
  });

  test("V-9 に通らないパッケージ名は配列に入れずコメントへ落とす", () => {
    const content = renderImportedModule(
      input({ explicitNative: ["ok-pkg", "Bad Name", "-leading"] }),
    );
    expect(arrayItems(content, "pacman")).toEqual(["ok-pkg"]);
    expect(onlyInComments(content, "Bad Name")).toBe(true);
    expect(onlyInComments(content, "-leading")).toBe(true);
    expect(content).toContain("V-9");
  });

  test("V-8 に通らないユニット名は配列に入れずコメントへ落とす", () => {
    const content = renderImportedModule(
      input({
        enabledUnits: [
          { name: "ok.service", preset: "enabled" },
          { name: "weird.device", preset: null },
        ],
      }),
    );
    expect(arrayItems(content, "units")).toEqual(["ok.service"]);
    expect(onlyInComments(content, "weird.device")).toBe(true);
    expect(content).toContain("V-8");
  });

  test("import パスは modules/imported.ts から見た ../lib/types.ts", () => {
    const content = renderImportedModule(SAMPLE);
    expect(content).toContain('import { defineModule } from "../lib/types.ts";');
  });

  test("defineModule を default export し、括弧が閉じている", () => {
    const content = renderImportedModule(SAMPLE);
    expect(content).toContain("export default defineModule({");
    expect(content.endsWith("});\n")).toBe(true);
    expect(content).toContain(`name: "${IMPORTED_MODULE_NAME}",`);
  });
});

// ---------------------------------------------------------------------------
// summarizeImport（CLI が表示するまとめ）
// ---------------------------------------------------------------------------

describe("summarizeImport", () => {
  test("件数が生成物の冒頭コメントと一致する", () => {
    const summary = summarizeImport(SAMPLE);
    const header = renderImportedModule(SAMPLE);

    expect(summary).toContain("pacman 4 件");
    expect(summary).toContain("aur 2 件");
    expect(summary).toContain("units 5 件");
    expect(summary).toContain("うちプリセットで有効 2 件");
    expect(header).toContain("pacman 4 件 / aur 2 件 / units 5 件（うちプリセットで有効 2 件）");
  });

  test("orphan の件数と次の手順を伝える（1〜3 行）", () => {
    const lines = summarizeImport(SAMPLE).split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines[1]).toContain("native 2 件");
    expect(lines[1]).toContain("foreign 1 件");
    expect(lines[2]).toContain("dot plan");
  });

  test("orphan が無ければ 2 行で、掃除の案内は出さない", () => {
    const lines = summarizeImport(input({ explicitNative: ["base"] })).split("\n");
    expect(lines.length).toBe(2);
    expect(lines[1]).toBe("orphan はありません。");
  });

  test("テンプレートのインスタンスを units に入れていないことを伝える", () => {
    const summary = summarizeImport(SAMPLE);
    expect(summary).toContain("テンプレートインスタンス 2 件");
    expect(summary).toContain("units に入れず");
    // 0 件のときは触れない（まとめは 1〜3 行に収める）。
    expect(summarizeImport(input({ explicitNative: ["base"] }))).not.toContain(
      "テンプレートインスタンス",
    );
  });

  test("V-8 / V-9 で除いた件数も伝える", () => {
    const summary = summarizeImport(
      input({ explicitNative: ["ok-pkg", "Bad Name"] }),
    );
    expect(summary).toContain("pacman 1 件");
    expect(summary).toContain("1 件はコメントに回しました");
  });
});

// ---------------------------------------------------------------------------
// listEnablementSymlinks（副作用。一時ディレクトリで確認する）
// ---------------------------------------------------------------------------

describe("listEnablementSymlinks", () => {
  test("*.wants / *.requires の中身だけを集め、他は無視する", () => {
    const root = mkdtempSync(join(tmpdir(), "dot-wants-"));
    try {
      mkdirSync(join(root, "multi-user.target.wants"));
      mkdirSync(join(root, "foo.service.requires"));
      mkdirSync(join(root, "multi-user.target.d")); // drop-in は対象外
      writeFileSync(join(root, "multi-user.target.wants", "getty@tty1.service"), "");
      writeFileSync(join(root, "foo.service.requires", "bar@1.service"), "");
      writeFileSync(join(root, "multi-user.target.d", "baz@1.service"), "");
      writeFileSync(join(root, "sshd.service"), ""); // ユニット本体
      writeFileSync(join(root, "broken.wants"), ""); // ディレクトリでない

      const got = parseEnablementSymlinks(listEnablementSymlinks([root]));
      expect(got).toEqual(["bar@1.service", "getty@tty1.service"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("読めないディレクトリでも例外にしない（import 全体を落とさない）", () => {
    // ただし 0 件を「取りこぼしは無い」と読ませてはいけないので、生成物側は
    // 「見つかりませんでした」に「確認できたわけではない」を添える
    //（renderImportedModule のテストを参照）。
    const missing = join(tmpdir(), "dot-does-not-exist-9c1f2a");
    expect(listEnablementSymlinks([missing])).toEqual([]);
    expect(listEnablementSymlinks([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 生成物が本当に TS として妥当か（tsc と実行の両方で確認する）
// ---------------------------------------------------------------------------

/**
 * `modules/imported.ts` と同じ位置関係の一時プロジェクトを作る。
 * `lib` は本物の lib へのシンボリックリンクにして、生成した文字列は
 * **1 バイトも書き換えずに**置く（`../lib/types.ts` がそのまま解決される）。
 */
function writeTempProject(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "dot-import-"));
  mkdirSync(join(dir, "modules"));
  symlinkSync(join(REPO_ROOT, "lib"), join(dir, "lib"), "dir");
  writeFileSync(join(dir, "modules", "imported.ts"), content, "utf-8");
  writeFileSync(
    join(dir, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          lib: ["ESNext"],
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "bundler",
          moduleDetection: "force",
          allowImportingTsExtensions: true,
          noEmit: true,
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
          types: [],
        },
        include: ["modules"],
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );
  return dir;
}

const hasTypescript = Bun.file(join(REPO_ROOT, "node_modules/typescript/package.json")).size > 0;

describe("生成した modules/imported.ts の妥当性", () => {
  test.skipIf(!hasTypescript)("tsc --noEmit を通る", async () => {
    const dir = writeTempProject(renderImportedModule(SAMPLE));
    try {
      const proc = Bun.spawn(["bunx", "tsc", "-p", join(dir, "tsconfig.json")], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(`${stdout}${stderr}`.trim()).toBe("");
      expect(code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("実際に import できて Module の中身が正しい", async () => {
    const dir = writeTempProject(renderImportedModule(SAMPLE));
    try {
      const mod = (await import(
        pathToFileURL(join(dir, "modules", "imported.ts")).href
      )) as { default: Module };

      expect(mod.default.name).toBe(IMPORTED_MODULE_NAME);
      expect(mod.default.pacman).toEqual(["base", "bun", "git", "linux"]);
      expect(mod.default.aur).toEqual(["decman", "paru-bin"]);
      expect(mod.default.units).toEqual([
        "NetworkManager.service",
        "fstrim.timer",
        "getty@.service",
        "sshd.service",
        "systemd-timesyncd.service",
      ]);
      // orphan はコメントなので、宣言としては存在しない。
      expect(mod.default.ignore).toBeUndefined();
      expect(mod.default.pacman).not.toContain("libfoo");
      expect(mod.default.aur).not.toContain("python-aur-helper-lib");
      // テンプレートのインスタンスも同じ（宣言すると管理対象になるため）。
      expect(mod.default.units).not.toContain("getty@tty1.service");
      expect(mod.default.units).not.toContain("dottmpl@inst1.service");
      // user ユニットは import しない（FR-8 は system ユニットだけ）。
      expect(mod.default.userUnits).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("既に modules/imported.ts があれば上書きせずエラーにする", async () => {
    // runImport は存在チェックを先に行うので、ここで pacman / systemctl は呼ばれない。
    const dir = mkdtempSync(join(tmpdir(), "dot-import-exists-"));
    try {
      mkdirSync(join(dir, "modules"));
      const path = join(dir, IMPORTED_MODULE_RELPATH);
      writeFileSync(path, "// 手で振り分けた結果\n", "utf-8");

      // `expect(...).rejects` は bun の型では void を返すので await が効かない
      //（`'await' has no effect on the type of this expression`）。
      // 拒否を自分で受け取ってから中身を見る。
      const err = await runImport(dir).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ImportError);
      expect((err as ImportError).message).toContain("上書きしません");
      expect((err as ImportError).message).toContain("mv "); // 退避の案内がある

      // 中身が守られている。
      expect(readFileSync(path, "utf-8")).toBe("// 手で振り分けた結果\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("空のシステムから生成したものも import できる", async () => {
    const dir = writeTempProject(renderImportedModule(EMPTY_INPUT));
    try {
      const mod = (await import(
        pathToFileURL(join(dir, "modules", "imported.ts")).href
      )) as { default: Module };
      expect(mod.default.pacman).toEqual([]);
      expect(mod.default.aur).toEqual([]);
      expect(mod.default.units).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
