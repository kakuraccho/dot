/**
 * plan の差分計算（FR-7）。
 *
 * 純粋関数（NF-7）: ファイルシステムも外部コマンドも直接は触らない。
 * 読み取りは全部 `PlanDeps` 経由で注入される。
 *
 * パッケージの差分は decman の実ロジック（docs/decman-notes.md §5）に合わせる。
 * native（同期 DB にある）と foreign（AUR など）は decman 側で厳密に分かれて
 * いるので、ここでも混ぜずに計算する。native 判定は
 * 「`facts.foreignPackages` に含まれない」こと。
 *
 * ユニットとファイルの差分は **システムの現状ではなく applied state と比べる**。
 * decman は自分の store を基準に「前回宣言したが今回宣言から外れたもの」だけを
 * 無効化・削除し、一度も宣言していないものには触らないため
 * （notes §3 / §9）。
 *
 * 可搬性（NF-8）: ファイルの変更判定は「配置先 + 内容」だけで行い、`src` の
 * パス文字列は一切比較に使わない。リポジトリを別のパスへ移すと state.json の
 * src が全部変わるので、パスで比べると「全ファイルが変更された」と誤表示する。
 */

import { posix as path } from "node:path";

import type {
  PackageDiff,
  PathChange,
  PathChangeKind,
  PlanDeps,
  PlanDiff,
  State,
  StateDir,
  StateFile,
  StateSymlink,
  SystemFacts,
  UnitDiff,
} from "./types.ts";

// ---------------------------------------------------------------------------
// 小道具
// ---------------------------------------------------------------------------

/** 重複を除いて昇順ソートする。`localeCompare` は環境依存なので使わない（NF-4）。 */
function uniqSorted(xs: Iterable<string>): string[] {
  return [...new Set(xs)].sort();
}

/** ロケール非依存の文字列比較。 */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `base` から `minus` の要素を全部引いて、昇順ソートして返す。 */
function subtract(
  base: Iterable<string>,
  ...minus: readonly Iterable<string>[]
): string[] {
  const out = new Set(base);
  for (const m of minus) {
    for (const x of m) out.delete(x);
  }
  return [...out].sort();
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// reason の文言（表示側で組み立て直さないよう、ここに集約する）
// ---------------------------------------------------------------------------

const REASON_TARGET_UNREADABLE =
  "配置先が読めないため変更の有無を確認できない（要 sudo）";

/**
 * 削除の件数が「上限の見積まり」であることの免責。
 *
 * decman が消すのは store の `all_files` に入っているファイル（= 自分が作ったもの）
 * だけで、手で置いたファイルは残る（notes §3）。store は 0600 で root しか読めず、
 * plan は非 root で動く（NF-2）ので、plan からはこの区別がつかない。
 */
const REASON_DECMAN_REMOVES_ONLY_ITS_OWN =
  "decman が作ったファイルなら削除されるが、手で置いたファイルは残る（plan からは区別できない）";

const REASON_DIR_REMOVE_COUNT_UNKNOWN =
  "配置先のディレクトリを列挙できないため、削除されるファイル数が数えられない（要 sudo）";

/** 宣言から外れた dir の、削除されるファイル数（上限）。 */
function reasonDirRemoveCount(count: number): string {
  return `削除されるファイルは最大 ${count} 件（配置先にあるファイル数）。${REASON_DECMAN_REMOVES_ONLY_ITS_OWN}`;
}

function reasonSrcUnreadable(src: string): string {
  return `src が読めないため変更の有無を確認できない: ${src}`;
}

function reasonDirPartiallyUnreadable(unknownCount: number): string {
  return `一部の配置先が読めないため、変更されるファイル数が実際より少ない可能性がある（確認できないファイル: ${unknownCount} 件）`;
}

function reasonDirAllUnreadable(unknownCount: number): string {
  return `${REASON_TARGET_UNREADABLE}: ${unknownCount} 件`;
}

const REASON_DIR_LIST_UNREADABLE =
  "配置先のディレクトリを列挙できないため、削除されるファイルの有無を確認できない（要 sudo）";

/** reason に並べる配置先の相対パスの上限。これを超えたら件数だけ出す。 */
const REASON_MAX_LISTED = 5;

/**
 * 配置先にだけあるファイル（= decman の削除候補）の reason。
 *
 * **plan からは「decman が作ったファイル」と「手で置いたファイル」を区別できない。**
 * decman は store の `all_files` 基準で自分が作ったものだけを消すが（notes §3）、
 * store（`/var/lib/decman/store.json`）は 0600 で root しか読めないので、非 root で
 * 動く plan（NF-2）はそこを見られない。両方の可能性を文面に出す。
 */
function reasonDirRemovalCandidates(rels: readonly string[]): string {
  const shown = rels.slice(0, REASON_MAX_LISTED).join(", ");
  const rest =
    rels.length > REASON_MAX_LISTED
      ? `, 他 ${rels.length - REASON_MAX_LISTED} 件`
      : "";
  return `配置先にだけあるファイルが ${rels.length} 件ある（${shown}${rest}）。${REASON_DECMAN_REMOVES_ONLY_ITS_OWN}`;
}

// ---------------------------------------------------------------------------
// パッケージ: orphan と推移的な依存元
// ---------------------------------------------------------------------------

/** native（同期 DB にある）か foreign（AUR など）か。decman が厳密に分けている。 */
export type PackageSide = "native" | "foreign";

/**
 * decman の `_get_orphans` 相当（notes §5 の事実 2 / 3、FR-7 の 3 段アルゴリズム）。
 *
 * 1. `facts.depPackages` のうち native（または foreign）のものを候補集合にする。
 *    **native / foreign の絞り込みを先に行う。** native の dep が AUR パッケージ
 *    から必要とされている場合、その dep は native orphan にはならない。
 * 2. 候補のうち、`facts.requiredBy[name]` に候補集合の外の要素が 1 つでもある
 *    ものを候補から外す。`requiredBy` は optional dependency を含まないので、
 *    「optdepends としてのみ必要とされているもの」も orphan になる。
 * 3. 変化がなくなるまで 2 を繰り返す。残りが orphan。
 *
 * 結果は最大の不動点（= 削除して閉じる集合）なので、ループ中に候補を削って
 * いっても最終結果は同じになる。
 */
export function computeOrphans(facts: SystemFacts, side: PackageSide): string[] {
  const foreign = new Set(facts.foreignPackages);
  const wantForeign = side === "foreign";

  // 手順 1: native / foreign の絞り込みを先に行う。
  const candidates = new Set(
    facts.depPackages.filter((p) => foreign.has(p) === wantForeign),
  );

  // 手順 2 / 3: 変化がなくなるまで繰り返す。
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of [...candidates]) {
      const requiredBy = facts.requiredBy[name] ?? [];
      if (requiredBy.some((r) => !candidates.has(r))) {
        candidates.delete(name);
        changed = true;
      }
    }
  }

  return [...candidates].sort();
}

