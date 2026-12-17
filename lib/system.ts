/**
 * システムの現状を読み取る層。副作用はここに閉じる（NF-7）。
 *
 * **外部コマンドは必ず `LC_ALL=C` で呼ぶ**（lib/exec.ts の `run` がそうしている）。
 * `pacman -Qi` のフィールド名はロケールで翻訳されるため、日本語環境では
 * パースが壊れる。パースする関数は純粋関数として export し、
 * 実測した出力を fixture にしてテストする。
 */
import type { State, SystemFacts } from "./types.ts";
import { run } from "./exec.ts";

// ---------------------------------------------------------------------------
// pacman -Qi のパース（純粋関数。fixture でテストする）
// ---------------------------------------------------------------------------

/** 値が無いことを表す pacman の表記。`LC_ALL=C` 前提。 */
const NONE = "None";

export class SystemQueryError extends Error {}

export type QiRecord = Record<string, string>;

/**
 * `pacman -Qi` の出力をレコードの配列にする。
 *
 * 書式の前提:
 * - レコードは空行で区切られる
 * - フィールドは `Key            : Value`
 * - 値が長いと**次行以降に折り返される**ことがある。折り返し行は行頭が空白で、
 *   `:` を含まない（含んでいてもキーの位置に来ない）
 *
 * 折り返しに耐えるため、「キー行」と判定できない行は直前のフィールドへ連結する。
 */
export function parseQi(output: string): QiRecord[] {
  const records: QiRecord[] = [];
  let current: QiRecord = {};
  let lastKey: string | null = null;

  for (const rawLine of output.split("\n")) {
    if (rawLine.trim() === "") {
      if (Object.keys(current).length > 0) {
        records.push(current);
        current = {};
        lastKey = null;
      }
      continue;
    }

    // キー行は行頭が非空白で、`:` の前にキーが来る。
    const m = /^(\S[^:]*?)\s*:\s?(.*)$/.exec(rawLine);
    if (m && !/^\s/.test(rawLine)) {
      const key = m[1]!.trim();
      current[key] = m[2]!.trim();
      lastKey = key;
    } else if (lastKey !== null) {
      // 折り返し行。空白 1 つで繋ぐ。
      current[lastKey] = `${current[lastKey] ?? ""} ${rawLine.trim()}`.trim();
    }
  }

  if (Object.keys(current).length > 0) {
    records.push(current);
  }
  return records;
}

/** `Required By` のような空白区切りの複数値を配列にする。`None` は空配列。 */
export function parseList(value: string | undefined): string[] {
  if (value === undefined) return [];
  const v = value.trim();
  if (v === "" || v === NONE) return [];
  return v.split(/\s+/).filter((s) => s !== "");
}

/**
 * `Install Reason` の既知の値（`LC_ALL=C`、pacman 7.1.0 で実測。この 2 つで全件）。
 *
 * **未知の値はフォールバックせず例外にする。** dep 扱いにフォールバックすると
 * 削除候補が全パッケージに爆発し、explicit 扱いにフォールバックすると
 * orphan が消えて plan が「削除するものは無い」と嘘をつく
 * （docs/system-queries.md §1.3）。
 */
export const REASON_EXPLICIT = "Explicitly installed";
export const REASON_DEPENDENCY = "Installed as a dependency for another package";

/**
 * `pacman -Qi` のレコードから `requiredBy` と「依存としてインストールされた
 * パッケージ」を取り出す。
 *
 * `Required By` は **hard dependency だけ**で、optdepends は `Optional For` に
 * 分かれている。decman の `compute_requiredby()` も optdepends を含まないので、
 * `Optional For` は**意図的に無視する**（docs/decman-notes.md §5）。
 * 188 パッケージ全件で pyalpm の値と一致することを実測済み（system-queries.md §3.5）。
 */
