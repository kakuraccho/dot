/**
 * `dot import`（plan.md §4 FR-8）。初回移行用に `modules/imported.ts` を生成する。
 *
 * 純粋関数（`parseUnitFiles` / `parseEnablementSymlinks` / `renderImportedModule`）と
 * 副作用（`gatherEnabledUnits` / `listEnablementSymlinks` / `runImport`）を
 * 分けてある（NF-7）。システムの読み取りは lib/system.ts の `gatherFacts()` と
 * lib/exec.ts の `run()`（LC_ALL=C 固定）に任せ、orphan は lib/plan.ts の
 * `computeOrphans()` をそのまま使う。**import と plan で orphan の定義がずれると
 * FR-8 の目的（掃除すれば plan の削除候補が 0 件になること）が崩れる**ので、
 * ここで orphan を再実装してはいけない。
 *
 * 生成物に日時・ホスト名・リポジトリのパスは入れない。同じ入力からは同じバイト列が
 * 出るようにする（NF-4 の精神、NF-8）。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { PACKAGE_NAME_RE, UNIT_SUFFIXES } from "./types.ts";
import { run } from "./exec.ts";
import { gatherFacts } from "./system.ts";
import { computeOrphans } from "./plan.ts";

// ---------------------------------------------------------------------------
// 入力の型
// ---------------------------------------------------------------------------

/** `systemctl list-unit-files` の 1 行。 */
export type EnabledUnit = {
  name: string;
  /**
   * systemctl の PRESET 列。`"enabled"` / `"disabled"` / `"ignored"` など。
   * 列が無い環境（2 列出力）や `-` のときは null。
   */
  preset: string | null;
};

/** `renderImportedModule` の入力。副作用を持たないよう、全部注入する（NF-7）。 */
export type ImportInput = {
  /** `pacman -Qqen`。 */
  explicitNative: string[];
  /** `pacman -Qqem`。 */
  explicitForeign: string[];
  /** 有効な system ユニット。 */
  enabledUnits: EnabledUnit[];
  /**
   * 有効化シンボリックリンクから拾ったテンプレートのインスタンス
   * （`getty@tty1.service` など）。`parseEnablementSymlinks` の結果。
   *
   * **省略可能にしていないのは意図的。** `systemctl list-unit-files` は
   * インスタンスを列挙しないので（docs/system-queries.md §4.5）、ここを
   * 既定の空配列にすると「集めなかった」が「1 件も無い」と区別できなくなる。
   * 呼び出し側に必ず渡させる（集められなかったなら空配列を明示的に渡す）。
   */
  templateInstances: string[];
  /** `computeOrphans(facts, "native")` の結果。 */
  nativeOrphans: string[];
  /** `computeOrphans(facts, "foreign")` の結果。 */
  foreignOrphans: string[];
};

// ---------------------------------------------------------------------------
// 小道具
// ---------------------------------------------------------------------------

/** ロケール非依存の比較。`localeCompare` は環境依存なので使わない（NF-4）。 */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqSorted(xs: Iterable<string>): string[] {
  return [...new Set(xs)].sort(compareStrings);
}

/** TS の文字列リテラルにする。JSON.stringify はエスケープが決定的。 */
function quote(value: string): string {
  return JSON.stringify(value);
}

