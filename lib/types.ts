/**
 * dot の中心的な型定義と契約。
 *
 * このファイルは「複数の実装が食い違わないための契約」なので、
 * 署名を変えるときは merge / validate / plan / dot_loader.py の全部を見直すこと。
 */

// ---------------------------------------------------------------------------
// モジュール定義（ユーザーが modules/**/*.ts で書くもの）
// ---------------------------------------------------------------------------

/** File / Directory に共通のオプション。mode は "0644" のような 8 進文字列。 */
export type FileOpts = {
  /** 8 進文字列。例 "0644"。未指定なら decman の既定 0o644。 */
  mode?: string;
  /** ユーザー名。未指定かつ `~` 配下でなければ root:root になる。 */
  owner?: string;
  /** グループ名。未指定なら owner の既定グループ。 */
  group?: string;
  /** バイナリとして扱う（変数置換を無効化）。 */
  bin?: boolean;
};

/** 配置するファイル。文字列は dotfiles ディレクトリ（`Host.dotfiles`）からの相対パス。 */
export type FileSpec =
  | string
  | ({ src: string } & FileOpts)
  | ({ content: string } & FileOpts);

/** 配置するディレクトリ。文字列は dotfiles ディレクトリからの相対パス。mode はツリー内の全ファイルに一律適用。 */
export type DirSpec = string | ({ src: string } & FileOpts);

/**
 * シンボリックリンク。
 * 文字列と `target` は **システム上の絶対パス（リンク先）** であり、dotfiles 配下の相対パスではない。
 * その存在は検証しない（`/run/...` を指すのが正当な用途）。
 *
 * dotfiles 内のファイルを指すときは `{ dotfiles: "config/hypr" }`（= `repoFile()` の戻り値）。
 * こちらは dotfiles ディレクトリ（`Host.dotfiles`）からの相対パスで、存在も検証する（V-5）。
 */
export type SymlinkSpec =
  | string
  | { target: string; owner?: string; group?: string }
  | { dotfiles: string; owner?: string; group?: string };

export type Module = {
  /** 必須。一意。plan の表示と衝突エラーに使う。 */
  name: string;
  description?: string;
  pacman?: string[];
  aur?: string[];
  ignore?: { pacman?: string[]; aur?: string[] };
  /** system ユニット。 */
  units?: string[];
  /** メインユーザー（host.user）のユーザーユニット。 */
  userUnits?: string[];
  /** 配置先 → 中身。 */
  files?: Record<string, FileSpec>;
  /** 配置先 → dotfiles 配下のディレクトリ。 */
  dirs?: Record<string, DirSpec>;
  /** リンクを置く場所 → リンク先。 */
  symlinks?: Record<string, SymlinkSpec>;
};

export type Host = {
  user: string;
  home: string;
  /**
   * dotfiles ディレクトリ。files / dirs の src と `repoFile()` の基準になる。
   * `~` は home に展開し、相対パスは dot のリポジトリルートを基準にする。
   * 未指定なら DEFAULT_DOTFILES（リポジトリ内の `files/`）。
   */
  dotfiles?: string;
  modules: Module[];
  /** V-7 の必須パッケージ。未指定なら DEFAULT_REQUIRED_PACMAN を使う。 */
  requiredPacman?: string[];
  /** V-7 の必須 AUR パッケージ。未指定なら DEFAULT_REQUIRED_AUR を使う。 */
  requiredAur?: string[];
};

export function defineModule(m: Module): Module {
  return m;
}

export function defineHost(h: Host): Host {
  return h;
}

// ---------------------------------------------------------------------------
// state.json（生成物。dot_loader.py と plan が読む）
// ---------------------------------------------------------------------------

export const STATE_VERSION = 1;

/** decman の実行順。files をパッケージより後にする理由は docs/decman-notes.md §C。 */
export const EXECUTION_ORDER = ["pacman", "aur", "files", "systemd"] as const;

/** AUR の chroot ビルド先。/tmp は tmpfs なので避ける。docs/decman-notes.md §E。 */
export const AUR_BUILD_DIR = "/var/tmp/decman/build";

export const DEFAULT_REQUIRED_PACMAN = [
  "base",
  "base-devel",
  "btrfs-progs",
  "bun",
  "devtools",
  "git",
  "intel-ucode",
  "limine",
  "linux",
  "linux-firmware",
  "python",
  "snap-pac",
  "snapper",
  "sudo",
];

export const DEFAULT_REQUIRED_AUR = ["decman"];

/** `Host.dotfiles` の既定値。dot のリポジトリルートからの相対パス。 */
export const DEFAULT_DOTFILES = "files";

