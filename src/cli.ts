#!/usr/bin/env bun
/**
 * dot の CLI。コマンドの振り分けだけを持つ薄い層。
 * 実処理は lib/ 側にあり、副作用は lib/config.ts / lib/exec.ts /
 * lib/system.ts / lib/deps.ts / lib/apply.ts に閉じている。
 */
import {
  APPLIED_PATH,
  buildState,
  CONFIG_DIR,
  ConfigError,
  formatViolations,
  linkSelf,
  readAppliedState,
  REPO_ROOT,
  SOURCE_PY_PATH,
  STATE_PATH,
  ValidationError,
  writeState,
} from "../lib/config.ts";
import { fsDeps } from "../lib/deps.ts";
import { computePlan } from "../lib/plan.ts";
import { renderPlan } from "../lib/render.ts";
import { runApply } from "../lib/apply.ts";
import {
  compareWithStore,
  DECMAN_STORE,
  gatherFacts,
  readDecmanStore,
  SystemQueryError,
} from "../lib/system.ts";
import { ImportError, runImport } from "../lib/import.ts";
import { confirm, die, dim, green, warn, yellow } from "../lib/output.ts";
import type { PlanDiff, State } from "../lib/types.ts";

async function cmdBuild(): Promise<void> {
  const { result } = await buildState();
  writeState(result.state, STATE_PATH);

  const s = result.state;
  console.log(`${green("✓")} ${STATE_PATH} を書き出しました。`);
  console.log(
    dim(
      `  pacman ${s.pacman.length} / aur ${s.aur.length} / ` +
        `units ${s.units.length} / userUnits ${Object.values(s.userUnits).flat().length} / ` +
        `files ${Object.keys(s.files).length} / dirs ${Object.keys(s.dirs).length} / ` +
        `symlinks ${Object.keys(s.symlinks).length}`,
    ),
  );
}

async function cmdCheck(): Promise<void> {
  linkSelf();
  // dot 本体と、設定側（config.ts / modules）の両方を見る。
  let tscOk = true;
  for (const project of [REPO_ROOT, CONFIG_DIR]) {
    const tsc = Bun.spawn(["bunx", "tsc", "--noEmit", "-p", project], {
      cwd: REPO_ROOT,
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await tsc.exited) !== 0) tscOk = false;
  }

  // tsc が落ちても検証は走らせる。両方の結果をまとめて見せたいので。
  const { result } = await buildState();

  if (!tscOk) {
    die("tsc で型エラーがあります。");
  }

  const s = result.state;
  const total = s.pacman.length + s.aur.length + s.units.length;
  console.log(`${green("✓")} 型チェックと検証が通りました。${dim(`(宣言 ${total} 件)`)}`);
}

/** plan を計算する。plan と apply の共通部分。 */
async function preparePlan(): Promise<{ state: State; applied: State | null; diff: PlanDiff }> {
  const { result } = await buildState();
  writeState(result.state, STATE_PATH);

  const applied = readAppliedState();
  const facts = await gatherFacts();
  const diff = computePlan(result.state, applied, facts, fsDeps);

  return { state: result.state, applied, diff };
}

/**
 * decman の store と state のずれを警告する（notes §7）。
 *
 * store は root しか読めないので、読めなければ突き合わせを諦める（plan は
 * 非 root で動くのが前提なので sudo を強制しない）。**ただし黙って諦めない。**
 * 利用者から見ると「警告が 1 件も出ない」は「ずれが無かった」と
 * 「確認できなかった」の両方でありえるので、後者であることを必ず伝える
 * （「データが無い」を「問題が無い」に変換しない）。
 *
 * @param next    これから適用する state。applied が無いときの突き合わせの基準になる
 * @param applied 前回 apply に成功した state。初回は null
 */
async function warnOnStoreDivergence(
  next: State,
  applied: State | null,
): Promise<void> {
  const store = await readDecmanStore();
  if (store === null) {
    console.error(
      dim(
        `decman の store (${DECMAN_STORE}) を確認できませんでした（読むには sudo が必要です）。` +
          "store と食い違っていないかは確認していません。",
      ),
    );
    return;
  }

  for (const w of compareWithStore(next, applied, store)) {
    warn(w);
  }
}

