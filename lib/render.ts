/**
 * plan の表示。
 *
 * plan.md §4 FR-7 の要求:
 * - 削除候補は**赤で強調し、件数を最後にもう一度表示する**
 * - **末尾の強調にはファイル・ディレクトリ・リンクの削除件数も含める。**
 *   パッケージ削除が 0 件でもファイル削除が多数ある plan はありえるので、
 *   パッケージだけを数えると強調行が出ずに見落とす。パッケージとパスは
 *   性質が違うので、1 つの数に混ぜず別の行で数える
 * - `--asdeps` 降格は削除とは別カテゴリで、強調しない
 * - 各行に出自（どのモジュールか）を表示する
 * - `pacman -Syu` が常に走ることを最後に明記する
 * - 配置先が読めないものは「確認できない（要 sudo）」と正直に出す
 */
import type { PathChange, PlanDiff, State, UnitDiff } from "./types.ts";
import { bold, cyan, dim, green, red, yellow } from "./output.ts";

function origin(origins: Record<string, string[]>, key: string): string {
  const mods = origins[key];
  if (!mods || mods.length === 0) return "";
  return dim(`  ← ${mods.join(", ")}`);
}

function section(title: string): string {
  return bold(title);
}

/** パッケージの差分を 1 ブロックにする。 */
function renderPackages(
  label: string,
  diff: { install: string[]; remove: string[]; demote: string[] },
  origins: Record<string, string[]>,
): string[] {
  if (diff.install.length === 0 && diff.remove.length === 0 && diff.demote.length === 0) {
    return [];
  }

  const lines = [section(label)];
  for (const p of diff.install) {
    lines.push(`  ${green("+")} ${p}${origin(origins, p)}`);
  }
  for (const p of diff.remove) {
    // 削除は赤で強調する（FR-7）
    lines.push(`  ${red("-")} ${red(p)} ${dim("削除")}`);
  }
  for (const p of diff.demote) {
    // 降格は削除ではないので強調しない（FR-7）
    lines.push(`  ${dim("~")} ${p} ${dim("依存へ降格（削除はされない）")}`);
  }
  lines.push("");
  return lines;
}

function renderUnits(label: string, diff: UnitDiff, origins: Record<string, string[]>): string[] {
  if (diff.enable.length === 0 && diff.disable.length === 0) return [];

  const lines = [section(label)];
  for (const u of diff.enable) {
    lines.push(`  ${green("+")} ${u} ${dim("有効化")}${origin(origins, u)}`);
  }
  for (const u of diff.disable) {
    lines.push(`  ${yellow("-")} ${u} ${dim("無効化")}`);
  }
  lines.push("");
  return lines;
}

const CHANGE_MARK: Record<PathChange["change"], string> = {
  add: green("+"),
  modify: cyan("~"),
  remove: red("-"),
  unknown: yellow("?"),
};

const CHANGE_LABEL: Record<PathChange["change"], string> = {
  add: "追加",
  modify: "変更",
  remove: "削除",
  unknown: "不明",
};

const KIND_LABEL: Record<PathChange["kind"], string> = {
  file: "ファイル",
  dir: "ディレクトリ",
  symlink: "リンク",
};

function renderPaths(paths: PathChange[]): string[] {
  if (paths.length === 0) return [];

  const lines = [section("ファイル・ディレクトリ・リンク")];
  for (const c of paths) {
    const mark = CHANGE_MARK[c.change];
    const label = CHANGE_LABEL[c.change];
    const target = c.change === "remove" ? red(c.target) : c.target;

    // dir は中のファイル数が本質なので出す。file / symlink の 1 件は冗長なので出さない。
    const count =
      c.kind === "dir" && c.fileCount > 0 ? dim(` (${c.fileCount} ファイル)`) : "";
    const mods = c.modules.length > 0 ? dim(`  ← ${c.modules.join(", ")}`) : "";

    lines.push(
      `  ${mark} ${target}${count} ${dim(`${KIND_LABEL[c.kind]}・${label}`)}${mods}`,
    );
    if (c.reason) {
      lines.push(`      ${yellow(c.reason)}`);
    }
  }
  lines.push("");
  return lines;
}

/**
 * 配置先の削除のまとめ。
 *
 * **箇所の数と消えうるファイル数は別の数**なので足し合わせない。dir の
 * `fileCount` は「配置先にあるファイル数」= 削除されうる**上限**の見積もりで
 * （lib/plan.ts の reasonDirRemoveCount）、配置先を列挙できなかった dir では
 * 0 になる。0 を「最大 0 ファイル」と出すと削除を過少報告することになるので、
 * 数えられなかった箇所は件数に混ぜず別に数える。
 *
 * 配置先が空の dir も同じく fileCount 0 なので「確認できない」側に入る。
 * 過剰報告（目で気づける方向）に倒すほうが、見落ちより安全。
 */
