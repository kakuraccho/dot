/**
 * 検証（FR-4 V-1〜V-10）。
 *
 * merge の結果を受け取り、違反の一覧を返す。違反が無ければ空配列。
 *
 * 方針:
 * - **最初の違反で打ち切らない。** 一度の build で全部直せるように、見つかった
 *   違反を全部返す。
 * - **返り値は決定的な順序。** V-1 → V-10 の順、同じ ID の中では value → field →
 *   modules → message の昇順（いずれもコードユニット比較。localeCompare は
 *   ロケール依存なので使わない）。
 * - **純粋関数（NF-7）。** ファイルシステムも環境変数も読まない。src の存在確認は
 *   必ず `deps.srcExists` を通す。
 * - **V-3 は 2 種類ある。** 配置先の衝突（field は files / dirs / symlinks）と、
 *   `Module.name` の重複（field は "name"）。後者に専用の V-ID を作ると
 *   types.ts の `ViolationId` を変えることになるため、同じ「衝突」の枠で出す。
 */

import {
  DEFAULT_REQUIRED_AUR,
  DEFAULT_REQUIRED_PACMAN,
  PACKAGE_NAME_RE,
  UNIT_SUFFIXES,
} from "./types.ts";
import type {
  Host,
  MergeResult,
  Placement,
  ValidateDeps,
  ValidateFn,
  Violation,
  ViolationId,
} from "./types.ts";

// ---------------------------------------------------------------------------
// 小道具
// ---------------------------------------------------------------------------

/** V-1 → V-10 の並び順。Violation の第 1 キー。 */
const VIOLATION_ORDER: readonly ViolationId[] = [
  "V-1",
  "V-2",
  "V-3",
  "V-4",
  "V-5",
  "V-6",
  "V-7",
  "V-8",
  "V-9",
  "V-10",
];

/** 複合キーの区切り。パスには空白が入り得るので NUL を使う。 */
const KEY_SEP = String.fromCharCode(0);

/** コードユニット比較。ロケールに依存しない決定的な順序にするため。 */
function cmpStr(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 重複を除いて昇順に並べる。
 *
 * ジェネリックにしてあるのは、`Placement["kind"]` や `PlacementField` のような
 * 文字列リテラル型を**狭いまま**返すため。`string[]` に広げてしまうと、
 * 結果を `fieldOfKind()` に渡せなくなる（V-3 の kind 衝突メッセージで必要）。
 * `T extends string` に縛っているので `cmpStr` の比較もそのまま使える。
 */
function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort(cmpStr);
}

/** `origins` の引き方。手で組んだ state で欠けていても落ちないようにする。 */
function originsOf(
  map: Record<string, string[]> | undefined,
  key: string,
): string[] {
  return map?.[key] ?? [];
}

/** メッセージ中のモジュール名の並べ方。空なら「特定できない」と書く。 */
function joinModules(modules: readonly string[]): string {
  const quoted = modules.map((m) => `'${m}'`);
  if (quoted.length === 0) return "宣言元のモジュールは特定できません";
  if (quoted.length === 1) return `モジュール ${quoted[0]}`;
  if (quoted.length === 2) return `モジュール ${quoted[0]} と ${quoted[1]}`;
  return `モジュール ${quoted.join("、")}`;
}

type PlacementField = "files" | "dirs" | "symlinks";

function fieldOfKind(kind: Placement["kind"]): PlacementField {
  if (kind === "file") return "files";
  if (kind === "dir") return "dirs";
  return "symlinks";
}

/**
 * `dir` の **内側** に `p` があるか（V-4）。
 *
 * 同じパスは内側とみなさない（V-3 の担当）。パス区切りを足した接頭辞で比べるので、
 * `~/.config/hypr` と `~/.config/hyprland.conf` のような「接頭辞が共通なだけの
 * 別パス」を誤検出しない。
 */
function isInsideDir(dir: string, p: string): boolean {
  if (dir === p) return false;
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  return p.startsWith(prefix);
}

function isAbsolute(p: string): boolean {
  return p.startsWith("/");
}