async function cmdPlan(): Promise<void> {
  const { state, applied, diff } = await preparePlan();
  await warnOnStoreDivergence(state, applied);
  console.log(renderPlan(diff, state));
}

/**
 * `--only a b` / `--skip a b` を decman へのパススルー引数として取り出す。
 *
 * 次のフラグ（`--` 始まり）か引数の終わりまでを値として集める。
 */
export function parsePassthrough(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== "--only" && a !== "--skip") continue;

    const steps: string[] = [];
    for (let j = i + 1; j < argv.length; j++) {
      const v = argv[j];
      if (v === undefined || v.startsWith("--")) break;
      steps.push(v);
    }
    if (steps.length === 0) {
      die(`${a} にはステップ名が必要です（files pacman aur systemd のいずれか）。`);
    }
    out.push(a, ...steps);
  }
  return out;
}

async function cmdApply(argv: string[]): Promise<void> {
  const skipSnapper = argv.includes("--no-snapshot");
  const extraArgs = parsePassthrough(argv);

  const { state, applied, diff } = await preparePlan();
  await warnOnStoreDivergence(state, applied);
  console.log(renderPlan(diff, state));
  console.log();

  // 削除を伴う apply は必ず確認を挟む（NF-1）。`--yes` は v1 では作らない。
  const removeCount = diff.pacman.remove.length + diff.aur.remove.length;
  const question =
    removeCount > 0
      ? `${yellow(`${removeCount} 件のパッケージが削除されます。`)} 適用しますか？`
      : "適用しますか？";

  if (!(await confirm(question))) {
    console.log("中止しました。システムは変更していません。");
    return;
  }
  console.log();

  const r = await runApply({
    sourcePy: SOURCE_PY_PATH,
    state,
    skipSnapper,
    extraArgs,
  });

  if (r.decmanCode !== 0) {
    process.exit(1);
  }
  console.log(dim(`  ${APPLIED_PATH} を更新しました。`));
}

async function cmdImport(): Promise<void> {
  const { path, summary } = await runImport(CONFIG_DIR);

  console.log(`${green("✓")} ${path} を生成しました。`);
  console.log(summary);
  console.log();
  console.log("次にやること:");
  console.log("  1. 中身を modules/ 配下の適切なモジュールへ振り分ける");
  console.log("  2. 振り分けたら modules/imported.ts を削除する");
  console.log(
    `  3. ${dim("コメントで出力された orphan を掃除するか ignore に入れる")}`,
  );
  console.log(`  4. ${dim("dot plan で削除候補が 0 件になってから dot apply")}`);
  console.log();
  console.log(
    dim("生成したモジュールは config.ts の modules に自動では入りません。"),
  );
}

const USAGE = `使い方: dot <コマンド>

  check    型チェック（tsc --noEmit）と build + validate。システムは変更しない
  build    state.json を生成する
  plan     build してから差分を表示する。システムは変更しない
  apply    plan を表示して確認を取り、decman でシステムに反映する
           --no-snapshot      snapper のスナップショットを取らない（検証用）
           --only <step>...   decman の指定ステップだけ実行する
           --skip <step>...   decman の指定ステップを飛ばす
                              step は files / pacman / aur / systemd
  import   現在のシステムから modules/imported.ts を生成する
`;

async function run(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  switch (cmd) {
    case "check":
      return cmdCheck();
    case "build":
      return cmdBuild();
    case "plan":
      return cmdPlan();
    case "apply":
      return cmdApply(argv);
    case "import":
      return cmdImport();
    case undefined:
    case "-h":
    case "--help":
      console.log(USAGE);
      return;
    default:
      console.error(`不明なコマンド '${cmd}'\n`);
      console.error(USAGE);
      process.exit(1);
  }
}

try {
  await run();
} catch (e) {
  if (e instanceof ValidationError) {
    console.error(formatViolations(e.violations));
    process.exit(1);
  }
  if (e instanceof ConfigError || e instanceof SystemQueryError || e instanceof ImportError) {
    die(e.message);
  }
  throw e;
}