/**
 * state.json のファイルエントリ。
 * src と content はどちらか一方だけが入る（decman の File が排他なので）。
 * src は**絶対パス**（dotfiles ディレクトリ配下）。
 * 未指定のオプションはキー自体を省く（NF-4 決定性のため）。
 */
export type StateFile = {
  src?: string;
  content?: string;
  mode?: string;
  owner?: string;
  group?: string;
  bin?: boolean;
};

export type StateDir = {
  src: string;
  mode?: string;
  owner?: string;
  group?: string;
  bin?: boolean;
};

export type StateSymlink = {
  target: string;
  owner?: string;
  group?: string;
};

/**
 * 出自。項目 → それを宣言したモジュール名の配列（ソート済み）。
 * plan で「docker ← dev/docker」のように出すために使う。
 *
 * キーの意味に注意:
 * - `files` / `dirs` / `symlinks` のキーは**展開済みの配置先**（絶対パス）。
 * - `userUnits` のキーは**ユニット名**（ユーザー名ではない）。
 *   `State.userUnits` がユーザー名キーなのと逆なので混同しないこと。
 *   plan の表示で「pipewire.service ← desktop/audio」を出すためにこの形にしている。
 */
export type Origins = {
  pacman: Record<string, string[]>;
  aur: Record<string, string[]>;
  ignorePacman: Record<string, string[]>;
  ignoreAur: Record<string, string[]>;
  units: Record<string, string[]>;
  userUnits: Record<string, string[]>;
  files: Record<string, string[]>;
  dirs: Record<string, string[]>;
  symlinks: Record<string, string[]>;
};

export type State = {
  version: typeof STATE_VERSION;
  host: { user: string; home: string };
  /** ソート済み・重複なし。 */
  pacman: string[];
  aur: string[];
  ignore: { pacman: string[]; aur: string[] };
  units: string[];
  /** ユーザー名 → ユニット名の配列。v1 では host.user の 1 キーだけ。 */
  userUnits: Record<string, string[]>;
  /** 配置先の絶対パス → エントリ。 */
  files: Record<string, StateFile>;
  dirs: Record<string, StateDir>;
  symlinks: Record<string, StateSymlink>;
  origins: Origins;
  /** decman に渡す設定。 */
  decman: {
    executionOrder: string[];
    aurBuildDir: string;
  };
};

// ---------------------------------------------------------------------------
// 検証
// ---------------------------------------------------------------------------

export type ViolationId =
  | "V-1"
  | "V-2"
  | "V-3"
  | "V-4"
  | "V-5"
  | "V-6"
  | "V-7"
  | "V-8"
  | "V-9"
  | "V-10";

export type Violation = {
  id: ViolationId;
  /** 関係するモジュール名。複数モジュールにまたがる衝突なら全部入れる（ソート済み）。 */
  modules: string[];
  /** 違反したフィールド名。例 "pacman", "files", "symlinks"。 */
  field?: string;
  /** 違反した値。パッケージ名や配置先のパスなど。 */
  value?: string;
  /** 人間向けのメッセージ。モジュール名・フィールド・値を含める（NF-6）。 */
  message: string;
};

/**
 * validate に注入する副作用。純粋関数に保つため（NF-7）。
 */
export type ValidateDeps = {
  /** dotfiles 配下の src（絶対パス）が存在するか。V-5 で使う。 */
  srcExists(absPath: string): boolean;
};

// ---------------------------------------------------------------------------
// merge / validate の署名（実装は lib/merge.ts と lib/validate.ts）
// ---------------------------------------------------------------------------

export type MergeContext = {
  /** リポジトリルートの絶対パス。src を絶対パスにするのに使う。 */
  repoRoot: string;
};

/**
 * 同じ配置先に対する「1 モジュールの 1 宣言」。
 *
 * merge は衝突でエラーにせず、全部の宣言をここに残す。V-3 / V-4 / V-5 の
 * 判定は validate の仕事なので、merge と validate で展開ロジックを
 * 二重に持たないためにこの形で受け渡す。
 */
export type Placement = {
  kind: "file" | "dir" | "symlink";
  /** `~` 展開と正規化を済ませた絶対パス。 */
  target: string;
  /** 宣言したモジュール名。 */
  module: string;
  /**
   * 中身の指紋。解決後のエントリを正規化 JSON にしたもの。
   * 同じ配置先でこれが食い違えば V-3。一致していれば重複宣言を許す。
   */
  fingerprint: string;
  /** src の絶対パス（V-5 の存在確認に使う）。content 指定なら undefined。 */
  absSrc?: string;
  /** src の元の相対パス（エラーメッセージ用）。 */
  rawSrc?: string;
};