/**
 * src が dotfiles ディレクトリ（既定 `files/`）の外へ出るか（V-5）。
 *
 * **判定はパスの正規化後に行う。** `".."` を含む文字列を弾くだけでは
 * `a/../../x`（正規化すると `../x`）のような形を取り逃がし、
 * `files: { "/etc/x": "../../etc/shadow" }` のように `/etc/shadow` を
 * 設定として配布できてしまう。
 *
 * `files/` を深さ 0 として区切りを 1 つずつたどり、深さが負になったら外。
 * これは merge の `path.join(repoRoot, "files", rawSrc)` と同じ解釈になる。
 * - 空の区切りと `.` は無視する（`a//b`、`a/./b`）。
 * - 先頭の `/` も無視する。`path.join` は後続の引数の先頭スラッシュを
 *   区切りとして潰すので、`"/etc/shadow"` は `files/etc/shadow` になる。
 *   一方 `"/../etc/shadow"` は `files/` の外（深さ -1）に出る。
 */
function escapesFilesDir(rawSrc: string): boolean {
  let depth = 0;
  for (const segment of rawSrc.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) return true;
    } else {
      depth += 1;
    }
  }
  return false;
}

/**
 * Arch のパッケージ命名規則（V-9）。
 * 文字種は PACKAGE_NAME_RE、加えて先頭のハイフンとドットを禁止する
 * （正規表現だけでは落ちないので別途チェックする）。
 */
function badPackageNameReason(name: string): string | undefined {
  if (name.length === 0) return "空文字列です";
  if (!PACKAGE_NAME_RE.test(name)) {
    return `使えない文字が含まれています（許されるのは ${PACKAGE_NAME_RE.source}）`;
  }
  if (name.startsWith("-")) return "ハイフンで始まっています";
  if (name.startsWith(".")) return "ドットで始まっています";
  return undefined;
}

/** ユニット名が許されたサフィックスで終わるか（V-8）。`foo@bar.service` も通る。 */
function hasUnitSuffix(unit: string): boolean {
  return UNIT_SUFFIXES.some((suffix) => unit.endsWith(suffix));
}

/** V-1 → V-10、同じ ID 内では value → field → modules → message の昇順。 */
function sortViolations(violations: readonly Violation[]): Violation[] {
  return [...violations].sort((a, b) => {
    const byId = VIOLATION_ORDER.indexOf(a.id) - VIOLATION_ORDER.indexOf(b.id);
    if (byId !== 0) return byId;
    const byValue = cmpStr(a.value ?? "", b.value ?? "");
    if (byValue !== 0) return byValue;
    const byField = cmpStr(a.field ?? "", b.field ?? "");
    if (byField !== 0) return byField;
    const byModules = cmpStr(a.modules.join(","), b.modules.join(","));
    if (byModules !== 0) return byModules;
    return cmpStr(a.message, b.message);
  });
}

// ---------------------------------------------------------------------------
// 本体
// ---------------------------------------------------------------------------