/** 行コメントに埋め込める形にする（改行と制御文字を落とす）。 */
function forComment(value: string): string {
  // eslint 的な意図: 生成物が `//` の途中で改行して壊れるのを防ぐ。
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

/** V-9 に通るパッケージ名か（lib/validate.ts の `badPackageNameReason` と同じ条件）。 */
function isValidPackageName(name: string): boolean {
  return (
    name.length > 0 &&
    PACKAGE_NAME_RE.test(name) &&
    !name.startsWith("-") &&
    !name.startsWith(".")
  );
}

/** V-8 に通るユニット名か。`foo@.service` や `foo@bar.service` も通る。 */
function hasUnitSuffix(name: string): boolean {
  return UNIT_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function partition<T>(
  xs: readonly T[],
  ok: (x: T) => boolean,
): { ok: T[]; bad: T[] } {
  const good: T[] = [];
  const bad: T[] = [];
  for (const x of xs) (ok(x) ? good : bad).push(x);
  return { ok: good, bad };
}

// ---------------------------------------------------------------------------
// systemctl list-unit-files のパース（純粋関数）
// ---------------------------------------------------------------------------

/**
 * systemd のユニット種別。1 列目がこれで終わる行だけを「ユニットの行」とみなす。
 * ヘッダ（`UNIT FILE STATE PRESET`）や凡例（`123 unit files listed.`）はこれで落ちる。
 */
const UNIT_FILE_SUFFIX_RE =
  /\.(automount|device|mount|path|scope|service|slice|snapshot|socket|swap|target|timer)$/;

/** PRESET 列の「値なし」表記。 */
const PRESET_NONE = new Set(["", "-", "n/a"]);

/**
 * STATE 列が「有効」か。**`enabled` だけを通し、`enabled-runtime` は捨てる。**
 *
 * `enabled-runtime` は `/run/systemd/system/*.wants/` 配下に置かれた
 * **再起動で消える一時的な有効化**で、`--state=enabled` にも含まれない
 * （docs/system-queries.md §4.2 の実測。`--state=enabled,enabled-runtime` を
 * 明示しないと出ない）。plan.md FR-8 と §7 はこれを
 * **import に含めないのが正しい**としている。宣言に入れてしまうと、
 * 一時的に有効化しただけのユニットが永続的な宣言に化ける。
 *
 * `startsWith("enabled")` にすると `enabled-runtime` も通ってしまうので、
 * 完全一致で比較する。
 */
function isEnabledState(state: string): boolean {
  return state.toLowerCase() === "enabled";
}

function normalizePreset(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const v = raw.trim();
  return PRESET_NONE.has(v.toLowerCase()) ? null : v;
}

/**
 * `systemctl list-unit-files --state=enabled --no-legend --plain` の出力をパースする。
 *
 * **列の構成は環境によって変わる**ので、空白区切りにしてから列数で場合分けする
 * 寛容なパーサにしてある（実機での書式の検証は docs/system-queries.md）。
 *
 * 許容する書式:
 * - 3 列（`UNIT FILE / STATE / PRESET`）と 2 列（`UNIT FILE / STATE`）の両方
 * - 1 列（ユニット名だけ）。STATE が読めないので「有効」として扱う
 * - 4 列以上。4 列目以降は無視する（将来 systemd が列を増やしても落ちない）
 * - `--no-legend` を付け忘れたときのヘッダ行と末尾の凡例行（1 列目の形で落とす）
 * - 空行、CRLF、前後の余分な空白
 * - テンプレートユニット（`foo@.service`）とインスタンス（`foo@bar.service`）
 *
 * `enabled` 以外の STATE（`enabled-runtime` / `disabled` / `static` / `masked` /
 * `generated` など）は捨てる。`--state=enabled` を付け忘れて全件が来ても、
 * 恒久的に有効なものだけが残る。
 *
 * 返り値はユニット名の昇順で重複なし（NF-4）。同じユニットが 2 回出てきたら、
 * PRESET が取れている方を優先する。
 */
export function parseUnitFiles(stdout: string): EnabledUnit[] {
  const byName = new Map<string, EnabledUnit>();

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r+$/, "").trim();
    if (line === "") continue;

    const tokens = line.split(/\s+/);
    const name = tokens[0];
    if (name === undefined || !UNIT_FILE_SUFFIX_RE.test(name)) continue;

    const state = tokens[1];
    if (state !== undefined && !isEnabledState(state)) continue;

    const preset = normalizePreset(tokens[2]);
    const existing = byName.get(name);
    if (existing === undefined || (existing.preset === null && preset !== null)) {
      byName.set(name, { name, preset });
    }
  }

  return [...byName.values()].sort((a, b) => compareStrings(a.name, b.name));
}

// ---------------------------------------------------------------------------
// 有効化シンボリックリンクのパース（純粋関数）
// ---------------------------------------------------------------------------

/**
 * 有効化シンボリックリンクが置かれるディレクトリの名前（`foo.target.wants` など）。
 * `systemctl enable` はここにリンクを作る（docs/system-queries.md §4.5）。
 */
const ENABLEMENT_DIR_RE = /\.(wants|requires)$/;

/** 有効化シンボリックリンクを探す system 側のディレクトリ。 */
export const SYSTEM_ENABLEMENT_ROOT = "/etc/systemd/system";

/**
 * ユーザー側のディレクトリ（`$HOME` からの相対）。
 * **import では読まない**（理由は `runImport` のコメント）。生成物のコメントで
 * 「自分で確認すること」と案内するためにここに持つ。
 */
export const USER_ENABLEMENT_RELDIR = ".config/systemd/user";

/**
 * テンプレートのインスタンス名か。
 *
 * 条件は「`@` を含み、**`@` の直後が `.` でない**」（plan.md FR-8）。
 * `foo@.service` はテンプレート本体なのでインスタンスではない。
 * `foo@bar.service` と `getty@tty1.service` はインスタンス。
 */