export type MergeResult = {
  state: State;
  placements: Placement[];
};

/** lib/merge.ts の実装。 */
export type MergeFn = (host: Host, ctx: MergeContext) => MergeResult;

/** lib/validate.ts の実装。違反が無ければ空配列。 */
export type ValidateFn = (
  result: MergeResult,
  host: Host,
  deps: ValidateDeps,
) => Violation[];

// ---------------------------------------------------------------------------
// plan（Phase 3）
// ---------------------------------------------------------------------------

/**
 * システムから読み取った事実。
 *
 * lib/system.ts が外部コマンドを叩いて集め、lib/plan.ts は純粋関数として
 * これを受け取るだけにする（NF-7）。パッケージ名の配列はソート済みとする。
 */
export type SystemFacts = {
  /** 明示インストール済みの native パッケージ（`pacman -Qqen` 相当）。 */
  explicitNative: string[];
  /** 明示インストール済みの foreign（AUR など）パッケージ（`pacman -Qqem` 相当）。 */
  explicitForeign: string[];
  /** インストール理由が「依存」のパッケージ。 */
  depPackages: string[];
  /** foreign なパッケージ（同期 DB に存在しないもの）。native 判定はこの補集合。 */
  foreignPackages: string[];
  /**
   * パッケージ名 → それを必要としているパッケージ名の配列。
   * **optional dependency は含めない**（decman の `compute_requiredby()` に合わせる）。
   */
  requiredBy: Record<string, string[]>;
};

export type PackageDiff = {
  /** 宣言にあり未インストール。 */
  install: string[];
  /** 削除される。 */
  remove: string[];
  /** 宣言済みパッケージの依存なので削除されず `--asdeps` に降格される。 */
  demote: string[];
};

export type UnitDiff = { enable: string[]; disable: string[] };

export type PathChangeKind = "add" | "modify" | "remove" | "unknown";

export type PathChange = {
  kind: "file" | "dir" | "symlink";
  /** 配置先の絶対パス。dir の場合は dir そのもののパス。 */
  target: string;
  change: PathChangeKind;
  /** dir のとき、変更されるファイル数。file / symlink では 1。 */
  fileCount: number;
  /** 出自のモジュール名（ソート済み）。 */
  modules: string[];
  /** change が "unknown" の理由。例「配置先が読めない（要 sudo）」。 */
  reason?: string;
};

export type PlanDiff = {
  pacman: PackageDiff;
  aur: PackageDiff;
  units: UnitDiff;
  /** ユーザー名 → ユニットの差分。 */
  userUnits: Record<string, UnitDiff>;
  paths: PathChange[];
  /** applied state が無い（初回）かどうか。plan の表示を変えるのに使う。 */
  firstRun: boolean;
};

/** plan に注入する副作用。純粋関数に保つため（NF-7）。 */
export type PlanDeps = {
  /** src（リポジトリ内）の中身。読めなければ null。 */
  readSrc(absPath: string): Uint8Array | null;
  /** 配置先の中身。root 所有で読めないことがあるので 3 値で返す。 */
  readTarget(
    absPath: string,
  ): { kind: "ok"; bytes: Uint8Array } | { kind: "missing" } | { kind: "unreadable" };
  /** dir の src 配下のファイルを列挙する（src からの相対パス、ソート済み）。 */
  listSrcFiles(absDir: string): string[];
  /**
   * **配置先**のディレクトリ配下にあるファイルを列挙する（配置先からの相対パス、ソート済み）。
   *
   * dir で管理しているツリーから `files/` 側のファイルを 1 つ消したとき、decman は
   * 配置先の該当ファイルを削除する（store の `all_files` 基準。notes §3）。
   * これを plan に出すために配置先の実態を見る必要がある。
   *
   * ディレクトリが無ければ空配列、読めなければ null を返す。
   */
  listTargetFiles(absDir: string): string[] | null;
  /** 現在のリンク先。シンボリックリンクでなければ null。 */
  readLink(absPath: string): string | null;
};

/** ユニット名として許すサフィックス（V-8）。 */
export const UNIT_SUFFIXES = [
  ".service",
  ".timer",
  ".socket",
  ".path",
  ".mount",
  ".target",
  ".automount",
  ".slice",
  ".swap",
];

/** パッケージ名の規則（V-9）。 */
export const PACKAGE_NAME_RE = /^[a-z0-9@._+-]+$/;