/**
 * decman の `get_dependants` 相当。`requiredBy` を再帰的にたどった推移的な依存元の
 * 集合で、**自分自身を含む**。
 *
 * `requiredBy` には循環がありうる（相互依存や壊れた DB）ので、訪問済み集合で
 * 必ず打ち切る。
 */
export function getDependants(
  name: string,
  requiredBy: Record<string, string[]>,
): Set<string> {
  const seen = new Set<string>();
  const stack: string[] = [name];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === undefined) break;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const dependant of requiredBy[cur] ?? []) {
      if (!seen.has(dependant)) stack.push(dependant);
    }
  }
  return seen;
}

/**
 * 片側（native または foreign）のパッケージ差分。
 *
 * ```py
 * to_remove = (explicit | orphans) - declared - ignored
 * for pkg in to_remove:
 *     if get_dependants(pkg) & dependants_to_keep: set_as_dependencies(pkg)
 *     else:                                        remove(pkg)
 * ```
 */
function computePackageDiff(args: {
  /** 宣言（`next.pacman` / `next.aur`）。 */
  declared: readonly string[];
  /** 無視（`next.ignore.pacman` / `next.ignore.aur`）。 */
  ignored: readonly string[];
  /** この側の明示インストール済み（`facts.explicitNative` / `explicitForeign`）。 */
  explicit: readonly string[];
  /** この側の orphan。 */
  orphans: readonly string[];
  /** 推移的な依存元がここに入るなら削除せず `--asdeps` に降格する。 */
  keep: ReadonlySet<string>;
  requiredBy: Record<string, string[]>;
}): PackageDiff {
  const install = subtract(args.declared, args.explicit, args.ignored);

  const candidates = subtract(
    [...args.explicit, ...args.orphans],
    args.declared,
    args.ignored,
  );

  const remove: string[] = [];
  const demote: string[] = [];
  for (const pkg of candidates) {
    const dependants = getDependants(pkg, args.requiredBy);
    let kept = false;
    for (const d of dependants) {
      if (args.keep.has(d)) {
        kept = true;
        break;
      }
    }
    (kept ? demote : remove).push(pkg);
  }

  return { install, remove: remove.sort(), demote: demote.sort() };
}