function isTemplateInstanceName(name: string): boolean {
  const at = name.indexOf("@");
  if (at < 0) return false;
  const next = name[at + 1];
  return next !== undefined && next !== ".";
}

/**
 * `*.wants/` と `*.requires/` 配下のエントリから、有効化済みのテンプレート
 * インスタンスの名前を取り出す（純粋関数）。
 *
 * **なぜ必要か（docs/system-queries.md §4.5 の実測）**:
 * `systemctl list-unit-files` は「ディスク上のユニットファイル」を列挙するので、
 * `systemctl enable dottmpl@inst1.service` で有効化したインスタンスは
 * `--state=enabled` にも出てこない（`is-enabled` は `enabled` を返すのに）。
 * `getty@.service` は `DefaultInstance` を持つのでテンプレート本体だけが列挙される、
 * という一貫性の無さもある。つまり `list-unit-files` だけを見ると
 * `getty@tty1.service` のようなインスタンスが import から丸ごと漏れる。
 *
 * 入力は `/etc/systemd/system/getty.target.wants/getty@tty1.service` のような
 * パスの一覧（ディレクトリの読み取りは `listEnablementSymlinks` に分けてある。NF-7）。
 * 親ディレクトリが分かる場合は `*.wants` / `*.requires` に限る（別のディレクトリの
 * 一覧を渡されても混ざらないようにするため）。
 *
 * 返り値は名前の昇順で重複なし（NF-4。同じユニットが複数の `.wants` に入りうる）。
 */
export function parseEnablementSymlinks(paths: readonly string[]): string[] {
  const out = new Set<string>();

  for (const raw of paths) {
    const line = raw.replace(/\r+$/, "").trim();
    if (line === "") continue;

    const parts = line.split("/").filter((p) => p !== "");
    const name = parts.at(-1);
    if (name === undefined) continue;

    // パスの形で渡された場合は、有効化ディレクトリの中身だけを対象にする。
    // 名前だけ（`/` を含まない）で渡された場合はそのまま通す。
    const parent = parts.at(-2);
    if (parent !== undefined && !ENABLEMENT_DIR_RE.test(parent)) continue;

    // `.service` などで終わらないものは systemd のユニットではない。
    if (!UNIT_FILE_SUFFIX_RE.test(name)) continue;
    if (!isTemplateInstanceName(name)) continue;

    out.add(name);
  }

  return [...out].sort(compareStrings);
}

// ---------------------------------------------------------------------------
// modules/imported.ts の生成（純粋関数）
// ---------------------------------------------------------------------------

/** 生成するモジュールの `name`。 */
export const IMPORTED_MODULE_NAME = "imported";

/** リポジトリルートからの相対パス。 */
export const IMPORTED_MODULE_RELPATH = "modules/imported.ts";

/** PRESET が `enabled` のユニットに付ける注記（FR-8）。 */
export const PRESET_ENABLED_COMMENT =
  "プリセットで有効。宣言しなくても有効になる";

/** 配列の 1 要素。 */
type ArrayItem = { value: string; comment?: string };

/** `  field: [ ... ],` を組み立てる。空なら注記付きの `[]` にする。 */
function arrayLines(
  field: string,
  items: readonly ArrayItem[],
  emptyNote: string,
): string[] {
  if (items.length === 0) {
    return [`  // ${emptyNote}`, `  ${field}: [],`];
  }
  const out = [`  ${field}: [`];
  for (const item of items) {
    const comment =
      item.comment === undefined ? "" : ` // ${forComment(item.comment)}`;
    out.push(`    ${quote(item.value)},${comment}`);
  }
  out.push("  ],");
  return out;
}

/** 配列に入れられなかった値（V-8 / V-9 違反）をコメントで残す。 */
function excludedLines(
  values: readonly string[],
  what: string,
  rule: string,
): string[] {
  if (values.length === 0) return [];
  const out = [
    `  // 次の ${values.length} 件は ${rule} に通らないため ${what} の配列に入れていない。`,
    "  // 宣言するなら名前を直すか、そもそも dot で管理しないか決めること:",
  ];
  for (const v of values) out.push(`  //   ${forComment(v)}`);
  return out;
}

/**
 * 冒頭のファイルコメント（FR-8）。
 *
 * 「これは下書きで、手で各モジュールへ振り分ける前提」であることと、
 * orphan をモジュール本体に入れていない理由をここに書く。
 */