export function factsFromQi(records: QiRecord[]): {
  depPackages: string[];
  requiredBy: Record<string, string[]>;
} {
  // **空を「問題なし」に変換しない。** pacman が入っているシステムに
  // パッケージが 0 件という状態はありえないので、0 レコードは
  // 「問い合わせが失敗した」「出力が切り詰められた」のどちらかしかない。
  // ここで通すと depPackages / requiredBy が空になり、computeOrphans が
  // native / foreign の両方で [] を返して **plan が削除候補を 1 件も
  // 報告しなくなる**（docs/system-queries.md §1.6-5 のガードは
  // 「レコードが 1 件以上ある」ことを前提にしており、空集合には効かない）。
  if (records.length === 0) {
    throw new SystemQueryError(
      "pacman -Qi の出力から 1 件もレコードを取れませんでした。" +
        "パッケージが 0 件のシステムはありえないため、問い合わせの失敗か出力の" +
        "切り詰めと判断します（空を orphan 0 件と解釈すると、plan が削除候補を" +
        "1 件も報告しないまま apply に進んでしまいます）。",
    );
  }

  const depPackages: string[] = [];
  const requiredBy: Record<string, string[]> = {};

  for (const [i, r] of records.entries()) {
    const name = r["Name"];
    if (name === undefined) {
      // ロケール事故（`Name` が `名前` に翻訳される）を「orphan 0 件」という
      // 嘘に変えないため、黙って飛ばさず落とす。system-queries.md §1.6。
      const keys = Object.keys(r).slice(0, 5).join(", ");
      throw new SystemQueryError(
        `pacman -Qi の ${i + 1} 番目のレコードに 'Name' がありません（キー: ${keys}）。` +
          `出力が翻訳されている可能性があります。LC_ALL=C で実行されているか確認してください。`,
      );
    }

    requiredBy[name] = parseList(r["Required By"]).sort();

    const reason = r["Install Reason"];
    if (reason === REASON_DEPENDENCY) {
      depPackages.push(name);
    } else if (reason !== REASON_EXPLICIT) {
      throw new SystemQueryError(
        `パッケージ '${name}' の 'Install Reason' が未知の値です: ${JSON.stringify(reason)}。` +
          `既知の値は '${REASON_EXPLICIT}' と '${REASON_DEPENDENCY}' の 2 つだけです。` +
          `pacman のバージョン差かロケールの影響が疑われます。`,
      );
    }
  }

  depPackages.sort();
  return { depPackages, requiredBy };
}

// ---------------------------------------------------------------------------
// システムからの収集
// ---------------------------------------------------------------------------

function lines(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .sort();
}

/** `run()` の結果のうち、問い合わせの健全性判定に使う部分だけ（純粋に判定するため）。 */
export type QueryResult = { code: number; stdout: string; stderr: string };

/** エラーメッセージに載せる件数の上限。全件並べても読めないので頭だけ出す。 */
const SAMPLE_LIMIT = 5;

function sample(xs: readonly string[]): string {
  const head = xs.slice(0, SAMPLE_LIMIT).join(", ");
  return xs.length > SAMPLE_LIMIT ? `${head}, ...` : head;
}

/**
 * pacman の問い合わせが本当に失敗していないかを判定する（純粋関数）。
 *
 * **「該当 0 件で exit 1」は正常系**。`pacman -Qqem` / `-Qqm` は foreign
 * パッケージが 1 つも無ければ 0 件 + exit 1 になる（docs/system-queries.md §2.1）。
 * 一方で**本当の失敗も exit 1 + 空の stdout** になるので、終了コードと stdout
 * だけでは区別できない。区別できる材料は stderr しかないため、
 * 「0 以外で終了」かつ「stderr に何か出ている」を失敗とみなす。
 *
 * **0 件そのものを異常にしてはいけない。** 0 件が異常なコマンド（`-Qqn` と
 * `-Qi`）には `gatherFacts` 側に専用のガードがある。
 */
