/**
 * モジュールの合成（FR-3 / FR-5）。
 *
 * 純粋関数（NF-7）: ファイルシステムも環境変数も `process.cwd()` も見ない。
 * リポジトリルートは必ず `ctx.repoRoot` から取る（NF-8）。dotfiles ディレクトリは
 * `host.dotfiles` を `resolveDotfilesRoot` で絶対パスにして使う。
 *
 * 決定性（NF-4）: 配列は重複を除いて昇順ソートし、未指定のオプションは
 * キー自体を省く。`host.modules` の並び順が変わっても、宣言の集合が同じなら
 * `canonicalStringify(state)` はバイト単位で同一になる。
 *
 * 衝突はここでは一切エラーにしない。V-3 / V-4 / V-5 は validate の担当なので、
 * 全部の宣言を `placements` に残して渡す。
 */

import { posix as path } from "node:path";

import { canonicalStringify } from "./json.ts";
import {
  AUR_BUILD_DIR,
  DEFAULT_DOTFILES,
  EXECUTION_ORDER,
  STATE_VERSION,
  type DirSpec,
  type FileOpts,
  type FileSpec,
  type Host,
  type MergeContext,
  type MergeFn,
  type MergeResult,
  type Origins,
  type Placement,
  type State,
  type StateDir,
  type StateFile,
  type StateSymlink,
  type SymlinkSpec,
} from "./types.ts";

// ---------------------------------------------------------------------------
// 小道具
// ---------------------------------------------------------------------------

/**
 * 重複を除いて昇順ソートする。
 * 既定の `Array#sort` は UTF-16 コードユニット順なのでロケールに依存しない。
 * `localeCompare` は環境でキーの順番が変わるので使わない（NF-4）。
 */
function uniqSorted(xs: readonly string[]): string[] {
  return [...new Set(xs)].sort();
}