function headerLines(info: {
  pacmanCount: number;
  aurCount: number;
  unitCount: number;
  presetEnabledCount: number;
  instanceCount: number;
  nativeOrphanCount: number;
  foreignOrphanCount: number;
  presetKnown: boolean;
}): string[] {
  const l: string[] = [];
  l.push("/**");
  l.push(" * `dot import` が生成した下書き。**完成した構成ではない。**");
  l.push(" *");
  l.push(
    " * いまのシステムに入っているもの（`pacman -Qqen` / `pacman -Qqem` /",
  );
  l.push(
    " * `systemctl list-unit-files --state=enabled`）をそのまま書き出しただけのファイル。",
  );
  l.push(
    " * **手で modules/ 配下の機能単位のモジュールへ振り分ける前提**（plan.md §4 FR-8）。",
  );
  l.push(" *");
  l.push(
    ` * 内訳: pacman ${info.pacmanCount} 件 / aur ${info.aurCount} 件 / units ${info.unitCount} 件` +
      `（うちプリセットで有効 ${info.presetEnabledCount} 件） /` +
      ` orphan native ${info.nativeOrphanCount} 件・foreign ${info.foreignOrphanCount} 件 /` +
      ` テンプレートのインスタンス ${info.instanceCount} 件（コメントのみ）`,
  );
  l.push(" *");
  l.push(" * 振り分けの手順（plan.md §7 Phase 5 の初回セットアップ）:");
  l.push(
    " *   1. このファイルの中身を modules/<分類>/<機能>.ts へ移す（例: modules/desktop/hyprland.ts）",
  );
  l.push(
    " *   2. 移し終えたらこのファイルを削除する（config.ts の modules には自動で入らない）",
  );
  l.push(" *   3. 下の orphan を掃除するか ignore に入れる");
  l.push(
    " *   4. `dot plan` でパッケージの削除候補が 0 件になったことを確認してから `dot apply`",
  );
  l.push(" *");
  l.push(" * ユニットのコメント:");
  if (info.presetKnown) {
    l.push(
      ` *   systemctl の PRESET 列が \`enabled\` のユニットには「${PRESET_ENABLED_COMMENT}」と`,
    );
    l.push(
      " *   コメントを付けてある。ディストリ標準で有効になるものなので、宣言から外しても",
    );
    l.push(
      " *   有効なままになる（FR-8 は「コメントで区別するだけでよい」としている）。",
    );
  } else {
    l.push(
      " *   **PRESET 列が取れなかったため、ディストリ標準で有効なユニットを区別していない。**",
    );
    l.push(
      " *   区別したいときは `systemctl list-unit-files --state=enabled` の PRESET 列を手で見ること。",
    );
  }
  l.push(" *");
  l.push(" * units に入っていないもの（どちらも意図的）:");
  l.push(
    " *   - `enabled-runtime` のユニット。`/run` 配下の一時的な有効化で、再起動すると",
  );
  l.push(
    " *     消える。宣言にすると一時的な有効化が恒久的な宣言に化けるため捨てている。",
  );
  l.push(
    " *   - テンプレートのインスタンス（`foo@inst.service`）。`list-unit-files` に出ない分を",
  );
  l.push(
    " *     有効化シンボリックリンクから拾い、下のコメントに出してある。管理したいものだけ",
  );
  l.push(" *     手で units へ移すこと。");
  l.push(" *");
  l.push(" * user ユニット（`systemctl --user`）は import していない。必要なら手で");
  l.push(" * `userUnits` に書く（FR-8 が対象にしているのは system ユニットだけ）。");
  l.push(" *");
  l.push(
    " * このファイルに日時・ホスト名・リポジトリのパスは入れない。同じシステムからは",
  );
  l.push(" * 同じ内容が出るようにしてある（NF-4 / NF-8）。");
  l.push(" */");
  return l;
}

/**
 * 有効化済みのテンプレートインスタンスを**コメントとして**出す（FR-8）。
 *
 * `units` 配列には入れない。宣言した瞬間に dot（decman）の管理対象になるので、
 * 管理するかどうかはオーナーが選ぶ前提にする。取りこぼしても decman は
 * 「一度も宣言していないユニットには触らない」ので勝手に無効化はされない
 * （docs/decman-notes.md §9）。
 *
 * **0 件のときに「無い」と言い切らない。** このディレクトリが読めなければ
 * 0 件になるので、「見つからなかった」と「存在しない」は区別できない。
 * 裏取りの方法を書く（docs/system-queries.md §4.5 は
 * `systemctl is-enabled <unit>` での確認を勧めている）。
 *
 * @param missing `units` に入らなかったインスタンス（`computeStats` が絞ったもの）
 */