export function assertQueryOk(label: string, r: QueryResult): void {
  if (r.code === 0) return;

  const stderr = r.stderr.trim();
  if (stderr === "") return;

  throw new SystemQueryError(
    `${label} が失敗しました (exit ${r.code}): ${stderr}`,
  );
}

/**
 * `pacman -Qi` と `pacman -Qq{n,m}` が**同じ母集団**を見ているかを検証する（純粋関数）。
 *
 * `-Qqn`（全 native）と `-Qqm`（全 foreign）の和集合はインストール済みパッケージの
 * 全体であり、`-Qi` もインストール済みの全パッケージを出す。したがって両者は
 * 一致しなければならない。食い違う方向によって壊れ方が違う:
 *
 * - **`-Qi` 側に足りない** → `-Qi` が失敗したかレコード境界（空行）で切り詰められた。
 *   `requiredBy` と `depPackages` が欠けるので orphan が実際より少なく出る
 *   = plan が削除候補を見落とす。
 * - **`-Qq{n,m}` 側に足りない** → `-Qqn` / `-Qqm` が失敗したか切り詰められた。
 *   native / foreign の判定が壊れる。とくに `-Qqm` が空になると
 *   **foreign の orphan が必ず ∅ になる**（docs/system-queries.md §2.1 / §3.2）。
 *
 * どちらも「データが無い」を「問題が無い」に変換する事故なので、例外にする。
 *
 * 切り詰め以外の原因として、**問い合わせの合間に別の pacman 操作が走った**場合も
 * ここに来る（`gatherFacts` は 5 つの問い合わせを並列に投げるので、一貫しない
 * スナップショットを読みうる）。どちらなのかはここでは区別できないので、
 * メッセージで両方を案内する（まず再実行、繰り返すなら切り詰め）。
 * `assertExplicitCoversNonDeps` と同じクラスの症状なので文面も揃えてある。
 */
export function assertQiCoversAllPackages(
  qiNames: readonly string[],
  nativeAll: readonly string[],
  foreignAll: readonly string[],
): void {
  const qi = new Set(qiNames);
  const installed = new Set([...nativeAll, ...foreignAll]);

  const missingFromQi = [...installed].filter((p) => !qi.has(p)).sort();
  if (missingFromQi.length > 0) {
    throw new SystemQueryError(
      `pacman -Qqn / -Qqm に出ているのに pacman -Qi に出ていないパッケージが ` +
        `${missingFromQi.length} 件あります（${sample(missingFromQi)}）。` +
        "つまり pacman の問い合わせ結果が互いに矛盾しています。" +
        "dot plan の実行中に別の pacman 操作（`pacman -S` など）が走ると起きることがあるので、" +
        "その場合はもう一度実行してください。" +
        "繰り返す場合は -Qi の出力が切り詰められたか失敗した可能性があります" +
        "（このまま進むと orphan が実際より少なく計算され、plan が削除候補を見落とします）。",
    );
  }

  const missingFromQq = [...qi].filter((p) => !installed.has(p)).sort();
  if (missingFromQq.length > 0) {
    throw new SystemQueryError(
      `pacman -Qi に出ているのに pacman -Qqn / -Qqm のどちらにも出ていない` +
        `パッケージが ${missingFromQq.length} 件あります（${sample(missingFromQq)}）。` +
        "つまり pacman の問い合わせ結果が互いに矛盾しています。" +
        "dot plan の実行中に別の pacman 操作（`pacman -S` など）が走ると起きることがあるので、" +
        "その場合はもう一度実行してください。" +
        "繰り返す場合は -Qqn または -Qqm の出力が切り詰められたか失敗した可能性があります" +
        "（native / foreign の判定が壊れ、とくに -Qqm が欠けると foreign の削除候補が" +
        "必ず 0 件になります）。",
    );
  }
}

/** `assertExplicitCoversNonDeps` のメッセージに出すコマンド名。 */
const QUERY_LABELS = {
  native: { all: "pacman -Qqn", explicit: "pacman -Qqen" },
  foreign: { all: "pacman -Qqm", explicit: "pacman -Qqem" },
} as const;