// ---------------------------------------------------------------------------
// ユニット
// ---------------------------------------------------------------------------

/**
 * ユニットの差分。**システムの現状ではなく applied と比べる**（notes §9）。
 * applied が無い（初回）なら、宣言の全部が enable で disable は空。
 */
function computeUnitDiff(
  next: readonly string[],
  applied: readonly string[] | null,
): UnitDiff {
  const nextSet = new Set(next);
  const appliedSet = new Set(applied ?? []);
  return {
    enable: subtract(nextSet, appliedSet),
    disable: subtract(appliedSet, nextSet),
  };
}

/** `next` と `applied` の両方に出てくる全ユーザーを対象に計算する。 */
function computeUserUnitDiffs(
  next: Record<string, string[]>,
  applied: Record<string, string[]> | null,
): Record<string, UnitDiff> {
  const users = uniqSorted([
    ...Object.keys(next),
    ...Object.keys(applied ?? {}),
  ]);
  const out: Record<string, UnitDiff> = {};
  for (const user of users) {
    out[user] = computeUnitDiff(next[user] ?? [], applied?.[user] ?? null);
  }
  return out;
}

// ---------------------------------------------------------------------------
// files / dirs / symlinks
// ---------------------------------------------------------------------------

type PathKind = PathChange["kind"];

/** kind の表示順。target が同じときのタイブレークに使う（NF-4）。 */
const KIND_ORDER: Record<PathKind, number> = { file: 0, dir: 1, symlink: 2 };

/** 1 ファイルの比較結果。`"same"` は差分配列に入れない。 */
type Verdict =
  | { change: "same" }
  | { change: "modify" }
  | { change: "unknown"; reason: string };

/** 「両方にある配置先」の比較結果。変更なしは null で表す。 */
type ContentDiff = {
  change: PathChangeKind;
  fileCount: number;
  reason?: string;
};

/**
 * 「配置先の中身」と「宣言の中身」をバイト比較する。
 *
 * NF-8: 比較対象は中身だけで、`src` のパス文字列は使わない。`wantLabel` は
 * reason に出すためのもので、判定には関与しない。
 */
function compareBytesWithTarget(
  want: Uint8Array | null,
  wantLabel: string | null,
  target: string,
  deps: PlanDeps,
): Verdict {
  const got = deps.readTarget(target);
  // 配置先が無いなら、中身が読めるかに関わらず「作られる」ことは確実。
  if (got.kind === "missing") return { change: "modify" };
  if (got.kind === "unreadable") {
    return { change: "unknown", reason: REASON_TARGET_UNREADABLE };
  }
  if (want === null) {
    return {
      change: "unknown",
      reason: reasonSrcUnreadable(wantLabel ?? "(不明)"),
    };
  }
  return bytesEqual(want, got.bytes) ? { change: "same" } : { change: "modify" };
}

/** 宣言された file エントリの中身を取る。`src` と `content` は排他。 */
function wantedFileBytes(
  spec: StateFile,
  deps: PlanDeps,
): { bytes: Uint8Array | null; label: string | null } | null {
  if (spec.src !== undefined) {
    return { bytes: deps.readSrc(spec.src), label: spec.src };
  }
  if (spec.content !== undefined) {
    return { bytes: encoder.encode(spec.content), label: null };
  }
  return null;
}

/** 両方にある file の差分。変更なしなら null。 */
function diffFile(
  target: string,
  spec: StateFile,
  deps: PlanDeps,
): ContentDiff | null {
  const wanted = wantedFileBytes(spec, deps);
  if (wanted === null) {
    // merge が排他を保証しているので本来起きない。黙って「変更なし」にはしない。
    return {
      change: "unknown",
      fileCount: 1,
      reason: "宣言に src も content も無いため内容を比較できない",
    };
  }
  const verdict = compareBytesWithTarget(
    wanted.bytes,
    wanted.label,
    target,
    deps,
  );
  if (verdict.change === "same") return null;
  if (verdict.change === "unknown") {
    return { change: "unknown", fileCount: 1, reason: verdict.reason };
  }
  return { change: "modify", fileCount: 1 };
}