function templateInstanceLines(missing: readonly string[]): string[] {
  const l: string[] = [];
  l.push(
    "  // --- 有効化済みのテンプレートインスタンス（コメントのみ。units には入れていない） ---",
  );
  l.push("  //");
  l.push(
    "  // `systemctl list-unit-files` はディスク上のユニットファイルを列挙するので、",
  );
  l.push(
    "  // `foo@inst.service` のような**インスタンスは一覧に出てこない**（実測。",
  );
  l.push(
    "  // docs/system-queries.md §4.5）。そこで有効化シンボリックリンクから拾っている:",
  );
  l.push(`  //   ${SYSTEM_ENABLEMENT_ROOT}/*.wants/`);
  l.push(`  //   ${SYSTEM_ENABLEMENT_ROOT}/*.requires/`);
  l.push("  //");
  l.push(
    "  // **units には入れていない。** 宣言した時点で dot の管理対象になるので、",
  );
  l.push(
    "  // 管理したいものだけを手で units へ移すこと。放置しても decman は一度も",
  );
  l.push(
    "  // 宣言していないユニットに触らないので、勝手に無効化されることはない。",
  );

  if (missing.length === 0) {
    l.push("  //");
    l.push(
      "  // 見つかりませんでした。**「1 件も無い」と確認できたわけではない**:",
    );
    l.push(
      "  // 上のディレクトリが読めなかった場合も 0 件になる。気になるときは手で確認すること:",
    );
    l.push(`  //   ls -l ${SYSTEM_ENABLEMENT_ROOT}/*.wants/`);
    l.push("  //   systemctl is-enabled <ユニット名>");
    l.push(
      `  // ユーザー側（~/${USER_ENABLEMENT_RELDIR}/*.wants/）は import が読んでいない。`,
    );
    return l;
  }

  l.push("  //");
  l.push(`  // ${missing.length} 件:`);
  for (const u of missing) l.push(`  //   ${quote(u)},`);
  l.push("  //");
  l.push(
    `  // ユーザー側（~/${USER_ENABLEMENT_RELDIR}/*.wants/）は import が読んでいない。`,
  );
  return l;
}

/**
 * orphan の一覧を**コメントとして**出す（FR-8 の最後の項目）。
 *
 * モジュール本体（`pacman` / `aur`）には絶対に入れない。宣言すると decman が
 * explicit としてインストールし直すので、依存だったパッケージが明示インストールへ
 * 昇格してしまう。オーナーは「掃除する」か「`ignore` に入れる」かを選ぶ。
 */
function orphanLines(native: readonly string[], foreign: readonly string[]): string[] {
  const l: string[] = [];
  l.push(
    "  // --- orphan（依存として入っているが、何からも必要とされていないもの） ---",
  );
  l.push("  //");
  l.push(
    "  // orphan は dot plan でパッケージの削除候補に入る（plan.md §4 FR-7 / FR-8）。",
  );
  l.push(
    "  // explicit だけを import しても plan が 0 件にならないのはこれが理由。",
  );
  l.push("  //");
  l.push(
    "  // **このモジュールの pacman / aur には入れていない。** 宣言すると decman が",
  );
  l.push(
    "  // explicit としてインストールし直し、依存だったパッケージが明示インストールへ",
  );
  l.push("  // 昇格してしまうため。次のどちらかを選ぶこと:");
  l.push("  //");
  l.push("  //   a. 掃除する: sudo pacman -Rns <名前>");
  l.push(
    "  //   b. 残す:     下の ignore ブロックのコメントを外す（explicit に昇格しない）",
  );

  if (native.length === 0 && foreign.length === 0) {
    l.push("  //");
    l.push("  // orphan はありません（このまま dot plan の削除候補は 0 件になります）。");
    return l;
  }

  l.push("  //");
  l.push(
    `  // native ${native.length} 件 / foreign ${foreign.length} 件:`,
  );
  l.push("  //");
  l.push("  // ignore: {");
  if (native.length > 0) {
    l.push("  //   pacman: [");
    for (const p of native) l.push(`  //     ${quote(p)},`);
    l.push("  //   ],");
  }
  if (foreign.length > 0) {
    l.push("  //   aur: [");
    for (const p of foreign) l.push(`  //     ${quote(p)},`);
    l.push("  //   ],");
  }
  l.push("  // },");
  return l;
}

/**
 * `modules/imported.ts` の中身を返す（FR-8）。
 *
 * 出力は決定的: 配列は全部ソート・重複排除し、入力の順番に依存しない。
 * import パスは `modules/imported.ts` から見た `../lib/types.ts`。
 */