function summarizePathRemovals(paths: PathChange[]): {
  /** 削除される配置先の数。 */
  places: number;
  /** 消えうるファイル数の上限（数えられた dir と file / symlink の合計）。 */
  maxFiles: number;
  /** ファイル数を数えられなかった dir の数。 */
  uncounted: number;
  /** dir の削除が 1 つでもあるか（file / symlink は 1 箇所 = 1 ファイル）。 */
  hasDir: boolean;
} {
  let places = 0;
  let maxFiles = 0;
  let uncounted = 0;
  let hasDir = false;

  for (const c of paths) {
    if (c.change !== "remove") continue;
    places++;
    maxFiles += c.fileCount;
    if (c.kind === "dir") {
      hasDir = true;
      if (c.fileCount === 0) uncounted++;
    }
  }

  return { places, maxFiles, uncounted, hasDir };
}

/** 「配置先の削除: 3 箇所・最大 12 ファイル」の本文を組む。 */
function pathRemovalSummary(s: ReturnType<typeof summarizePathRemovals>): string {
  const parts: string[] = [`${s.places} 箇所`];
  // file / symlink は 1 箇所 = 1 ファイルなので、dir が混ざるときだけ
  // ファイル数を足す（箇所の数と同じ数を二度出しても情報が増えない）。
  if (s.hasDir && s.maxFiles > 0) parts.push(`最大 ${s.maxFiles} ファイル`);
  if (s.uncounted > 0) {
    parts.push(`うち ${s.uncounted} 箇所はファイル数を確認できない（要 sudo）`);
  }
  return `  ⚠ 配置先の削除: ${parts.join("・")}`;
}

export function renderPlan(diff: PlanDiff, state: State): string {
  const lines: string[] = [];

  if (diff.firstRun) {
    lines.push(
      yellow(
        "前回 apply の記録（.state/applied.json）がありません。初回の apply として表示します。",
      ),
      dim(
        "  ユニットとファイルの差分は「全部が新規」として出ます。decman は一度も宣言していない",
      ),
      dim("  ユニットには触らないので、無効化は起きません。"),
      "",
    );
  }

  lines.push(...renderPackages("パッケージ (pacman)", diff.pacman, state.origins.pacman));
  lines.push(...renderPackages("パッケージ (AUR)", diff.aur, state.origins.aur));
  lines.push(...renderUnits("systemd ユニット", diff.units, state.origins.units));

  for (const user of Object.keys(diff.userUnits).sort()) {
    const ud = diff.userUnits[user];
    if (!ud) continue;
    lines.push(...renderUnits(`systemd ユーザーユニット (${user})`, ud, state.origins.userUnits));
  }

  lines.push(...renderPaths(diff.paths));

  // --- まとめ ---
  const removeCount = diff.pacman.remove.length + diff.aur.remove.length;
  const installCount = diff.pacman.install.length + diff.aur.install.length;
  const demoteCount = diff.pacman.demote.length + diff.aur.demote.length;
  const unknownCount = diff.paths.filter((p) => p.change === "unknown").length;
  const pathCount = diff.paths.length;

  const nothing =
    installCount === 0 && removeCount === 0 && demoteCount === 0 && pathCount === 0 &&
    diff.units.enable.length === 0 && diff.units.disable.length === 0 &&
    Object.values(diff.userUnits).every((u) => u.enable.length === 0 && u.disable.length === 0);

  if (nothing) {
    lines.push(green("差分はありません。"), "");
  }

  lines.push(section("まとめ"));
  lines.push(`  インストール: ${installCount} 件`);
  if (demoteCount > 0) {
    lines.push(`  依存へ降格:   ${demoteCount} 件 ${dim("(削除ではない)")}`);
  }
  if (unknownCount > 0) {
    lines.push(
      `  ${yellow(`確認できず:   ${unknownCount} 件`)} ${dim("(配置先が読めない。要 sudo)")}`,
    );
  }

  // 削除の件数を最後にもう一度（FR-7）。
  // パッケージとパスは性質が違うので、1 つの数に混ぜず別の行にする。
  const pathRemoves = summarizePathRemovals(diff.paths);

  if (removeCount > 0 || pathRemoves.places > 0) {
    lines.push("");
    if (removeCount > 0) {
      lines.push(
        red(bold(`  ⚠ 削除候補: ${removeCount} 件`)) +
          dim(" — 宣言にも ignore にも無いパッケージが消えます"),
      );
    }
    if (pathRemoves.places > 0) {
      lines.push(
        red(bold(pathRemovalSummary(pathRemoves))) +
          dim(" — 前回 apply で置いたファイルが消えます（手で置いたものは残ります）"),
      );
    }
  }

  lines.push("");
  lines.push(
    dim("注意: apply は decman 経由で必ず `pacman -Syu` を実行します。"),
    dim("      設定の反映だけでなくシステム全体が更新されます。"),
  );

  return lines.join("\n");
}
