/**
 * 外部コマンドの実行。副作用はここと lib/config.ts に閉じる（NF-7）。
 *
 * **必ず LC_ALL=C で呼ぶ。** `pacman -Qi` や `systemctl list-unit-files` の
 * 出力はロケールで翻訳されるため、日本語環境ではパースが壊れる。
 * 例外は、ユーザーに見せるために対話的に動かすコマンド（decman 本体）。
 */

export type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type RunOptions = {
  /** 追加・上書きする環境変数。LC_ALL=C より後に適用される。 */
  env?: Record<string, string>;
  /** 0 以外で終了したときに例外を投げる。既定 false。 */
  check?: boolean;
  cwd?: string;
};

export class CommandFailedError extends Error {
  constructor(
    readonly cmd: string[],
    readonly result: RunResult,
  ) {
    super(
      `コマンドが失敗しました (exit ${result.code}): ${cmd.join(" ")}\n` +
        (result.stderr.trim() || result.stdout.trim()),
    );
  }
}

/**
 * ロケールと端末幅を固定した環境を作る。
 *
 * `docs/system-queries.md` §1.4 / §1.5 の実測結果にもとづく:
 * - `pacman -Qi` は**フィールド名も値も翻訳される** → `LC_ALL=C` 必須
 * - **`COLUMNS` が子プロセスに漏れると値が折り返される** → 明示的に削除する
 *   （パイプかつ `COLUMNS` 未設定なら折り返しは起きない）
 */
function fixedLocaleEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    // ロケール関連は全部落としてから LC_ALL=C を入れる。
    if (k === "LANG" || k === "LANGUAGE" || k.startsWith("LC_")) continue;
    // 端末幅が漏れると pacman が値を折り返す。
    if (k === "COLUMNS" || k === "LINES") continue;
    env[k] = v;
  }
  env.LC_ALL = "C";
  env.LANG = "C";
  return { ...env, ...extra };
}

/** 出力を取り込んで返す。パース用。 */
export async function run(cmd: string[], opts: RunOptions = {}): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: fixedLocaleEnv(opts.env),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  const result: RunResult = { code, stdout, stderr };
  if (opts.check && code !== 0) {
    throw new CommandFailedError(cmd, result);
  }
  return result;
}

/**
 * 端末をそのまま渡して対話的に動かす。decman や snapper の sudo プロンプト、
 * pacman の確認に答えられるようにするため、stdin / stdout / stderr を継承する。
 *
 * ロケールは**固定しない**。ユーザーに見せる出力なので翻訳されてよい。
 */
export async function runInteractive(
  cmd: string[],
  opts: { env?: Record<string, string>; cwd?: string } = {},
): Promise<number> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }

  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: { ...env, ...opts.env },
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  return proc.exited;
}

/** コマンドが PATH にあるか。 */
export async function which(name: string): Promise<boolean> {
  return Bun.which(name) !== null;
}