/**
 * 両方にある dir の差分。変更なしなら null。
 *
 * `Directory` は 1 ファイルずつのコピー（notes §4）なので、src 配下の各ファイルを
 * 配置先と比べる。
 *
 * それに加えて、**配置先にあって src に無いファイル**も見る。`files/` 側から
 * ファイルを 1 つ消した場合、decman は配置先の該当ファイルを削除するので
 * （store の `all_files` 基準。notes §3）、黙っていると「一番危険な方向の変更」が
 * plan から消える。ただし decman が消すのは自分が作ったファイルだけで、手で置いた
 * ファイルは残る。plan はこの区別がつかない（store が root しか読めない）ので、
 * 件数と両方の可能性を reason に出す。
 */
function diffDir(
  target: string,
  spec: StateDir,
  deps: PlanDeps,
): ContentDiff | null {
  const srcFiles = deps.listSrcFiles(spec.src);

  let modified = 0;
  let unknown = 0;
  for (const rel of srcFiles) {
    const srcPath = path.join(spec.src, rel);
    const verdict = compareBytesWithTarget(
      deps.readSrc(srcPath),
      srcPath,
      path.join(target, rel),
      deps,
    );
    if (verdict.change === "modify") modified++;
    else if (verdict.change === "unknown") unknown++;
  }

  // 配置先にだけあるファイル = decman の削除候補。
  const targetFiles = deps.listTargetFiles(target);
  const declared = new Set(srcFiles);
  const removalCandidates =
    targetFiles === null ? [] : targetFiles.filter((r) => !declared.has(r));
  const listUnreadable = targetFiles === null;

  const reasons: string[] = [];
  if (removalCandidates.length > 0) {
    reasons.push(reasonDirRemovalCandidates(removalCandidates));
  }

  // 確実に分かっていること（内容の差・削除候補）があるなら modify。
  // 確認できなかった分は reason に回し、「変更なし」とは絶対に言わない。
  const changed = modified + removalCandidates.length;
  if (changed > 0) {
    if (unknown > 0) reasons.push(reasonDirPartiallyUnreadable(unknown));
    if (listUnreadable) reasons.push(REASON_DIR_LIST_UNREADABLE);
    const diff: ContentDiff = { change: "modify", fileCount: changed };
    if (reasons.length > 0) diff.reason = reasons.join("。");
    return diff;
  }

  if (unknown > 0) reasons.push(reasonDirAllUnreadable(unknown));
  if (listUnreadable) reasons.push(REASON_DIR_LIST_UNREADABLE);
  if (reasons.length > 0) {
    return {
      change: "unknown",
      fileCount: unknown,
      reason: reasons.join("。"),
    };
  }
  return null;
}

/**
 * 両方にある symlink の差分。変更なしなら null。
 *
 * decman も `os.readlink` の一致で判定する。リンクでない / 存在しない場合は
 * `readLink` が null を返すので modify。
 */
function diffSymlink(
  target: string,
  spec: StateSymlink,
  deps: PlanDeps,
): ContentDiff | null {
  const current = deps.readLink(target);
  if (current === spec.target) return null;
  return { change: "modify", fileCount: 1 };
}

/** 出自。remove のときは applied 側から引く。 */
function modulesFor(
  state: State | null,
  kind: PathKind,
  target: string,
): string[] {
  if (state === null) return [];
  const origins =
    kind === "file"
      ? state.origins.files
      : kind === "dir"
        ? state.origins.dirs
        : state.origins.symlinks;
  return [...(origins[target] ?? [])].sort();
}

function specOf(
  state: State | null,
  kind: PathKind,
  target: string,
): StateFile | StateDir | StateSymlink | undefined {
  if (state === null) return undefined;
  if (kind === "file") return state.files[target];
  if (kind === "dir") return state.dirs[target];
  return state.symlinks[target];
}

/**
 * files / dirs / symlinks の差分。
 *
 * 返り値は target の昇順（同じ target に別 kind があれば kind でタイブレーク）で、
 * kind ごとにまとめない 1 本の配列（NF-4）。
 */