/**
 * `pacman -Qqen` / `-Qqem` が切り詰められていないかを検証する（純粋関数）。
 *
 * 使う不変条件は **`all − dep ⊆ explicit`**:
 * pacman のインストール理由は explicit と dep の 2 値しかないので（§1.3）、
 * native（または foreign）の全体から「理由が dep」のものを除いた残りは、
 * 必ず explicit の一覧に含まれていなければならない。
 *
 * **なぜ必要か**: 削除候補は `(explicit ∪ orphan) − 宣言` なので（plan.md FR-7）、
 * explicit 側が短くなると**削除候補が実際より少なく出る = plan が削除を過少報告する**。
 * `assertQiCoversAllPackages` は `-Qi` と `-Qq{n,m}` の母集団しか見ないため、
 * `-Qqen` / `-Qqem` だけが切り詰められたケースはそこを素通りする。
 *
 * **0 件そのものは異常にしない。** AUR を使っていないシステムでは
 * `-Qqm` / `-Qqem` が両方 0 件になり、`∅ − dep = ∅ ⊆ ∅` で素通りする（§2.1）。
 *
 * @param kind        native / foreign のどちら側か（メッセージのコマンド名に使う）
 * @param all         `-Qqn`（native）または `-Qqm`（foreign）の全体
 * @param depPackages `-Qi` の `Install Reason` が依存だったパッケージ（native / foreign 混在）
 * @param explicit    `-Qqen`（native）または `-Qqem`（foreign）
 */
export function assertExplicitCoversNonDeps(
  kind: "native" | "foreign",
  all: readonly string[],
  depPackages: readonly string[],
  explicit: readonly string[],
): void {
  const dep = new Set(depPackages);
  const ex = new Set(explicit);

  const missing = all.filter((p) => !dep.has(p) && !ex.has(p)).sort();
  if (missing.length === 0) return;

  const label = QUERY_LABELS[kind];
  throw new SystemQueryError(
    `${label.all} に出ていて pacman -Qi でも依存扱いになっていないのに ` +
      `${label.explicit} に出ていないパッケージが ${missing.length} 件あります` +
      `（${sample(missing)}）。` +
      "インストール理由は explicit と dep の 2 値しかないため、これは起こりえません。" +
      `つまり pacman の問い合わせ結果が互いに矛盾しています。` +
      "dot plan の実行中に別の pacman 操作（`pacman -S` など）が走ると起きることがあるので、" +
      "その場合はもう一度実行してください。" +
      `繰り返す場合は ${label.explicit} の出力が切り詰められている可能性があります` +
      "（このまま進むと削除候補が実際より少なく計算され、plan が削除を過少報告します）。",
  );
}

/**
 * パッケージの現状を集める。
 *
 * `pacman -Qq*` は軽いので個別に呼び、重い `pacman -Qi` は 1 回だけ呼ぶ。
 * NF-5 の「`pacman -Qi` 1 回」は、実測の結果
 * **「`-Qi` 1 回 + `-Qq*` 数回」**に読み替えている（system-queries.md §3.2）。
 * `-Qi` だけでは native / foreign を判定できない（`-Qi` に `Repository` が無い）。
 */
