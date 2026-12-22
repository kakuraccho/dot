/**
 * リポジトリの場所の解決、config.ts の読み込み、build + validate。
 *
 * CLI の各コマンドから使う共通部分。副作用のある処理（fs アクセス）はここに閉じ、
 * merge / validate / plan は純粋関数に保つ（NF-7）。
 */
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

import type { Host, MergeResult, State, Violation } from "./types.ts";
import { canonicalStringify } from "./json.ts";
import { merge, resolveDotfilesRoot } from "./merge.ts";
import { validate } from "./validate.ts";
import { dim, red } from "./output.ts";

/** リポジトリルート。`import.meta.dir` が lib/ を指すのでその親。絶対パスを焼き込まない（NF-8）。 */
export const REPO_ROOT: string = resolve(dirname(import.meta.dir));

/**
 * config.ts と modules/ の置き場所。宣言は dotfiles 側に置き、dot はツールだけを持つ。
 * 既定は `~/dotfiles/dot`。環境変数 `DOT_CONFIG_DIR` で変えられる。
 */
export const CONFIG_DIR: string = resolve(
  process.env.DOT_CONFIG_DIR || join(homedir(), "dotfiles", "dot"),
);

export const STATE_PATH: string = join(REPO_ROOT, "state.json");
export const STATE_DIR: string = join(REPO_ROOT, ".state");
export const APPLIED_PATH: string = join(STATE_DIR, "applied.json");
export const SOURCE_PY_PATH: string = join(REPO_ROOT, "source.py");

export class ConfigError extends Error {}
export class ValidationError extends Error {
  constructor(readonly violations: Violation[]) {
    super(`${violations.length} 件の検証違反`);
  }
}

/**
 * 設定側から `import ... from "dot"` できるように、`<configDir>/node_modules/dot` を
 * このリポジトリへのリンクにする。dot を移動したときは張り直す。
 */
export function linkSelf(configDir: string = CONFIG_DIR, repoRoot: string = REPO_ROOT): void {
  const link = join(configDir, "node_modules", "dot");
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isSymbolicLink()) {
      throw new ConfigError(`${link} がリンクではありません。退避してからやり直してください。`);
    }
    if (readlinkSync(link) === repoRoot) return;
    unlinkSync(link);
  }
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(repoRoot, link, "dir");
}

/** config.ts を読んで Host を返す。 */
export async function loadHost(configDir: string = CONFIG_DIR): Promise<Host> {
  const configPath = join(configDir, "config.ts");
  if (!existsSync(configPath)) {
    throw new ConfigError(
      `config.ts が見つかりません: ${configPath}（場所は環境変数 DOT_CONFIG_DIR で変えられます）`,
    );
  }
  linkSelf(configDir);

  const mod = (await import(configPath)) as { default?: unknown };
  const host = mod.default;
  if (!host || typeof host !== "object") {
    throw new ConfigError("config.ts は defineHost({...}) を default export してください。");
  }

  const h = host as Partial<Host>;
  if (typeof h.user !== "string" || typeof h.home !== "string" || !Array.isArray(h.modules)) {
    throw new ConfigError(
      "config.ts の default export に user / home / modules が揃っていません。",
    );
  }
  if (h.dotfiles !== undefined && (typeof h.dotfiles !== "string" || h.dotfiles === "")) {
    throw new ConfigError("config.ts の dotfiles は空でない文字列で指定してください。");
  }
  const dotfilesRoot = resolveDotfilesRoot(h as Host, configDir);
  if (!existsSync(dotfilesRoot)) {
    throw new ConfigError(
      `dotfiles ディレクトリが見つかりません: ${dotfilesRoot}（config.ts の dotfiles: ${JSON.stringify(h.dotfiles ?? "files")}）`,
    );
  }
  return h as Host;
}

/** merge して validate する。違反があれば ValidationError を投げる。 */
export async function buildState(
  configDir: string = CONFIG_DIR,
): Promise<{ host: Host; result: MergeResult }> {
  const host = await loadHost(configDir);
  const result = merge(host, { repoRoot: configDir });
  const violations = validate(result, host, {
    srcExists: (absPath: string) => existsSync(absPath),
  });
  if (violations.length > 0) {
    throw new ValidationError(violations);
  }
  return { host, result };
}

/** state.json を書き出す。 */
export function writeState(state: State, path: string = STATE_PATH): void {
  writeFileSync(path, canonicalStringify(state), "utf-8");
}

/** 前回 apply に成功したときの state。無ければ null。 */
export function readAppliedState(path: string = APPLIED_PATH): State | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as State;
  } catch (e) {
    throw new ConfigError(
      `${path} が壊れています（${(e as Error).message}）。削除すれば次の apply で作り直されます。`,
    );
  }
}

/** apply 成功後に呼ぶ。state.json を .state/applied.json にコピーする。 */
export function writeAppliedState(state: State, path: string = APPLIED_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, canonicalStringify(state), "utf-8");
}

/**
 * decman に `--source` を渡したことの記録。
 *
 * decman は store に source の絶対パスを覚えており、`--source` を渡すと
 * 毎回 2 回プロンプトを出す（docs/decman-notes.md §A）。そのため
 * 「前回どのパスで `--source` を渡したか」を持っておき、変わったときだけ渡す。
 */
export type SourceMarker = { sourcePath: string };

const SOURCE_MARKER_PATH = join(STATE_DIR, "source-path.json");

export function readSourceMarker(path: string = SOURCE_MARKER_PATH): SourceMarker | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as SourceMarker;
  } catch {
    return null;
  }
}

export function writeSourceMarker(
  sourcePath: string,
  path: string = SOURCE_MARKER_PATH,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, canonicalStringify({ sourcePath }), "utf-8");
}

/** 検証違反を人間向けに整形する。 */
export function formatViolations(violations: Violation[]): string {
  const lines = [
    `${red("検証に失敗しました")}: ${violations.length} 件の違反があります。`,
    "",
  ];
  for (const v of violations) {
    const where = v.modules.length > 0 ? ` ${dim(`[${v.modules.join(", ")}]`)}` : "";
    lines.push(`  ${red(v.id)}${where} ${v.message}`);
  }
  lines.push("", "違反の意味は plan.md の §4 FR-4 を参照してください。");
  return lines.join("\n");
}