function computePathChanges(
  next: State,
  applied: State | null,
  deps: PlanDeps,
): PathChange[] {
  // (kind, target) の組を集める。同じ target が別の kind に化けた場合は
  // 「古い kind の remove」と「新しい kind の add」の 2 行になる。
  const keys = new Map<string, { kind: PathKind; target: string }>();
  const collect = (state: State | null) => {
    if (state === null) return;
    const groups: [PathKind, Record<string, unknown>][] = [
      ["file", state.files],
      ["dir", state.dirs],
      ["symlink", state.symlinks],
    ];
    for (const [kind, record] of groups) {
      for (const target of Object.keys(record)) {
        keys.set(`${kind}\0${target}`, { kind, target });
      }
    }
  };
  collect(next);
  collect(applied);

  const sorted = [...keys.values()].sort(
    (a, b) =>
      compareStrings(a.target, b.target) ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind],
  );

  const out: PathChange[] = [];
  for (const { kind, target } of sorted) {
    const nextSpec = specOf(next, kind, target);
    const appliedSpec = specOf(applied, kind, target);

    // --- remove: applied にあり next に無い ---
    if (nextSpec === undefined) {
      if (appliedSpec === undefined) continue;
      const modules = modulesFor(applied, kind, target);
      if (kind === "dir") {
        // 空になったディレクトリ自体は decman が消さない（notes §3）。消えるのは
        // 中のファイルなので、src ではなく**配置先**を列挙して件数を出す
        // （src はもう宣言に無いし、リポジトリを移していればパスも無効。NF-8）。
        const targetFiles = deps.listTargetFiles(target);
        const change: PathChange = {
          kind,
          target,
          change: "remove",
          fileCount: targetFiles === null ? 0 : targetFiles.length,
          modules,
        };
        if (targetFiles === null) {
          change.reason = REASON_DIR_REMOVE_COUNT_UNKNOWN;
        } else if (targetFiles.length > 0) {
          // 件数は上限の見積もり。実際に消えるのは decman が作ったものだけ。
          change.reason = reasonDirRemoveCount(targetFiles.length);
        }
        out.push(change);
      } else {
        out.push({ kind, target, change: "remove", fileCount: 1, modules });
      }
      continue;
    }

    const modules = modulesFor(next, kind, target);

    // --- add: next にあり applied に無い ---
    if (appliedSpec === undefined) {
      const fileCount =
        kind === "dir"
          ? deps.listSrcFiles((nextSpec as StateDir).src).length
          : 1;
      out.push({ kind, target, change: "add", fileCount, modules });
      continue;
    }

    // --- 両方にある: 中身を比べる（mode / owner だけのずれは無視する） ---
    const diff: ContentDiff | null =
      kind === "file"
        ? diffFile(target, nextSpec as StateFile, deps)
        : kind === "dir"
          ? diffDir(target, nextSpec as StateDir, deps)
          : diffSymlink(target, nextSpec as StateSymlink, deps);
    if (diff === null) continue;

    const change: PathChange = {
      kind,
      target,
      change: diff.change,
      fileCount: diff.fileCount,
      modules,
    };
    if (diff.reason !== undefined) change.reason = diff.reason;
    out.push(change);
  }

  return out;
}

// ---------------------------------------------------------------------------
// 本体
// ---------------------------------------------------------------------------

/**
 * plan の差分を計算する（FR-7）。
 *
 * @param next    これから適用する state
 * @param applied 前回 apply に成功した state。初回は null
 * @param facts   システムの現状（lib/system.ts が集める）
 * @param deps    注入する読み取り（NF-7）
 */
export function computePlan(
  next: State,
  applied: State | null,
  facts: SystemFacts,
  deps: PlanDeps,
): PlanDiff {
  const nativeOrphans = computeOrphans(facts, "native");
  const foreignOrphans = computeOrphans(facts, "foreign");

  // keep 集合の非対称は decman の実装どおり（notes §5）。
  // pacman 側には ignored_packages が入らないが、aur 側には
  // `aur.ignored_packages & explicit_foreign` が入る。勝手に対称にしないこと。
  const nativeKeep = new Set([...next.pacman, ...facts.explicitForeign]);

  const explicitForeign = new Set(facts.explicitForeign);
  const ignoredAurExplicit = next.ignore.aur.filter((p) =>
    explicitForeign.has(p),
  );
  const foreignKeep = new Set([
    ...next.aur,
    ...facts.explicitNative,
    ...ignoredAurExplicit,
  ]);

  const pacman = computePackageDiff({
    declared: next.pacman,
    ignored: next.ignore.pacman,
    explicit: facts.explicitNative,
    orphans: nativeOrphans,
    keep: nativeKeep,
    requiredBy: facts.requiredBy,
  });

  const aur = computePackageDiff({
    declared: next.aur,
    ignored: next.ignore.aur,
    explicit: facts.explicitForeign,
    orphans: foreignOrphans,
    keep: foreignKeep,
    requiredBy: facts.requiredBy,
  });

  return {
    pacman,
    aur,
    units: computeUnitDiff(next.units, applied?.units ?? null),
    userUnits: computeUserUnitDiffs(next.userUnits, applied?.userUnits ?? null),
    paths: computePathChanges(next, applied, deps),
    firstRun: applied === null,
  };
}