export async function gatherFacts(): Promise<SystemFacts> {
  if (Bun.which("pacman") === null) {
    throw new SystemQueryError(
      "pacman が見つかりません。dot は Arch Linux 上で動かす前提です。",
    );
  }

  const [qen, qem, qm, qn, qi] = await Promise.all([
    run(["pacman", "-Qqen"]),
    run(["pacman", "-Qqem"]),
    run(["pacman", "-Qqm"]),
    run(["pacman", "-Qqn"]),
    run(["pacman", "-Qi"]),
  ]);

  for (const [label, r] of [
    ["pacman -Qqen", qen],
    ["pacman -Qqem", qem],
    ["pacman -Qqm", qm],
    ["pacman -Qqn", qn],
    ["pacman -Qi", qi],
  ] as const) {
    assertQueryOk(label, r);
  }

  // 同期 DB が無い（`pacman -Sy` を一度もしていない）と全パッケージが foreign に
  // 分類され、native の削除候補が消えて foreign の削除候補が爆発する。
  // plan が静かに嘘をつくので、ここで落とす（system-queries.md §2.1）。
  const nativeAll = lines(qn.stdout);
  if (nativeAll.length === 0) {
    throw new SystemQueryError(
      "pacman -Qqn が 0 件を返しました。同期データベースが無い可能性があります" +
        "（全パッケージが foreign と判定され、削除候補の計算が壊れます）。" +
        "`sudo pacman -Sy` を実行してから再試行してください。",
    );
  }

  const foreignAll = lines(qm.stdout);
  const { depPackages, requiredBy } = factsFromQi(parseQi(qi.stdout));

  // `-Qqn` の 0 件ガードは `-Qqn` にしか効かない。`-Qi` / `-Qqm` が落ちて空でも、
  // あるいはレコード境界で切り詰められても、そのままでは静かに短い一覧になる。
  // `requiredBy` のキーは `-Qi` の全レコードの `Name`（factsFromQi が欠けを許さない）。
  assertQiCoversAllPackages(Object.keys(requiredBy), nativeAll, foreignAll);

  // 上のガードは `-Qi` と `-Qq{n,m}` の母集団しか見ないので、`-Qqen` / `-Qqem`
  // だけが切り詰められたケースは素通りする。explicit が短くなると削除候補
  // （= `(explicit ∪ orphan) − 宣言`）も短くなり、plan が削除を過少報告する。
  const explicitNative = lines(qen.stdout);
  const explicitForeign = lines(qem.stdout);
  assertExplicitCoversNonDeps("native", nativeAll, depPackages, explicitNative);
  assertExplicitCoversNonDeps("foreign", foreignAll, depPackages, explicitForeign);

  return {
    explicitNative,
    explicitForeign,
    foreignPackages: foreignAll,
    depPackages,
    requiredBy,
  };
}

// ---------------------------------------------------------------------------
// decman の store との突き合わせ（notes §7）
// ---------------------------------------------------------------------------

/** decman が状態を持つ場所。app.py にハードコードされており変更できない。 */
export const DECMAN_STORE = "/var/lib/decman/store.json";

/** decman の store のうち、突き合わせに使う部分。 */
export type DecmanStore = {
  allFiles: string[];
  units: string[];
  sourceFile: string | null;
};

/** decman が `set` をどう JSON に書くか（store.py の `_SetJSONEncoder`）。 */
function decodeSet(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).sort();
  if (value && typeof value === "object") {
    const o = value as { __type__?: string; items?: unknown };
    if (o.__type__ === "set" && Array.isArray(o.items)) {
      return o.items.map(String).sort();
    }
  }
  return [];
}

/**
 * decman の store を読む。**root しか読めない（0600。実機で確認済み）**ので
 * sudo が必要。読めなければ null を返す（plan を失敗させない）。
 */
export async function readDecmanStore(): Promise<DecmanStore | null> {
  // sudo が無い環境では Bun.spawn が ENOENT を投げる。plan は読み取りだけの
  // コマンドなので、突き合わせを諦めて null を返す（落とさない）。
  if (Bun.which("sudo") === null) return null;

  const r = await run(["sudo", "-n", "cat", DECMAN_STORE]);
  if (r.code !== 0) return null;

  try {
    const raw = JSON.parse(r.stdout) as Record<string, unknown>;
    return {
      allFiles: decodeSet(raw["all_files"]),
      units: decodeSet(raw["systemd_units"]),
      sourceFile: typeof raw["source_file"] === "string" ? raw["source_file"] : null,
    };
  } catch {
    return null;
  }
}