/** ロケール非依存の文字列比較。`sort` の比較関数に使う。 */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 末尾のスラッシュを落とす。ただしルート `/` は `/` のまま。 */
function stripTrailingSlash(p: string): string {
  let out = p;
  while (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/**
 * 配置先の先頭の `~` を `home` に展開して正規化する。
 *
 * - `~` 単独 → `home`
 * - `~/x` → `home/x`
 * - `~foo` のような他ユーザー表記は**展開しない**（V-6 で絶対パスでないとして落ちる）
 *
 * 正規化は `path.posix.normalize`（対象は Linux 固定）。`//` と `/./` を潰し、
 * 末尾のスラッシュを除く。
 */
export function expandPath(p: string, home: string): string {
  let out = p;
  if (p === "~") {
    out = home;
  } else if (p.startsWith("~/")) {
    out = `${home}/${p.slice(2)}`;
  }
  return stripTrailingSlash(path.normalize(out));
}

/** 展開済みの `target` が `home` 自身かその配下にあるか。 */
function isUnderHome(target: string, home: string): boolean {
  const h = stripTrailingSlash(path.normalize(home));
  if (target === h) return true;
  // h が "/" のときに "//" を作らないようにする。
  const prefix = h === "/" ? "/" : `${h}/`;
  return target.startsWith(prefix);
}

/**
 * owner の既定値。
 * 明示指定があればそれ。無ければ、**配置先**が `host.home` 配下なら `host.user`、
 * それ以外は `undefined`（= キーを省いて decman の既定 root:root に任せる）。
 */
function ownerFor(
  explicit: string | undefined,
  target: string,
  host: Host,
): string | undefined {
  if (explicit !== undefined) return explicit;
  return isUnderHome(target, host.home) ? host.user : undefined;
}

/**
 * dotfiles ディレクトリの絶対パス。
 *
 * `host.dotfiles`（未指定なら DEFAULT_DOTFILES）の `~` を `host.home` に展開し、
 * 相対パスなら `repoRoot` を基準にする。実行環境（cwd や $HOME）は見ない（NF-8）。
 */
export function resolveDotfilesRoot(host: Host, repoRoot: string): string {
  const raw = host.dotfiles ?? DEFAULT_DOTFILES;
  const expanded = raw === "~" || raw.startsWith("~/") ? expandPath(raw, host.home) : raw;
  const abs = expanded.startsWith("/") ? expanded : path.join(repoRoot, expanded);
  return stripTrailingSlash(path.normalize(abs));
}

/** dotfiles からの相対パスを絶対パスにする（FR-5）。 */
function resolveSrc(dotfilesRoot: string, rawSrc: string): string {
  return path.join(dotfilesRoot, rawSrc);
}

/** 文字列指定にはオプションが無いので空の FileOpts を返す。 */
function optsOf(spec: string | FileOpts): FileOpts {
  return typeof spec === "string" ? {} : spec;
}

// ---------------------------------------------------------------------------
// 1 宣言の解決
// ---------------------------------------------------------------------------

type Resolved<T> = {
  entry: T;
  /** content 指定なら undefined。 */
  absSrc: string | undefined;
  rawSrc: string | undefined;
};

function resolveFile(
  spec: FileSpec,
  target: string,
  host: Host,
  ctx: MergeContext,
): Resolved<StateFile> {
  const entry: StateFile = {};
  let absSrc: string | undefined;
  let rawSrc: string | undefined;

  if (typeof spec === "string") {
    rawSrc = spec;
  } else if ("src" in spec) {
    // src と content は排他。型の並び順どおり src を優先する。
    rawSrc = spec.src;
  } else if (spec.content !== undefined) {
    entry.content = spec.content;
  }

  if (rawSrc !== undefined) {
    absSrc = resolveSrc(resolveDotfilesRoot(host, ctx.repoRoot), rawSrc);
    entry.src = absSrc;
  }

  const opts = optsOf(spec);
  // 未指定のオプションはキーを作らない（NF-4）。
  if (opts.mode !== undefined) entry.mode = opts.mode;
  const owner = ownerFor(opts.owner, target, host);
  if (owner !== undefined) entry.owner = owner;
  if (opts.group !== undefined) entry.group = opts.group;
  if (opts.bin !== undefined) entry.bin = opts.bin;

  return { entry, absSrc, rawSrc };
}

function resolveDir(
  spec: DirSpec,
  target: string,
  host: Host,
  ctx: MergeContext,
): Resolved<StateDir> {
  const rawSrc = typeof spec === "string" ? spec : spec.src;
  const absSrc = resolveSrc(resolveDotfilesRoot(host, ctx.repoRoot), rawSrc);
  const entry: StateDir = { src: absSrc };

  const opts = optsOf(spec);
  if (opts.mode !== undefined) entry.mode = opts.mode;
  const owner = ownerFor(opts.owner, target, host);
  if (owner !== undefined) entry.owner = owner;
  if (opts.group !== undefined) entry.group = opts.group;
  if (opts.bin !== undefined) entry.bin = opts.bin;

  return { entry, absSrc, rawSrc };
}

function resolveSymlink(
  spec: SymlinkSpec,
  target: string,
  host: Host,
  ctx: MergeContext,
): Resolved<StateSymlink> {
  let entry: StateSymlink;
  let absSrc: string | undefined;
  let rawSrc: string | undefined;
  if (typeof spec !== "string" && "dotfiles" in spec) {
    // dotfiles 内を指すリンク（repoFile()）。src と同じく存在と包含を V-5 で見る。
    rawSrc = spec.dotfiles;
    absSrc = resolveSrc(resolveDotfilesRoot(host, ctx.repoRoot), rawSrc);
    entry = { target: absSrc };
  } else {
    // 値はシステム上の絶対パス（リンク先）なので dotfiles と結合してはいけない。
    // `~` の展開だけ行う。
    const rawTarget = typeof spec === "string" ? spec : spec.target;
    entry = { target: expandPath(rawTarget, host.home) };
  }

  const explicitOwner = typeof spec === "string" ? undefined : spec.owner;
  const group = typeof spec === "string" ? undefined : spec.group;

  // owner は**リンクを置く場所**で判定する（リンク先では判定しない）。
  const owner = ownerFor(explicitOwner, target, host);
  if (owner !== undefined) entry.owner = owner;
  if (group !== undefined) entry.group = group;

  return { entry, absSrc, rawSrc };
}

// ---------------------------------------------------------------------------
// 集計
// ---------------------------------------------------------------------------

type OriginAcc = { [K in keyof Origins]: Map<string, Set<string>> };

function newOriginAcc(): OriginAcc {
  return {
    pacman: new Map(),
    aur: new Map(),
    ignorePacman: new Map(),
    ignoreAur: new Map(),
    units: new Map(),
    userUnits: new Map(),
    files: new Map(),
    dirs: new Map(),
    symlinks: new Map(),
  };
}

function finalizeOriginMap(m: Map<string, Set<string>>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of [...m].sort((a, b) => compareStrings(a[0], b[0]))) {
    out[k] = uniqSorted([...v]);
  }
  return out;
}

function finalizeOrigins(acc: OriginAcc): Origins {
  return {
    pacman: finalizeOriginMap(acc.pacman),
    aur: finalizeOriginMap(acc.aur),
    ignorePacman: finalizeOriginMap(acc.ignorePacman),
    ignoreAur: finalizeOriginMap(acc.ignoreAur),
    units: finalizeOriginMap(acc.units),
    userUnits: finalizeOriginMap(acc.userUnits),
    files: finalizeOriginMap(acc.files),
    dirs: finalizeOriginMap(acc.dirs),
    symlinks: finalizeOriginMap(acc.symlinks),
  };
}

/** Map をキー昇順の素のオブジェクトにする。 */
function sortedRecord<T>(m: Map<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of [...m].sort((a, b) => compareStrings(a[0], b[0]))) {
    out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// merge
// ---------------------------------------------------------------------------

export function merge(host: Host, ctx: MergeContext): MergeResult {
  const origins = newOriginAcc();
  const note = (key: keyof Origins, item: string, moduleName: string): void => {
    let set = origins[key].get(item);
    if (set === undefined) {
      set = new Set();
      origins[key].set(item, set);
    }
    set.add(moduleName);
  };

  const pacman: string[] = [];
  const aur: string[] = [];
  const ignorePacman: string[] = [];
  const ignoreAur: string[] = [];
  const units: string[] = [];
  const userUnits: string[] = [];

  // 同じ配置先に複数の宣言があるときは最後の宣言で上書きする。
  // どれが残るかは問題にならない（食い違えば V-3 で validate が止める）。
  const files = new Map<string, StateFile>();
  const dirs = new Map<string, StateDir>();
  const symlinks = new Map<string, StateSymlink>();

  const placements: Placement[] = [];
  const addPlacement = (
    kind: Placement["kind"],
    target: string,
    moduleName: string,
    resolved: Resolved<unknown>,
  ): void => {
    const p: Placement = {
      kind,
      target,
      module: moduleName,
      // 解決後のエントリを正規化 JSON にしたもの。同じ中身なら必ず同じ文字列。
      fingerprint: canonicalStringify(resolved.entry),
    };
    if (resolved.absSrc !== undefined) p.absSrc = resolved.absSrc;
    if (resolved.rawSrc !== undefined) p.rawSrc = resolved.rawSrc;
    placements.push(p);
  };

  for (const mod of host.modules) {
    for (const item of mod.pacman ?? []) {
      pacman.push(item);
      note("pacman", item, mod.name);
    }
    for (const item of mod.aur ?? []) {
      aur.push(item);
      note("aur", item, mod.name);
    }
    for (const item of mod.ignore?.pacman ?? []) {
      ignorePacman.push(item);
      note("ignorePacman", item, mod.name);
    }
    for (const item of mod.ignore?.aur ?? []) {
      ignoreAur.push(item);
      note("ignoreAur", item, mod.name);
    }
    for (const item of mod.units ?? []) {
      units.push(item);
      note("units", item, mod.name);
    }
    for (const item of mod.userUnits ?? []) {
      userUnits.push(item);
      note("userUnits", item, mod.name);
    }

    for (const [rawTarget, spec] of Object.entries(mod.files ?? {})) {
      const target = expandPath(rawTarget, host.home);
      const resolved = resolveFile(spec, target, host, ctx);
      files.set(target, resolved.entry);
      note("files", target, mod.name);
      addPlacement("file", target, mod.name, resolved);
    }

    for (const [rawTarget, spec] of Object.entries(mod.dirs ?? {})) {
      const target = expandPath(rawTarget, host.home);
      const resolved = resolveDir(spec, target, host, ctx);
      dirs.set(target, resolved.entry);
      note("dirs", target, mod.name);
      addPlacement("dir", target, mod.name, resolved);
    }

    for (const [rawTarget, spec] of Object.entries(mod.symlinks ?? {})) {
      const target = expandPath(rawTarget, host.home);
      const resolved = resolveSymlink(spec, target, host, ctx);
      symlinks.set(target, resolved.entry);
      note("symlinks", target, mod.name);
      addPlacement("symlink", target, mod.name, resolved);
    }
  }

  // 宣言順に依存しないように並べ替える（NF-4）。
  // (target, kind, module) は 1 モジュール 1 種類あたりキーが一意なので全順序になる。
  placements.sort(
    (a, b) =>
      compareStrings(a.target, b.target) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.module, b.module),
  );

  const state: State = {
    version: STATE_VERSION,
    // 実行環境から推測せず config.ts の値をそのまま使う（NF-8 の 5）。
    host: { user: host.user, home: host.home },
    pacman: uniqSorted(pacman),
    aur: uniqSorted(aur),
    ignore: { pacman: uniqSorted(ignorePacman), aur: uniqSorted(ignoreAur) },
    units: uniqSorted(units),
    // 1 つも無ければ空オブジェクト。v1 では host.user の 1 キーだけ。
    userUnits:
      userUnits.length > 0 ? { [host.user]: uniqSorted(userUnits) } : {},
    files: sortedRecord(files),
    dirs: sortedRecord(dirs),
    symlinks: sortedRecord(symlinks),
    origins: finalizeOrigins(origins),
    decman: {
      executionOrder: [...EXECUTION_ORDER],
      aurBuildDir: AUR_BUILD_DIR,
    },
  };

  return { state, placements };
}

/** 署名が契約（types.ts の MergeFn）と一致していることをコンパイル時に確かめる。 */
const _signatureCheck: MergeFn = merge;
void _signatureCheck;
