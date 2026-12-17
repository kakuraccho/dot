/**
 * apply の手順。
 *
 * ここは副作用そのものなので純粋関数にはできない。代わりに「何を実行するか」を
 * 組み立てる部分（buildDecmanCommand / decideSourceArg）を切り出してテストする。
 *
 * 根拠は docs/decman-notes.md:
 * - §A: `--source` を渡すと毎回 2 回プロンプトが出る → 変わったときだけ渡す
 * - §1 / 実機検証 5: decman は作ったディレクトリに chmod しないので umask に依存する
 *   → `umask 022` を設定してから起動する
 * - §5: apply は常に `pacman -Syu` を伴う
 */
import type { State } from "./types.ts";
import { run, runInteractive } from "./exec.ts";
import { readSourceMarker, writeAppliedState, writeSourceMarker } from "./config.ts";
import { dim, green, red, warn, yellow } from "./output.ts";

export const SNAPPER_CONFIG = "root";
export const SNAPSHOT_DESCRIPTION = "dot apply";

/**
 * `--source` を渡すべきか決める。
 *
 * decman は store に source の絶対パスを覚えており、`--source` を渡すと
 * `source_changed = True` になって毎回 2 回プロンプトが出る。初回と
 * パスが変わったときだけ渡し、それ以外は引数なしで起動する。
 */
export function decideSourceArg(
  sourcePy: string,
  marker: { sourcePath: string } | null,
): { passSource: boolean; reason: string } {
  if (marker === null) {
    return {
      passSource: true,
      reason: "初回なので --source を渡します（decman が 2 回確認を求めます）",
    };
  }
  if (marker.sourcePath !== sourcePy) {
    return {
      passSource: true,
      reason:
        `source のパスが前回（${marker.sourcePath}）から変わったので ` +
        "--source を渡します（decman が 2 回確認を求めます）",
    };
  }
  return { passSource: false, reason: "前回と同じ source なので --source は渡しません" };
}

/**
 * decman を起動するコマンドを組み立てる。
 *
 * `umask 022` を効かせるために sh 経由にする。Bun.spawn には umask を
 * 指定する手段が無く、decman はディレクトリに chmod しないため、
 * umask が緩いと `~/.config` が 0777 で作られてしまう（実機で確認済み）。
 */
export function buildDecmanCommand(
  sourcePy: string,
  passSource: boolean,
  extraArgs: string[] = [],
): string[] {
  const decman = ["sudo", "decman", ...extraArgs];
  if (passSource) {
    decman.push("--source", sourcePy);
  }
  const quoted = decman.map(shellQuote).join(" ");
  return ["sh", "-c", `umask 022; exec ${quoted}`];
}

function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// snapper
// ---------------------------------------------------------------------------

export type SnapshotState =
  | { available: true; preNumber: number }
  | { available: false; reason: string };

/** snapper が使えるか調べ、使えれば pre スナップショットを取る。 */
export async function createPreSnapshot(): Promise<SnapshotState> {
  if (Bun.which("snapper") === null) {
    return { available: false, reason: "snapper が見つかりません" };
  }

  const r = await run([
    "sudo",
    "snapper",
    "-c",
    SNAPPER_CONFIG,
    "create",
    "--type",
    "pre",
    "--print-number",
    "--description",
    SNAPSHOT_DESCRIPTION,
  ]);

  if (r.code !== 0) {
    return {
      available: false,
      reason: `snapper の pre スナップショットに失敗しました: ${r.stderr.trim() || r.stdout.trim()}`,
    };
  }

  const num = Number.parseInt(r.stdout.trim(), 10);
  if (!Number.isInteger(num)) {
    return {
      available: false,
      reason: `snapper が返した番号を解釈できません: ${JSON.stringify(r.stdout)}`,
    };
  }
  return { available: true, preNumber: num };
}

/**
 * post スナップショットを取る。**decman が失敗していても取る**
 * （失敗時の状態を残したほうがロールバックの判断に使える）。
 */
export async function createPostSnapshot(preNumber: number): Promise<number | null> {
  const r = await run([
    "sudo",
    "snapper",
    "-c",
    SNAPPER_CONFIG,
    "create",
    "--type",
    "post",
    "--pre-number",
    String(preNumber),
    "--print-number",
    "--description",
    SNAPSHOT_DESCRIPTION,
  ]);
  if (r.code !== 0) {
    warn(`post スナップショットに失敗しました: ${r.stderr.trim() || r.stdout.trim()}`);
    return null;
  }
  const num = Number.parseInt(r.stdout.trim(), 10);
  return Number.isInteger(num) ? num : null;
}

// ---------------------------------------------------------------------------
// apply 本体
// ---------------------------------------------------------------------------

export type ApplyOptions = {
  /** source.py の絶対パス。 */
  sourcePy: string;
  /** これから適用する state。成功したら applied.json に書く。 */
  state: State;
  /** decman に渡す追加の引数（`--only files` など）。 */
  extraArgs?: string[];
  /** snapper を使わない（テスト用）。 */
  skipSnapper?: boolean;
};

export type ApplyResult = {
  decmanCode: number;
  preNumber: number | null;
  postNumber: number | null;
  snapperSkippedReason: string | null;
};

export async function runApply(opts: ApplyOptions): Promise<ApplyResult> {
  const marker = readSourceMarker();
  const { passSource, reason } = decideSourceArg(opts.sourcePy, marker);
  console.log(dim(`  ${reason}`));

  // --- pre スナップショット ---
  let preNumber: number | null = null;
  let snapperSkippedReason: string | null = null;

  if (opts.skipSnapper) {
    snapperSkippedReason = "--no-snapshot が指定されました";
  } else {
    const snap = await createPreSnapshot();
    if (snap.available) {
      preNumber = snap.preNumber;
      console.log(dim(`  pre スナップショット #${preNumber} を作成しました`));
    } else {
      snapperSkippedReason = snap.reason;
    }
  }
  if (snapperSkippedReason !== null) {
    warn(`スナップショットを取りません: ${snapperSkippedReason}`);
  }

  // --- decman ---
  const cmd = buildDecmanCommand(opts.sourcePy, passSource, opts.extraArgs ?? []);
  console.log(dim(`  実行: ${cmd[2]}`));
  console.log();
  const decmanCode = await runInteractive(cmd);
  console.log();

  // --- post スナップショット（失敗していても取る） ---
  let postNumber: number | null = null;
  if (preNumber !== null) {
    postNumber = await createPostSnapshot(preNumber);
    if (postNumber !== null) {
      console.log(dim(`  post スナップショット #${postNumber} を作成しました`));
    }
  }

  // --- 成功時だけ状態を記録する ---
  if (decmanCode === 0) {
    writeAppliedState(opts.state);
    writeSourceMarker(opts.sourcePy);
    console.log(`${green("✓")} 反映しました。`);
  } else {
    console.error(
      `${red("decman が失敗しました")} (exit ${decmanCode})。` +
        `.state/applied.json は更新していません。`,
    );
    if (preNumber !== null) {
      console.error(
        yellow(
          `  失敗前の状態は snapper の #${preNumber} に残っています。` +
            `差分は 'sudo snapper -c ${SNAPPER_CONFIG} status ${preNumber}..${postNumber ?? "0"}' で見られます。`,
        ),
      );
    }
  }

  return { decmanCode, preNumber, postNumber, snapperSkippedReason };
}