/**
 * 宣言（state）から辿れる配置先か（純粋関数）。
 *
 * `dirs` 配下のファイルは state に個別のキーとして出てこないので、
 * **管理対象 dir の接頭辞**でも判定する。decman の store の `all_files` は
 * dir を展開したファイル 1 つ 1 つを持っている（notes §3）。
 */
function isDeclaredTarget(state: State, path: string): boolean {
  if (Object.hasOwn(state.files, path)) return true;
  if (Object.hasOwn(state.symlinks, path)) return true;
  return Object.keys(state.dirs).some(
    (d) => path === d || path.startsWith(`${d}/`),
  );
}

/** store が管理しているのに、その state の宣言から辿れないファイル（ソート済み）。 */
function filesNotDeclaredIn(state: State, store: DecmanStore): string[] {
  return store.allFiles.filter((f) => !isDeclaredTarget(state, f));
}

/**
 * `.state/applied.json` と decman の store のずれを見つける（純粋関数）。
 *
 * apply が途中で失敗すると decman 側の store だけが更新されるため、
 * applied state を信じた plan が嘘をつきうる。ずれていたら警告を出す。
 *
 * ファイル側の突き合わせの基準を applied / next で切り替えている理由:
 *
 * - `applied !== null` のとき、「applied にあって next に無いファイル」は
 *   `computePlan` の paths が削除として出せる。store との突き合わせが拾うべきなのは
 *   その逆、**store だけが知っているファイル**（apply の途中失敗の兆候）。
 * - `applied === null` のとき（初回・`.state/` を消した・NF-8 の移行直後）、
 *   paths は全部「追加」になり **削除を 1 件も出せない**。ここで突き合わせを
 *   飛ばすと、decman が次の apply で消すファイルが plan に 1 件も出ないまま
 *   「警告ゼロ」になる。基準が無いので**今回の宣言（next）**と突き合わせる。
 *   decman の削除判定は `store.all_files - 今回の宣言` なので（notes §3）、
 *   これは削除の見込みそのものになる。
 *
 * @param next    これから適用する state
 * @param applied 前回 apply に成功した state。初回は null
 * @param store   decman の store（読めなかった場合は呼び出し側が別に報告する）
 */
export function compareWithStore(
  next: State,
  applied: State | null,
  store: DecmanStore,
): string[] {
  const warnings: string[] = [];

  const appliedUnits = new Set(applied?.units ?? []);
  const storeUnits = new Set(store.units);

  const onlyStore = [...storeUnits].filter((u) => !appliedUnits.has(u)).sort();
  const onlyApplied = [...appliedUnits].filter((u) => !storeUnits.has(u)).sort();

  if (onlyStore.length > 0) {
    warnings.push(
      `decman は有効化済みとして記録しているが .state/applied.json に無いユニット: ` +
        `${onlyStore.join(", ")}（前回の apply が途中で失敗した可能性があります）`,
    );
  }
  if (onlyApplied.length > 0) {
    warnings.push(
      `.state/applied.json にあるが decman が記録していないユニット: ` +
        `${onlyApplied.join(", ")}（decman の store が作り直された可能性があります）`,
    );
  }

  if (applied !== null) {
    const storeOnly = filesNotDeclaredIn(applied, store);
    if (storeOnly.length > 0) {
      warnings.push(
        `decman が管理しているが宣言から辿れないファイルが ${storeOnly.length} 件あります` +
          `（次の apply で削除される見込みです。例: ${sample(storeOnly)}）`,
      );
    }
  } else {
    // `applied === null` でも**黙って飛ばさない**。ここが「plan が削除を
    // ゼロ件と報告する」最後の抜け道だった。
    const stale = filesNotDeclaredIn(next, store);
    if (stale.length > 0) {
      warnings.push(
        `.state/applied.json が無いため plan のパス差分は全部「追加」として出ますが、` +
          `decman が管理しているファイルのうち ${stale.length} 件は今回の宣言から辿れません` +
          `（次の apply で削除される見込みです。例: ${sample(stale)}）`,
      );
    }
  }

  return warnings;
}