export function renderImportedModule(input: ImportInput): string {
  const s = computeStats(input);
  const { nativeOrphans, foreignOrphans, pac, aur, unitParts, templateInstances } = s;
  const { presetEnabledCount, presetKnown } = s;

  const lines: string[] = [];
  lines.push(
    ...headerLines({
      pacmanCount: pac.ok.length,
      aurCount: aur.ok.length,
      unitCount: unitParts.ok.length,
      presetEnabledCount,
      instanceCount: templateInstances.length,
      nativeOrphanCount: nativeOrphans.length,
      foreignOrphanCount: foreignOrphans.length,
      presetKnown,
    }),
  );
  lines.push('import { defineModule } from "../lib/types.ts";');
  lines.push("");
  lines.push("export default defineModule({");
  lines.push(`  name: ${quote(IMPORTED_MODULE_NAME)},`);
  lines.push(
    `  description: ${quote("dot import が生成した下書き。手で各モジュールへ振り分ける")},`,
  );
  lines.push("");

  // --- pacman -------------------------------------------------------------
  lines.push(
    "  // `pacman -Qqen`（明示インストールされた native パッケージ）。",
  );
  lines.push(
    "  // 依存で入っているパッケージは含まない（decman が依存を自動で入れるため）。",
  );
  lines.push(
    ...arrayLines(
      "pacman",
      pac.ok.map((p) => ({ value: p })),
      "明示インストールされた native パッケージはありません。",
    ),
  );
  lines.push(...excludedLines(pac.bad, "pacman", "V-9（パッケージ名の規則）"));
  lines.push("");

  // --- aur ----------------------------------------------------------------
  lines.push(
    "  // `pacman -Qqem`（明示インストールされた foreign パッケージ = AUR など）。",
  );
  lines.push(
    ...arrayLines(
      "aur",
      aur.ok.map((p) => ({ value: p })),
      "明示インストールされた foreign パッケージはありません。",
    ),
  );
  lines.push(...excludedLines(aur.bad, "aur", "V-9（パッケージ名の規則）"));
  lines.push("");

  // --- units --------------------------------------------------------------
  lines.push(
    "  // `systemctl list-unit-files --state=enabled` で有効だった system ユニット。",
  );
  if (presetKnown) {
    lines.push(
      `  // PRESET 列が \`enabled\` のものには「${PRESET_ENABLED_COMMENT}」と注記してある。`,
    );
  } else {
    lines.push(
      "  // PRESET 列が取れなかったため、ディストリ標準で有効なものを区別していない。",
    );
  }
  lines.push(
    ...arrayLines(
      "units",
      unitParts.ok.map((u) =>
        isPresetEnabled(u)
          ? { value: u.name, comment: PRESET_ENABLED_COMMENT }
          : { value: u.name },
      ),
      "有効な system ユニットはありません。",
    ),
  );
  lines.push(
    ...excludedLines(
      unitParts.bad.map((u) => u.name),
      "units",
      `V-8（${UNIT_SUFFIXES.join(" ")} のどれかで終わること）`,
    ),
  );
  lines.push("");

  // --- テンプレートのインスタンス（コメントだけ） --------------------------
  lines.push(...templateInstanceLines(templateInstances));
  lines.push("");

  // --- orphan（コメントだけ） ---------------------------------------------
  lines.push(...orphanLines(nativeOrphans, foreignOrphans));

  lines.push("});");
  return `${lines.join("\n")}\n`;
}

/**
 * 生成物に出す内容と件数。
 *
 * **冒頭コメントの件数と CLI のまとめ（summary）を同じ計算から出すため**に
 * 切り出してある。両方で別に数えると、V-8 / V-9 で除いた分だけ食い違う。
 */
type ImportStats = {
  nativeOrphans: string[];
  foreignOrphans: string[];
  /** V-9 に通る native パッケージ（ok）と通らないもの（bad）。 */
  pac: { ok: string[]; bad: string[] };
  /** V-9 に通る foreign パッケージ。 */
  aur: { ok: string[]; bad: string[] };
  /** V-8 に通るユニットと通らないもの。 */
  unitParts: { ok: EnabledUnit[]; bad: EnabledUnit[] };
  presetEnabledCount: number;
  /** PRESET 列が 1 件でも取れているか。取れていなければ区別しない旨を書く。 */
  presetKnown: boolean;
  /**
   * 有効化シンボリックリンクから拾ったテンプレートインスタンスのうち、
   * `units` に入らなかったもの（= import から漏れる分）。
   */
  templateInstances: string[];
};