export function validate(
  result: MergeResult,
  host: Host,
  deps: ValidateDeps,
): Violation[] {
  const { state, placements } = result;
  const origins = state.origins;
  const found: Violation[] = [];
  const push = (v: Violation): void => {
    found.push(v);
  };

  // -- V-1: 同じパッケージが pacman と aur の両方にある ---------------------
  {
    const aur = new Set(state.aur);
    for (const pkg of sortedUnique(state.pacman)) {
      if (!aur.has(pkg)) continue;
      const modules = sortedUnique([
        ...originsOf(origins?.pacman, pkg),
        ...originsOf(origins?.aur, pkg),
      ]);
      push({
        id: "V-1",
        modules,
        field: "pacman",
        value: pkg,
        message:
          `V-1: パッケージ '${pkg}' が pacman と aur の両方で宣言されています（${joinModules(modules)}）。` +
          `decman は native と foreign を別に扱うので、どちらか一方だけに書いてください。`,
      });
    }
  }

  // -- V-2: 宣言したパッケージが ignore にも入っている -----------------------
  // pacman は ignore.pacman と、aur は ignore.aur とだけ突き合わせる。
  // decman が native / foreign を厳密に分けており ignore も別管理なので、
  // pacman × ignore.aur のような交差は見ない（docs/decman-notes.md §5）。
  {
    const cases = [
      {
        declared: state.pacman,
        ignored: state.ignore?.pacman ?? [],
        declaredField: "pacman",
        ignoreField: "ignore.pacman",
        declaredOrigins: origins?.pacman,
        ignoreOrigins: origins?.ignorePacman,
      },
      {
        declared: state.aur,
        ignored: state.ignore?.aur ?? [],
        declaredField: "aur",
        ignoreField: "ignore.aur",
        declaredOrigins: origins?.aur,
        ignoreOrigins: origins?.ignoreAur,
      },
    ] as const;

    for (const c of cases) {
      const ignored = new Set(c.ignored);
      for (const pkg of sortedUnique(c.declared)) {
        if (!ignored.has(pkg)) continue;
        const modules = sortedUnique([
          ...originsOf(c.declaredOrigins, pkg),
          ...originsOf(c.ignoreOrigins, pkg),
        ]);
        push({
          id: "V-2",
          modules,
          field: c.ignoreField,
          value: pkg,
          message:
            `V-2: パッケージ '${pkg}' は ${c.declaredField} で宣言されているのに ${c.ignoreField} にも入っています（${joinModules(modules)}）。` +
            `宣言と ignore のどちらかを外してください。`,
        });
      }
    }
  }

  // -- V-3: 同じ配置先への衝突 -----------------------------------------------
  // 配置先でグループ化して 2 段で見る。
  //
  // (1) **kind が 2 種類以上あれば fingerprint を見ずに違反。**
  //     `files` と `dirs` に同じ src を書くと、解決後のエントリがどちらも
  //     `{ src }` だけになるため fingerprint が一致してしまう。それでも
  //     state.files と state.dirs の両方にエントリができ、dot_loader.py が
  //     `decman.files[target]` と `decman.directories[target]` の両方に同じ
  //     配置先を登録して、apply 時に同一パスへ File と Directory を置こうと
  //     する。plan.md の V-3 は「files / dirs / symlinks をまたいだ衝突も
  //     含む。同じ配置先に file と symlink が来るのも違反」なので、kind が
  //     食い違う時点で違反にする（中身が同じでも許さない）。
  // (2) kind が 1 種類なら、fingerprint が 2 種類以上あるときだけ違反。
  //     中身が同じ重複宣言は今までどおり許す。
  const byTarget = new Map<string, Placement[]>();
  for (const p of placements) {
    const group = byTarget.get(p.target);
    if (group) group.push(p);
    else byTarget.set(p.target, [p]);
  }

  for (const [target, group] of byTarget) {
    const kinds = sortedUnique(group.map((p) => p.kind));
    const fingerprints = new Set(group.map((p) => p.fingerprint));
    const kindConflict = kinds.length > 1;
    if (!kindConflict && fingerprints.size < 2) continue;

    const modules = sortedUnique(group.map((p) => p.module));
    const fields = sortedUnique(group.map((p) => fieldOfKind(p.kind)));
    // 「files の file と dirs の dir」のようにフィールドと種別の両方を見せる（NF-6）。
    const kindNote = kinds.map((k) => `${fieldOfKind(k)} の ${k}`).join(" と ");
    const message = kindConflict
      ? `V-3: 配置先 '${target}' に対して、種別の異なる宣言が同時にあります（${kindNote}、${joinModules(modules)}）。` +
        `同じパスへ file / dir / symlink を同時に置くことはできません（decman が同じパスに File と Directory を作ろうとします）。どれか 1 つに寄せてください。`
      : `V-3: 配置先 '${target}' に対して、${joinModules(modules)} が異なる中身を宣言しています（${fields[0]}）。` +
        `どちらか一方に寄せてください。`;
    push({
      id: "V-3",
      modules,
      field: fields[0],
      value: target,
      message,
    });
  }

  // -- V-3: モジュール名の重複 -----------------------------------------------
  // types.ts の `Module.name` は「必須。一意。」。同じ name のモジュールが複数
  // あると origins が混ざり、plan の出自表示が誤る（「docker ← dev/docker」が
  // どちらのモジュール由来か分からなくなる）。
  //
  // 専用の V-ID を作ると types.ts の ViolationId を変えることになるため、
  // 既存の「衝突」である V-3 の枠内で出す（field は "name"）。merge 側で例外を
  // 投げる手もあるが、FR-4 の「build を失敗させ、該当モジュール名つきのエラーを
  // 出す」「最初の違反で打ち切らない」に揃えるため validate で扱う。
  {
    const counts = new Map<string, number>();
    for (const mod of host.modules ?? []) {
      counts.set(mod.name, (counts.get(mod.name) ?? 0) + 1);
    }
    for (const [name, count] of [...counts].sort((a, b) => cmpStr(a[0], b[0]))) {
      if (count < 2) continue;
      push({
        id: "V-3",
        modules: [name],
        field: "name",
        value: name,
        message:
          `V-3: モジュール名 '${name}' が ${count} 個のモジュールで重複しています（name は一意である必要があります）。` +
          `出自（origins）が混ざって plan の表示が誤るので、どちらかの name を変えてください。`,
      });
    }
  }

  // -- V-4: 管理対象ディレクトリの内側に別の配置先がある ---------------------
  // dir 自身（同じパス）は違反にしない。V-3 の担当。
  {
    const dirModules = new Map<string, string[]>();
    for (const p of placements) {
      if (p.kind !== "dir") continue;
      const acc = dirModules.get(p.target);
      if (acc) acc.push(p.module);
      else dirModules.set(p.target, [p.module]);
    }

    type Pair = {
      dir: string;
      inner: string;
      /** 同じ配置先に複数の kind が来ることがあるので、全部ためて後でソートする。 */
      fields: PlacementField[];
      kinds: string[];
      modules: string[];
    };
    // 同じ (dir, inner) の組み合わせは 1 件にまとめる。キーは dedup 専用で、
    // パスを取り出すときは Pair の値を使う（パスに空白が入り得るため）。
    const pairs = new Map<string, Pair>();
    for (const dir of dirModules.keys()) {
      for (const p of placements) {
        if (!isInsideDir(dir, p.target)) continue;
        const key = `${dir}${KEY_SEP}${p.target}`;
        const acc = pairs.get(key);
        if (acc) {
          acc.fields.push(fieldOfKind(p.kind));
          acc.kinds.push(p.kind);
          acc.modules.push(p.module);
        } else {
          pairs.set(key, {
            dir,
            inner: p.target,
            fields: [fieldOfKind(p.kind)],
            kinds: [p.kind],
            modules: [p.module],
          });
        }
      }
    }

    for (const pair of pairs.values()) {
      const outerModules = sortedUnique(dirModules.get(pair.dir) ?? []);
      const innerModules = sortedUnique(pair.modules);
      const kinds = sortedUnique(pair.kinds);
      const fields = sortedUnique(pair.fields);
      push({
        id: "V-4",
        modules: sortedUnique([...outerModules, ...innerModules]),
        field: fields[0],
        value: pair.inner,
        message:
          `V-4: ディレクトリ '${pair.dir}' を dir として管理しています（${joinModules(outerModules)}）が、` +
          `その内側の '${pair.inner}' を ${kinds.join(", ")} として宣言しています（${joinModules(innerModules)}）。` +
          `dir の中身は dotfiles 側のツリーで管理されるので、個別の宣言を外すか dir の管理をやめてください。`,
      });
    }
  }

  // -- V-5: src が dotfiles 配下に無い ---------------------------------------
  // 「存在するか」と「dotfiles の内側にあるか」の両方を見る。dotfiles の外に
  // 出る src は、実在していても違反（リポジトリ外のファイルを設定として
  // 配布できてしまう）。存在確認より先に包含を見るので、リポジトリ外のパスを
  // deps.srcExists に問い合わせることもない。
  // symlink は dotfiles を指すもの（repoFile()。merge が rawSrc を付ける）だけが対象。
  // 絶対パスで書いたリンク先は実行時にしか存在しないことがあるので見ない。
  {
    const seen = new Set<string>();
    for (const p of placements) {
      if (p.kind === "symlink" && p.rawSrc === undefined) continue;
      if (p.absSrc === undefined) continue;
      const key = `${p.absSrc}${KEY_SEP}${p.target}${KEY_SEP}${p.module}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const shown = p.rawSrc ?? p.absSrc;

      // rawSrc が無ければ（手で組んだ placements など）包含は判定できない。
      if (p.rawSrc !== undefined && escapesFilesDir(p.rawSrc)) {
        push({
          id: "V-5",
          modules: [p.module],
          field: fieldOfKind(p.kind),
          value: p.absSrc,
          message:
            `V-5: 配置先 '${p.target}' の src '${shown}' が dotfiles/ の外を指しています（${joinModules([p.module])}、正規化後 '${p.absSrc}'）。` +
            `src は dotfiles/ 配下の相対パスで書いてください（dotfiles 外のファイルは配布できません）。`,
        });
        continue;
      }

      if (deps.srcExists(p.absSrc)) continue;
      push({
        id: "V-5",
        modules: [p.module],
        field: fieldOfKind(p.kind),
        value: p.absSrc,
        message:
          `V-5: 配置先 '${p.target}' の src '${shown}' が dotfiles/ 配下に見つかりません（${joinModules([p.module])}、絶対パス '${p.absSrc}'）。` +
          `パスの綴りを直すか、ファイルを追加してください。`,
      });
    }
  }

  // -- V-6: 展開後の配置先が絶対パスでない -----------------------------------
  {
    type Bad = { field: PlacementField; target: string; modules: string[] };
    const bad = new Map<string, Bad>();
    const add = (
      field: PlacementField,
      target: string,
      modules: readonly string[],
    ): void => {
      if (isAbsolute(target)) return;
      const key = `${field}${KEY_SEP}${target}`;
      const acc = bad.get(key);
      if (acc) acc.modules.push(...modules);
      else bad.set(key, { field, target, modules: [...modules] });
    };

    for (const p of placements) {
      add(fieldOfKind(p.kind), p.target, [p.module]);
    }
    // placements に載っていない state のキーも拾う（どちらから見ても落ちるように）。
    for (const target of Object.keys(state.files ?? {})) {
      add("files", target, originsOf(origins?.files, target));
    }
    for (const target of Object.keys(state.dirs ?? {})) {
      add("dirs", target, originsOf(origins?.dirs, target));
    }
    for (const target of Object.keys(state.symlinks ?? {})) {
      add("symlinks", target, originsOf(origins?.symlinks, target));
    }

    for (const entry of bad.values()) {
      const modules = sortedUnique(entry.modules);
      push({
        id: "V-6",
        modules,
        field: entry.field,
        value: entry.target,
        message:
          `V-6: ${entry.field} の配置先 '${entry.target}' が絶対パスではありません（${joinModules(modules)}）。` +
          `'/' 始まり、または '~/' 始まり（合成時に展開されて絶対パスになる）で書いてください。`,
      });
    }
  }

  // -- V-7: 必須パッケージが欠けている ---------------------------------------
  // どのモジュールにも宣言されていないので modules は空配列にし、message で補う。
  // 欠けているパッケージ 1 つにつき 1 件。
  {
    const cases = [
      {
        required: host.requiredPacman ?? DEFAULT_REQUIRED_PACMAN,
        declared: state.pacman,
        field: "pacman",
        option: "requiredPacman",
      },
      {
        required: host.requiredAur ?? DEFAULT_REQUIRED_AUR,
        declared: state.aur,
        field: "aur",
        option: "requiredAur",
      },
    ] as const;

    for (const c of cases) {
      const declared = new Set(c.declared);
      for (const pkg of sortedUnique(c.required)) {
        if (declared.has(pkg)) continue;
        push({
          id: "V-7",
          modules: [],
          field: c.field,
          value: pkg,
          message:
            `V-7: 必須パッケージ '${pkg}' が ${c.field} に入っていません（どのモジュールでも宣言されていません）。` +
            `いずれかのモジュールの ${c.field} に追加するか、host の ${c.option} を見直してください。`,
        });
      }
    }
  }

  // -- V-8: ユニット名のサフィックス -----------------------------------------
  // `name@instance.service` と テンプレートの `foo@.service` はサフィックスで
  // 判定するので自然に通る。
  {
    for (const unit of sortedUnique(state.units ?? [])) {
      if (hasUnitSuffix(unit)) continue;
      const modules = sortedUnique(originsOf(origins?.units, unit));
      push({
        id: "V-8",
        modules,
        field: "units",
        value: unit,
        message:
          `V-8: units のユニット名 '${unit}' が、許されたサフィックス（${UNIT_SUFFIXES.join(" ")}）のどれでも終わっていません（${joinModules(modules)}）。` +
          `'${unit}.service' のように拡張子まで書いてください。`,
      });
    }

    const userUnits = state.userUnits ?? {};
    for (const user of Object.keys(userUnits).sort(cmpStr)) {
      for (const unit of sortedUnique(userUnits[user] ?? [])) {
        if (hasUnitSuffix(unit)) continue;
        const modules = sortedUnique(originsOf(origins?.userUnits, unit));
        push({
          id: "V-8",
          modules,
          field: "userUnits",
          value: unit,
          message:
            `V-8: ユーザー '${user}' の userUnits のユニット名 '${unit}' が、許されたサフィックス（${UNIT_SUFFIXES.join(" ")}）のどれでも終わっていません（${joinModules(modules)}）。` +
            `'${unit}.service' のように拡張子まで書いてください。`,
        });
      }
    }
  }

  // -- V-9: パッケージ名の命名規則 -------------------------------------------
  {
    const cases = [
      { names: state.pacman, field: "pacman", src: origins?.pacman },
      { names: state.aur, field: "aur", src: origins?.aur },
      {
        names: state.ignore?.pacman ?? [],
        field: "ignore.pacman",
        src: origins?.ignorePacman,
      },
      {
        names: state.ignore?.aur ?? [],
        field: "ignore.aur",
        src: origins?.ignoreAur,
      },
    ] as const;

    for (const c of cases) {
      for (const name of sortedUnique(c.names)) {
        const reason = badPackageNameReason(name);
        if (reason === undefined) continue;
        const modules = sortedUnique(originsOf(c.src, name));
        push({
          id: "V-9",
          modules,
          field: c.field,
          value: name,
          message:
            `V-9: ${c.field} のパッケージ名 '${name}' が Arch の命名規則に合いません: ${reason}（${joinModules(modules)}）。` +
            `小文字英数と @ . _ + - だけを使い、ハイフンやドットで始めないでください。`,
        });
      }
    }
  }

  // -- V-10: symlink のリンク先が絶対パスでない ------------------------------
  // 存在チェックはしない（/run/... を指すのが正当な用途）。
  {
    const symlinks = state.symlinks ?? {};
    for (const link of Object.keys(symlinks).sort(cmpStr)) {
      const entry = symlinks[link];
      if (entry === undefined) continue;
      if (isAbsolute(entry.target)) continue;
      const modules = sortedUnique(originsOf(origins?.symlinks, link));
      push({
        id: "V-10",
        modules,
        field: "symlinks",
        value: entry.target,
        message:
          `V-10: symlinks の '${link}' のリンク先 '${entry.target}' が絶対パスではありません（${joinModules(modules)}）。` +
          `リンク先はシステム上の絶対パスで書いてください（dotfiles 内を指すなら repoFile() を使ってください）。`,
      });
    }
  }

  return sortViolations(found);
}

/** 署名が ValidateFn と一致していることをコンパイル時に確かめる。 */
const _validateFn: ValidateFn = validate;
void _validateFn;