function computeStats(input: ImportInput): ImportStats {
  // V-8 / V-9 に通らない名前は配列に入れず、コメントに落とす。生成物が
  // そのまま dot check を通ることを FR-8 / Phase 4 が要求しているため。
  const pac = partition(uniqSorted(input.explicitNative), isValidPackageName);
  const aur = partition(uniqSorted(input.explicitForeign), isValidPackageName);

  const units = normalizeUnits(input.enabledUnits);
  const unitParts = partition(units, (u) => hasUnitSuffix(u.name));

  // `units` に入った名前と重複して出さない。`getty@tty1.service` のように
  // 一覧にも有効化リンクにも出るものを 2 回案内すると、宣言済みのものまで
  // 「漏れている」と読めてしまう。
  const declared = new Set(unitParts.ok.map((u) => u.name));

  return {
    nativeOrphans: uniqSorted(input.nativeOrphans),
    foreignOrphans: uniqSorted(input.foreignOrphans),
    pac,
    aur,
    unitParts,
    presetEnabledCount: unitParts.ok.filter(isPresetEnabled).length,
    presetKnown: units.some((u) => u.preset !== null),
    templateInstances: uniqSorted(input.templateInstances).filter(
      (u) => !declared.has(u),
    ),
  };
}

/** PRESET 列が `enabled`（= ディストリ標準で有効）か。 */
function isPresetEnabled(unit: EnabledUnit): boolean {
  return unit.preset !== null && unit.preset.toLowerCase() === "enabled";
}

/** ユニットを名前の昇順・重複なしにする。`parseUnitFiles` を経ない入力にも備える。 */
function normalizeUnits(units: readonly EnabledUnit[]): EnabledUnit[] {
  const byName = new Map<string, EnabledUnit>();
  for (const u of units) {
    const name = u.name.trim();
    if (name === "") continue;
    const existing = byName.get(name);
    if (existing === undefined || (existing.preset === null && u.preset !== null)) {
      byName.set(name, { name, preset: u.preset });
    }
  }
  return [...byName.values()].sort((a, b) => compareStrings(a.name, b.name));
}

// ---------------------------------------------------------------------------
// 副作用（システムの読み取りとファイルの書き出し）
// ---------------------------------------------------------------------------

export class ImportError extends Error {}

/**
 * ユニットの一覧を取るコマンド。前から順に試し、最初に成功したものを使う。
 *
 * `--plain` / `--no-legend` を受け付けない systemd でも諦めないよう、素の
 * `list-unit-files` へフォールバックする（`parseUnitFiles` はヘッダと凡例を
 * 落とせるので、どちらの出力でも同じ結果になる）。
 */
export const UNIT_FILES_COMMANDS: readonly string[][] = [
  [
    "systemctl",
    "list-unit-files",
    "--state=enabled",
    "--no-legend",
    "--plain",
    "--no-pager",
  ],
  ["systemctl", "list-unit-files", "--state=enabled", "--no-pager"],
];

/**
 * 有効な system ユニットを集める。外部コマンドは `run()` 経由（LC_ALL=C 固定）。
 */
export async function gatherEnabledUnits(): Promise<EnabledUnit[]> {
  if (Bun.which("systemctl") === null) {
    throw new ImportError(
      "systemctl が見つかりません。dot import は systemd のある環境で実行してください。",
    );
  }

  let last: { cmd: string[]; code: number; stderr: string } | null = null;
  for (const cmd of UNIT_FILES_COMMANDS) {
    const r = await run([...cmd]);
    if (r.code === 0) return parseUnitFiles(r.stdout);

    // 失敗していても出力がパースできるなら使う（終了コードは版によって揺れる）。
    const parsed = parseUnitFiles(r.stdout);
    if (parsed.length > 0) return parsed;
    last = { cmd: [...cmd], code: r.code, stderr: r.stderr };
  }

  throw new ImportError(
    `ユニットの一覧を取得できませんでした: ${last?.cmd.join(" ") ?? ""}` +
      ` (exit ${last?.code ?? "?"})\n${(last?.stderr ?? "").trim()}`,
  );
}

/**
 * `*.wants/` と `*.requires/` 配下のエントリのパスを集める（副作用）。
 *
 * パースは `parseEnablementSymlinks`（純粋関数）に分けてある。ここは
 * ディレクトリを読むだけ。
 *
 * **読めなかったディレクトリは飛ばす。** ここで落とすと、`/etc/systemd/system`
 * が読めない環境（ありえないが）で import 全体が失敗してしまう。取りこぼしの
 * 影響はコメントが出ないことだけで、decman は一度も宣言していないユニットに
 * 触らないので壊れはしない（docs/system-queries.md §4.5）。
 * **代わりに、0 件のときは生成物に「無いと確認できたわけではない」と書く**
 * （`templateInstanceLines`）。
 */
export function listEnablementSymlinks(roots: readonly string[]): string[] {
  const out: string[] = [];

  for (const root of roots) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!ENABLEMENT_DIR_RE.test(entry)) continue;
      const dir = join(root, entry);
      try {
        for (const name of readdirSync(dir)) out.push(join(dir, name));
      } catch {
        // ディレクトリでない（`.wants` という名前のファイル）など。飛ばす。
        continue;
      }
    }
  }

  return out;
}

/** 既にファイルがあるときのエラーメッセージ（手で振り分けた結果を守る）。 */
function alreadyExistsMessage(path: string): string {
  return (
    `${path} が既にあります。手で振り分けた結果を失わないよう、dot import は上書きしません。\n` +
    "作り直したいときは、先に退避するか削除してから実行してください:\n" +
    `  mv ${path} ${path}.bak\n` +
    `  # または rm ${path}`
  );
}

/**
 * CLI が表示する 1〜3 行のまとめ。
 *
 * 件数は `computeStats` から取る。生成物の冒頭コメントと同じ数字になるように
 * するため（V-8 / V-9 で除いた分がここだけ合わないと混乱する）。
 */
export function summarizeImport(input: ImportInput): string {
  const s = computeStats(input);
  const excluded =
    s.pac.bad.length + s.aur.bad.length + s.unitParts.bad.length;

  const lines = [
    `pacman ${s.pac.ok.length} 件 / aur ${s.aur.ok.length} 件 / ` +
      `units ${s.unitParts.ok.length} 件（うちプリセットで有効 ${s.presetEnabledCount} 件）を書き出しました。` +
      (excluded > 0
        ? `（名前が V-8 / V-9 に通らない ${excluded} 件はコメントに回しました）`
        : "") +
      (s.templateInstances.length > 0
        ? `（有効化済みのテンプレートインスタンス ${s.templateInstances.length} 件は` +
          " units に入れずコメントに出しました）"
        : ""),
  ];

  if (s.nativeOrphans.length + s.foreignOrphans.length === 0) {
    lines.push("orphan はありません。");
  } else {
    lines.push(
      `orphan は native ${s.nativeOrphans.length} 件 / foreign ${s.foreignOrphans.length} 件。` +
        "モジュール本体には入れず、ignore の下書きをコメントで書き出しました。",
    );
    lines.push(
      "掃除する（sudo pacman -Rns）か ignore に入れてから dot plan を実行すると、パッケージの削除候補が 0 件になります。",
    );
  }
  return lines.join("\n");
}

/**
 * `dot import` の本体（FR-8）。
 *
 * - `gatherFacts()`（lib/system.ts）と `systemctl list-unit-files` でデータを集める
 * - `list-unit-files` に出ないテンプレートのインスタンスを有効化シンボリックリンクから拾う
 * - orphan は `computeOrphans()`（lib/plan.ts）で計算する
 * - `<repoRoot>/modules/imported.ts` に書き出す
 * - **既にファイルがあれば上書きせずエラーにする**（手で振り分けた結果を失わないため）
 *
 * **ユーザー側（`~/.config/systemd/user/*.wants/`）は読まない。** `runImport` は
 * リポジトリルートしか受け取らず、`$HOME` から対象ユーザーを推測するのは
 * NF-8 の 5（ホスト設定は config.ts の値を使い、実行環境から推測しない）に反する。
 * FR-8 が import の対象にしているのも system ユニットだけなので、生成物の
 * コメントで「ユーザー側は読んでいない」と案内するに留める。
 */
export async function runImport(
  repoRoot: string,
): Promise<{ path: string; summary: string }> {
  const path = join(repoRoot, IMPORTED_MODULE_RELPATH);
  if (existsSync(path)) {
    throw new ImportError(alreadyExistsMessage(path));
  }

  const facts = await gatherFacts();
  const enabledUnits = await gatherEnabledUnits();
  const templateInstances = parseEnablementSymlinks(
    listEnablementSymlinks([SYSTEM_ENABLEMENT_ROOT]),
  );

  const input: ImportInput = {
    explicitNative: facts.explicitNative,
    explicitForeign: facts.explicitForeign,
    enabledUnits,
    templateInstances,
    nativeOrphans: computeOrphans(facts, "native"),
    foreignOrphans: computeOrphans(facts, "foreign"),
  };

  const content = renderImportedModule(input);
  mkdirSync(dirname(path), { recursive: true });
  try {
    // `wx` で「あれば失敗」。existsSync からの隙間で作られた場合も上書きしない。
    writeFileSync(path, content, { encoding: "utf-8", flag: "wx" });
  } catch (e) {
    if ((e as { code?: string }).code === "EEXIST") {
      throw new ImportError(alreadyExistsMessage(path));
    }
    throw e;
  }

  return { path, summary: summarizeImport(input) };
}
