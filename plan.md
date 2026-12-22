# dotfiles: TypeScript で宣言する decman 構成 — 要件定義 & 実装計画

> この文書は実装担当 AI 向けの指示書。上から順に読み、Phase 0 から順番に進めること。
> 「仮決め」と書かれた項目はオーナー（kakuraccho）の確認で変わる可能性がある。

---

## 1. 背景と目的

### 背景
- NixOS から Arch Linux へ戻る。理由は「FHS 非準拠による開発上の支障（特にチーム開発）」。
- NixOS の良かった点のうち、次の 2 つは残したい。
  1. **ファイルベースの宣言的パッケージ管理**（何が入っているか一覧で分かる）
  2. **システム全体のロールバック**
- 宣言的管理には [decman](https://github.com/kiviktnm/decman) を使う。ただし decman の設定は Python で書く必要があり、オーナーは Python で書きたくない。

### 目的
**TypeScript で設定を書き、それを decman に渡す薄いレイヤーを作る。**
NixOS のモジュールのように、dotfiles ディレクトリ配下でファイルやディレクトリを分けて機能単位で管理できるようにする。

### 方式（決定事項）
```
config.ts + modules/**/*.ts
        │  bun（ユーザー権限で実行）
        ▼
   state.json        ← 生成物。データのみ
        │
        ▼
   source.py         ← decman が exec する 4 行のシム
   dot_loader.py     ← 固定のローダー本体（stdlib のみ。一度書いたらほぼ触らない）
        │  sudo decman（root）
        ▼
   システムに反映
```

- **Python のコード生成（トランスパイル）はしない。** TS → JSON（データ）→ Python が読み込むだけ。
- TS のコードは**絶対に root で実行しない。** root で動くのは decman と source.py / dot_loader.py だけ。
- 対象は **decman 1.2.2**（AUR `decman` 1.2.2-2）。1.x は pacman / aur / systemd / flatpak が**プラグイン**に分離されている。API は `decman.pacman.packages` のようにプラグイン経由。詳細と根拠は `docs/decman-notes.md`。
- ローダーを `source.py` と `dot_loader.py` の 2 つに分ける理由: decman は source を `exec()` で読むため、source.py のトップレベルで定義した名前が同じファイル内の関数・クラスから見えず、`__file__` も decman 自身を指す。普通の `import` にすれば全部回避できる（notes §B）。

---

## 2. スコープ

### 対象
- 単一マシン（ノート PC、Arch Linux + Hyprland、Win11 とデュアルブート）、単一ユーザー
- 管理対象: pacman パッケージ、AUR パッケージ、system / user の systemd ユニットの有効化、ファイル・ディレクトリの配置（dotfiles と `/etc`）
- 適用前の差分表示（plan）と、適用（apply）の CLI
- 既存環境から初期モジュールを生成する import 機能

### 対象外（やらないこと）
- OS のインストール、パーティション、Btrfs サブボリューム、snapper・limine の初期設定（別の手順書で扱う）
- 設定項目からファイルの中身を生成すること（home-manager の `programs.git.userName = ...` のような機能）。v1 では実ファイルを `files/` に置いて配置するだけ。
- 複数ホスト対応（ただし後で足せる構造にしておく。§9 を参照）
- flatpak（v2 で検討）
- シークレットの管理。`files/` にパスワードやトークンを置くことは禁止する（README にも明記すること）

---

## 3. 用語

| 用語 | 意味 |
|---|---|
| モジュール | `modules/` 配下の 1 ファイル。機能単位（例: hyprland、docker）で、パッケージ・ユニット・ファイルをまとめて宣言する |
| state | 全モジュールを合成・検証した結果。`state.json` に出力する |
| applied state | 前回 apply に成功したときの state。`.state/applied.json` に保存する |
| plan | 新しい state と「現在のシステム」「applied state」との差分 |

---

## 4. 機能要件

### FR-1 モジュール定義
- `defineModule({...})` で、型付きのモジュールを定義できる。
- フィールドはすべて任意。

```ts
type Module = {
  name: string;                 // 必須。plan の表示や衝突エラーで使う
  description?: string;
  pacman?: string[];
  aur?: string[];
  ignore?: { pacman?: string[]; aur?: string[] };
  units?: string[];             // system ユニット
  userUnits?: string[];         // メインユーザーのユーザーユニット
  files?: Record<string, FileSpec>;  // 配置先 → 中身
  dirs?: Record<string, DirSpec>;    // 配置先 → files/ 配下のディレクトリ
  symlinks?: Record<string, SymlinkSpec>; // リンクを置く場所 → リンク先
};

type FileOpts = { mode?: string; owner?: string; group?: string; bin?: boolean };
type FileSpec =
  | string                                  // files/ からの相対パス
  | ({ src: string } & FileOpts)
  | ({ content: string } & FileOpts);
type DirSpec =
  | string                                  // files/ からの相対パス
  | ({ src: string } & FileOpts);           // bin はツリー内の全ファイルに適用（decman の bin_files）
type SymlinkSpec =
  | string                                  // リンク先。システム上の絶対パス
  | { target: string; owner?: string; group?: string };
```

- 配置先のパスでは `~` を使える。合成時にホームディレクトリへ展開する（decman は `~` を展開しない）。
- `mode` は decman 対応済み。`File(permissions=0o644)` / `Directory(permissions=0o644)` に渡す。**state.json 上は `"0644"` のような 8 進文字列で持ち、`dot_loader.py` が `int(mode, 8)` に変換する**（JSON に 8 進リテラルが無いため）。
- `owner` / `group` も decman 対応済み（ユーザー名・グループ名の文字列）。既定は未指定 = `root:root`。`~` 配下は FR-3 のとおり自動で `host.user` を入れる。
- **`dirs` の `mode` はツリー内の全ファイルに一律で適用される。** ファイルごとに mode を変えたいときは `files` で個別に宣言する。
- **ディレクトリ自体の mode は decman では設定できない**（作成時の umask 依存で通常 0755）。`~/.ssh` のような 0700 必須のディレクトリは管理対象外とする。
- `bin` はバイナリファイル用（変数置換を無効化）。v1 では変数置換を使わないので `src` 指定のバイナリは `bin` 無しでもバイト列コピーされるが、型には用意しておく。
- **`symlinks` は `files` / `dirs` と値の意味が違う。** `files` / `dirs` の値は **`files/` 配下の相対パス**だが、`symlinks` の値は**システム上の絶対パス（リンク先）**。混同しやすいので型と README で明示する。
  - キー（リンクを置く場所）では `~` を使える。リンク先でも使える（展開する）。
  - **リンク先の存在チェックはしない。** `/run/systemd/resolve/resolv.conf` のように実行時にしか存在しないものを指すのが正当な用途なので（V-10 参照）。
  - `owner` / `group` は decman では**親ディレクトリ用**。シンボリックリンク自体に mode は無いので `mode` は取らない。

### FR-2 ホスト設定とエントリ
`config.ts` で、ホスト情報と使うモジュールを列挙する。

```ts
export default defineHost({
  user: "kakuraccho",
  home: "/home/kakuraccho",
  modules: [boot, network, hyprland, docker],
});
```

### FR-3 合成（merge）
- パッケージやユニットの配列は和集合を取り、重複を除いてソートする。
- **出自を記録する。** 各パッケージ・ユニット・パスについて、どのモジュールが宣言したかを保持する。plan で「`docker` ← modules/dev/docker.ts」のように表示するため。
- `~` 配下へ配置するファイル・ディレクトリ・シンボリックリンクには、`owner = host.user` を自動で付ける。それ以外は root。

### FR-4 検証（validate）
以下のどれか 1 つでも違反したら、**build を失敗させ、該当モジュール名つきのエラーを出す。**

| ID | ルール |
|---|---|
| V-1 | 同じパッケージが `pacman` と `aur` の両方にある |
| V-2 | 宣言したパッケージが `ignore` にも入っている。**突き合わせは `pacman` × `ignore.pacman` と `aur` × `ignore.aur` の 2 組だけ**。`pacman` × `ignore.aur` のような交差は見ない（decman は native / foreign を厳密に分けており ignore も別管理。notes §5） |
| V-3 | 次のいずれか。**(a)** 同じ配置先に異なる中身の宣言がある（同一モジュール内の重複も含む。中身が同一の重複宣言は許す）。**(b)** 同じ配置先に **kind の違う**宣言がある（`files` の file と `dirs` の dir、file と symlink など）。**この場合は中身が同一でも違反** — `files` と `dirs` に同じ src を書くと解決後のエントリが一致して指紋も同じになるが、`dot_loader.py` が同じパスを `decman.files` と `decman.directories` の両方に登録し、decman が同一パスへ File と Directory を作ろうとする。**(c)** `Module.name` が重複している（重複すると出自が混ざり plan の表示が誤る） |
| V-4 | 管理対象のディレクトリの内側に、別の files / dirs / symlinks の配置先がある（例: `~/.config/hypr` を dir で管理しているのに、`~/.config/hypr/a.conf` を file で宣言している） |
| V-5 | `files/` 配下に src が存在しない、**または src が正規化後に `files/` の外を指している**（`../../etc/shadow`、`a/../../x` など。**実在していても違反** — リポジトリ外のファイルを設定として配布できてしまう）。判定は merge の `path.join(repoRoot, "files", src)` と同じ解釈で行うので、`"/etc/shadow"` のような先頭スラッシュは区切りとして潰れ `files/etc/shadow` 扱いになり脱出ではない。**symlinks のリンク先には適用しない**（V-10 を参照） |
| V-6 | 展開後の配置先が絶対パスでない |
| V-7 | **必須パッケージが欠けている。** 既定の必須リスト: `base linux linux-firmware intel-ucode btrfs-progs limine snapper snap-pac sudo python bun git base-devel devtools` と `decman`（aur）。リストは `config.ts` の `defineHost({ requiredPacman, requiredAur })` で上書きできる。**欠けているパッケージ 1 つにつき 1 件の違反**を出す |
| V-8 | ユニット名が `.service .timer .socket .path .mount .target .automount .slice .swap` のどれでも終わらない（`name@instance.service` 形式は許可する） |
| V-9 | パッケージ名が Arch の命名規則（`^[a-z0-9@._+-]+$`）に合わない |
| V-10 | **symlink のリンク先が、展開後に絶対パスでない。** 存在チェックはしない（`/run/...` のように実行時にしか存在しないものを指すのが正当な用途） |

V-7 の補足（Phase 0 の調査結果と実機の構成）:
- `devtools` は **aur プラグインの読み込み条件**（`mkarchroot` の存在）。無いと `decman.aur` が `None` になり AUR パッケージが一切管理されなくなる。
- `base-devel` は makepkg に必要。
- `bun` は `extra` リポジトリに実在する（確認済み）。AUR ではない。
- `intel-ucode` は実機が **Intel Core Ultra 5 125H（Meteor Lake）**のため。
- GPU は同 CPU 内蔵の Intel Arc なので、`mesa` / `vulkan-intel` / `intel-media-driver` は必須リストではなく desktop 系モジュールで宣言する。
- AUR の `decman` 1 パッケージで本体と 4 つのプラグイン全部が入る。`python-requests pyalpm devtools pacman systemd git less` は decman の依存として自動で入るので、宣言不要（依存なので削除候補にもならない）。

### FR-5 state.json の出力
- スキーマにはバージョン番号を持たせる（`"version": 1`）。
- 内容: パッケージの一覧（pacman / aur / ignore）、ユニット、files、dirs、symlinks（どれも展開済みの絶対パス・owner 付き）、出自情報。
- src は**リポジトリルートからの絶対パス**で出力する（decman の相対パス解決の仕様に依存しないため）。
  - 参考: decman は source のディレクトリへ chdir してから設定を読むので相対パスでも動くが（notes §2）、cwd 依存を避けるため絶対パスにする。
- `mode` は `"0644"` のような **8 進文字列**で持つ（JSON に 8 進リテラルが無い）。`dot_loader.py` が `int(mode, 8)` に変換する。
- `userUnits` は `{ "<user>": ["unit", ...] }` の形で出す（decman の `enabled_user_units` が `dict[str, set[str]]` なので、将来ユーザーが増えても素直に対応できる）。v1 では `host.user` の 1 キーだけ。

### FR-6 source.py / dot_loader.py（ローダー）

`source.py` は decman に渡すシムだけ。実体は `dot_loader.py`。

```py
# source.py（固定。触らない）
import dot_loader
dot_loader.main()
```

decman は source を exec する直前に source のディレクトリへ chdir し `sys.path` に `"."` を足すので、素の `import` が通る。

`dot_loader.py` の要件:

- Python の標準ライブラリだけを使う。外部プロセス（bun など）は呼ばない。**Python >= 3.13 前提**（decman の `requires-python`）。
- state.json は `dot_loader.py` の `__file__` を基準に同じディレクトリから読む。
  - **`source.py` の中で `__file__` を使ってはいけない。** exec されるため decman の `app.py` のパスを指す（notes §B で実験確認済み）。
- `version` が一致しなければ、明確なエラー（`decman.SourceError`）で終了する。
- state の内容を decman の API に流し込むだけ。ロジックは持たない。
- **プラグインの None チェックを必ず行う。** `decman.pacman` / `decman.aur` / `decman.systemd` は、対応コマンドが無い環境では `None` になる。None なら、どのコマンドが足りないかを添えて `SourceError` を投げる。
- **実行順を明示的に上書きする:** `decman.execution_order = ["pacman", "aur", "files", "systemd"]`。
  既定は `files` が先だが、パッケージが持つファイルを先に置くと pacman が `exists in filesystem` でトランザクションを中断するため（notes §C）。
- **AUR のビルド先を上書きする:** `decman.aur.build_dir = "/var/tmp/decman/build"`。
  decman 既定は `/tmp/decman/build` だが、Arch 既定の `/tmp` は tmpfs で RAM の半分（実機は 16GB なので約 8GB）。decman は chroot ビルドに 6GB 以上を推奨しており、メモリを圧迫するうえ溢れる危険があるためディスク上に置く（notes §E）。
- v1 では decman の `Module` クラスは作らず、`decman.files` / `decman.directories` / `decman.pacman.packages` などのトップレベルにまとめて流し込む。TS 側のモジュールは state.json の出自情報として残り、`dot plan` の表示に使うだけ（notes §H）。
- 流し込み先の対応:

| state.json | decman API |
|---|---|
| `pacman` | `decman.pacman.packages` |
| `aur` | `decman.aur.packages` |
| `ignore.pacman` | `decman.pacman.ignored_packages` |
| `ignore.aur` | `decman.aur.ignored_packages` |
| `units` | `decman.systemd.enabled_units` |
| `userUnits` | `decman.systemd.enabled_user_units.setdefault(user, set()).update(...)` |
| `files` | `decman.files[target] = decman.File(source_file=…, content=…, owner=…, group=…, permissions=…, bin_file=…)` |
| `dirs` | `decman.directories[target] = decman.Directory(source_directory=…, owner=…, group=…, permissions=…, bin_files=…)` |
| `symlinks` | `decman.symlinks[link] = decman.Symlink(target, owner=…, group=…)` |

### FR-7 CLI（`./dot <cmd>`）
エントリは `bin/dot`（bun で `src/cli.ts` を起動するシェルスクリプト）。

| コマンド | 動作 |
|---|---|
| `dot check` | `tsc --noEmit` と build + validate を実行する。システムは変更しない |
| `dot build` | state.json を生成する |
| `dot plan` | build してから、差分を表示する（下記）。システムは変更しない |
| `dot apply` | plan を表示 → `y/N` で確認 → snapper の pre スナップショット → `sudo decman`（下記） → post スナップショット → 成功したら state.json を `.state/applied.json` にコピー |
| | `--only <step>...` / `--skip <step>...` を decman にパススルーする（step は `files` / `pacman` / `aur` / `systemd`）。`--no-snapshot` でスナップショットを飛ばす。**どちらも確認プロンプトは省略しない**（NF-1） |
| `dot import` | 現在のシステム（`pacman -Qqen` / `-Qqem`、有効なユニット）から `modules/imported.ts` を生成する。初回移行用 |

#### plan の差分の定義

decman の実ロジックに合わせる（根拠は `docs/decman-notes.md` §5）。native（pacman リポジトリ）と foreign（AUR）は decman 側で厳密に分かれているので、plan でも分けて計算する。

- **パッケージ追加**: 宣言にあり、未インストールのもの
  - native: `pacman - (pacman -Qqen) - ignore.pacman`
  - foreign: `aur - (pacman -Qqem) - ignore.aur`
- **パッケージ削除候補**: **明示インストールだけでなく orphan も含む。**
  - native の候補: `((pacman -Qqen) ∪ native の orphan) - pacman - ignore.pacman`
  - foreign の候補: `((pacman -Qqem) ∪ foreign の orphan) - aur - ignore.aur`
  - **orphan の定義が pacman の既定より広い。** 「optional dependency としてのみ必要とされているもの」も orphan 扱い（`pacman -Qqdt` ではなく `-Qqdtt` 側）で、さらに**再帰的**。decman と同じ手順で計算する:
    1. 「インストール理由が依存」かつ「native（または foreign）」のパッケージを集めて候補集合にする。**native / foreign の絞り込みを先に行う**（native の dep が AUR パッケージから必要とされている場合、その dep は native orphan にはならない）。
    2. 候補のうち「必要としているパッケージ（`Required By`。optional は含めない）が候補集合の外に 1 つでもある」ものを候補から外す。
    3. 変化がなくなるまで 2 を繰り返す。残ったものが orphan。
  - **赤色で強調し、件数を最後にもう一度表示する。**
  - **末尾の強調にはファイル・ディレクトリ・リンクの削除件数も含める。** パッケージ削除が 0 件でもファイル削除が多数ある plan はありえるので、パッケージだけを数えると強調行が出ずに見落とす。パッケージとパスは別の行に分けて数える
- **`--asdeps` への降格（削除ではない）**: 上の候補のうち、推移的な依存元が「宣言済みパッケージ ∪ 反対側の explicit パッケージ」に含まれるものは、削除されずに `pacman -D --asdeps` で依存へ降格される。**削除候補とは別のカテゴリで、強調せずに表示する。**
- **ユニット**: applied state と比べた有効化・無効化（decman は自分の store を基準に、宣言から外したユニットだけを無効化し、一度も宣言していないユニットには触らない。そのため現在のシステムではなく applied state と比べる）
- **files / dirs / symlinks**: applied state と比べた追加・変更・削除と、変更されるファイル数
  - 削除は「前回 decman が作ったが今回宣言に無いファイル」。**空になったディレクトリは decman が消さない**ので、削除表示もファイル単位にする。
  - 変更の検出は `files/` 側の src と配置先の内容を比べる。**配置先が読めない場合（`/etc` 配下の 0600 のファイルなど）は「変更の有無を確認できない（要 sudo）」と表示する。** plan は非 root で動くので、黙って「変更なし」と出してはいけない。
  - symlink は「リンク先が宣言と一致するか」で判定する（decman も `os.readlink` の一致で判定している）。
  - mode / owner だけのずれは decman が毎回無条件に直すので、plan では**変更として表示しない**（表示したいなら将来の拡張）。
  - **既知の限界**: `files/` 側（src）が読めない場合、`listSrcFiles` は空のツリーとして扱う。結果は「配置先の全ファイルが削除候補」という**過剰報告**になり、見落としではなく目に付く方向に倒れる。src はリポジトリ内で V-5 が存在を担保しているので、v1 では許容する。
  - **既知の限界**: 削除候補のうち「decman が作ったファイル」と「手で置いたファイル」は plan から区別できない（真の基準は root しか読めない decman の store）。したがって削除件数は**上限の見積もり**であり、表示でもそう明示する。
- 各行に出自（どのモジュールか）を表示する
- **`pacman -Syu` が常に走ることを plan の最後に明記する**（下記）。

#### plan に decman の `--dry-run` を使わない理由
decman には `--dry-run`（`--print`）があるが、(1) root 必須、(2) `--source` 付きだと毎回 2 回プロンプトが出る、(3) 出力が人間向けのテキストでパースが脆い、(4) mode / owner だけの差分を検出しない。よって plan は自前で計算する（notes §6）。将来 `dot plan --decman` を裏取り用に足す余地は残す。

#### apply が呼ぶコマンド
`--source` を渡すと decman は**毎回 2 回の確認プロンプトを出す**（notes §A）。そのため:

1. 初回、または `.state/` に記録した source パスが変わったときだけ `sudo decman --source <repo>/source.py` を実行する。2 つのプロンプト（`Proceed?` と `Remember this choice?`）はユーザーが手で答える。README で「`Remember this choice?` は y」と案内する。
2. 2 回目以降は **`sudo decman`（`--source` なし）**。decman が store に覚えた source を使い、プロンプトは出ない。
3. 渡した source パスは `.state/` に記録して 1 / 2 を判断する。
4. **decman を起動する前に `umask 022` を設定する。** decman が作る中間ディレクトリは `0777 & ~umask` で、decman は chmod しない。実機検証で umask `0000` の環境では `~/.config` が `0777` になった。

#### apply は常にシステム全体のアップグレードを伴う
pacman / aur プラグインは apply のたびに `pacman -Syu` と AUR パッケージのアップグレードを実行する。**`dot apply` は「設定の反映」ではなく「設定の反映 + システム更新」である。** plan の最後にこれを明記して確認を取る。

#### apply のスナップショット
snap-pac は pacman のトランザクションでしか発火しない。ファイル配置だけの apply ではスナップショットが取られないので、apply 自体でスナップショットを取る。

- **pre / post はペアにする必要があり、post には pre の番号を渡す。**
  ```sh
  pre=$(sudo snapper -c root create --type pre --print-number --description "dot apply")
  # ... decman 実行 ...
  sudo snapper -c root create --type post --pre-number "$pre" --description "dot apply"
  ```
  `--print-number` で得た番号を `--pre-number` に渡さないとペアにならない（当初の記述では番号の受け渡しが抜けていた）。
- **post は decman が失敗しても取る。** 失敗時の状態を残したほうがロールバックの判断に使える。ただし `.state/applied.json` は成功時のみ更新する。
- **snapper が無い環境ではスキップして警告を出す**（コンテナでテストするため。Phase 3 の完了条件）。
- **snap-pac が decman の pacman 呼び出しごとに別のペアを作る。** decman は 1 回の apply で `pacman -Rs` / `-D` / `-Syu` / `-S` と最大 4〜5 回 pacman を呼ぶので、うちの pre/post に加えてその数だけペアが増える。壊れないがスナップショット一覧がノイズまみれになるので、README に「apply 1 回で複数のスナップショットができるのは正常」と書く。

### FR-8 import（初回移行）
- `pacman -Qqen` を `pacman` に、`pacman -Qqem` を `aur` に入れた 1 モジュールを生成する。
- `systemctl list-unit-files --state=enabled` から、system ユニットを `units` に入れる（ディストリ標準で有効になっているものはコメントで区別するだけでよい）。
- 生成後、オーナーが手で各モジュールに振り分ける前提。
- **orphan も削除候補になるので、explicit だけを import しても plan は 0 件にならない。** import は orphan の一覧（FR-7 の手順で計算したもの）も**コメントとして**生成し、「掃除するか `ignore` に入れるか」をオーナーが選べるようにする。モジュール本体には入れない（orphan を宣言すると explicit に昇格してしまう）。
- **`systemctl list-unit-files` はテンプレートのインスタンスを列挙しない**（実測。`docs/system-queries.md` §4.5）。`foo@inst.service` は `systemctl is-enabled` では `enabled` なのに一覧に出ず、テンプレート側は `indirect` になる。`getty@.service` は `DefaultInstance` を持つため列挙される、という一貫性の無さもある。
  - 拾うには `/etc/systemd/system/*.wants/` と `*.requires/` のシンボリックリンクを読む。`@` を含み、かつ `@` の直後が `.` でない名前がインスタンス。
  - **ユーザー側（`~/.config/systemd/user/*.wants/`）は v1 では読まない。** `runImport` はリポジトリルートしか受け取らず、`$HOME` から対象ユーザーを推測するのは NF-8 の 5（ホスト設定は `config.ts` の値を使い実行環境から推測しない）に反する。生成物のコメントで「ユーザー側は読んでいない」と明記する。将来 `host.user` を渡せるようにすれば対応できる。
  - **インスタンスが 0 件だったときに「取りこぼしが無い」と読ませないこと。** 読めないディレクトリは飛ばす設計なので、0 件は「見つからなかった」でしかない。生成物でそう書き、`systemctl is-enabled` での裏取りを案内する。
  - 取りこぼしても decman は「一度も宣言していないユニットには触らない」ので**勝手に無効化されることはない**。影響は「管理対象から漏れる」だけ。それでも import の目的は現状の写し取りなので**コメントとして出す**。
- **PRESET 列でディストリ標準を区別する。** `PRESET=enabled` は preset ポリシーが有効を指示しているもの、`disabled` はオーナーが自分で有効化した可能性が高いもの。ただし完全な区別ではない（preset が enabled のユニットを手で有効化した場合は見分けられない）ので、コメントで示すだけに留める。
- **`--state=enabled` に `enabled-runtime` は含まれない**（実測）。`/run` 配下の一時的な有効化なので**含めないのが正しい**。

---

## 5. 非機能要件

| ID | 要件 |
|---|---|
| NF-1 安全性 | 削除を伴う apply は必ず確認を挟む。`--yes` フラグは v1 では作らない |
| NF-2 権限分離 | TS のコードはユーザー権限でだけ実行する。sudo は decman・snapper の呼び出しにだけ使う |
| NF-3 依存最小 | ランタイムは Bun のみ。npm の依存は `typescript` と `@types/bun` だけ（dev）。CLI のライブラリは使わない |
| NF-4 決定性 | 同じ入力からは、バイト単位で同じ state.json を出力する（キーと配列をソートする）。**検証結果（違反の配列）の順序も決定的にする**: V-1 → V-10 の順、同一 ID 内は value → field → modules → message の昇順。比較はコードユニット順で行い、ロケール依存の `localeCompare` は使わない |
| NF-5 速度 | `dot plan` は 2 秒以内（pacman の問い合わせを含む）。orphan の推移閉包は **`pacman -Qi` 1 回 + `pacman -Qq*` 数回**で計算し、pacman を何度も呼ばない。`-Qi` だけでは native / foreign を判定できない（`-Qi` に `Repository` フィールドが無いことを実測で確認。`docs/system-queries.md` §3.2） |
| NF-6 可読性 | エラーメッセージには、モジュール名・フィールド・値を含める |
| NF-7 テスト | merge・validate・plan の差分計算は純粋関数にし、`bun test` でテストする。pacman の出力は引数で注入する |
| NF-8 可搬性 | **リポジトリは別のパスへ移しても動く。** §10 の決定（いまの場所で作り、Arch 移行時に clone する）が成り立つための要件。内訳は下記 |

NF-8 の内訳（これを破ると移行時に壊れる）:

1. **リポジトリの場所をどこにも焼き込まない。** `bin/dot` と `src/cli.ts` はリポジトリルートを自分自身の位置から解決する（`import.meta.dir` などを使い、絶対パスを埋め込まない）。
2. **plan のファイル差分は「配置先 + 内容」で判定し、src のパスで判定しない。** state.json の src はリポジトリルートからの絶対パス（FR-5）なので、リポジトリを移すと src の文字列が全部変わる。src を比較対象にすると「全ファイルが変更された」と誤表示する。
3. **`.state/` はマシンごとのローカルな状態として扱い、git に入れない。** 移行先では空から始まる。
4. **移動後の初回 apply は `--source` を渡す。** decman の store は source の絶対パスを覚えているため（FR-7 の apply 手順 1 / 3 がそのまま効く）。
5. **ホスト設定（`user` / `home`）は `config.ts` の値を使い、実行環境から推測しない。** いまの開発マシンのユーザー名は移行先と違うので、推測すると開発中とテストで食い違う。

---

## 6. リポジトリ構成（完成形）

ツールと設定を同じ 1 リポジトリに入れる（§10 の決定 A）。**場所は固定しない。** 開発中はいまの `~/dev/private/cli/dot`、Arch 移行後は `~/dotfiles` に clone する想定だが、どこに置いても動くこと自体が要件（NF-8）。

```
<repo root>/                  # 開発中: ~/dev/private/cli/dot、移行後: ~/dotfiles
├── config.ts                 # エントリ（ホスト設定 + モジュール列挙）
├── modules/
│   ├── system/
│   │   ├── boot.ts
│   │   └── network.ts
│   ├── desktop/
│   │   └── hyprland.ts
│   └── dev/
│       └── docker.ts
├── files/                    # 配置する実ファイル（modules と同じ分類にする）
│   ├── desktop/hypr/
│   └── etc/
├── lib/
│   ├── types.ts              # Module / Host / State 型、defineModule / defineHost
│   ├── merge.ts
│   ├── validate.ts
│   ├── plan.ts               # 差分計算（純粋関数）
│   └── system.ts             # pacman / systemctl を呼ぶ層（副作用はここに隔離）
├── src/
│   └── cli.ts
├── bin/dot
├── source.py                 # decman に渡すシム（4 行）
├── dot_loader.py             # ローダー本体（stdlib のみ）
├── tests/
│   ├── fixtures/
│   └── *.test.ts
├── docs/
│   └── decman-notes.md       # Phase 0 の調査結果
├── .state/                   # gitignore
├── state.json                # gitignore（仮決め）
├── package.json
├── tsconfig.json
└── README.md
```

---

## 7. 実装フェーズ

各フェーズの完了条件を満たしてから次へ進むこと。

### Phase 0: decman の仕様調査（コードを書く前に必ず行う）— **完了（2026-12-09）**
結果は `docs/decman-notes.md`。9 項目すべてに回答済み。判明した事実に合わせて §1 / §4 / §5 / §6 / §7 / §8 / §9 / §10 を修正した（修正箇所の一覧は notes の「plan.md に入れた修正」）。
実機で確認すべき残件は notes の「未確認」に 9 件。Phase 2 のコンテナで消化する。

<details>
<summary>当初の調査項目（記録として残す）</summary>

decman の `docs/` と、インストール版のソースを読み、以下を `docs/decman-notes.md` にまとめる。
**ここで分かった事実と、この文書の記述が食い違ったら、事実を優先して計画を直し、変更点を notes に記録すること。**

1. `File` / `Directory` のコンストラクタ引数と既定値（owner、group、permissions/mode、バイナリ対応）
2. 相対パスの解決基準（source.py の場所か、カレントディレクトリか）
3. 設定から外したファイル・ディレクトリは削除されるのか
4. `Directory` は**コピーか、シンボリックリンクか**。配置先にある、宣言外のファイルを消すかどうか
5. パッケージの削除ロジック（明示インストールだけか、orphan も含むか、依存関係の扱い）
6. dry-run 相当の機能はあるか（あれば plan で使う）
7. 状態の保存場所（`Store` の実体）
8. 必要な Python のバージョン、親ディレクトリを自動で作るか
9. user unit の指定方法（`enabled_user_units[username]`）

**完了条件**: notes に 9 項目すべての回答（または「不明。理由: …」）がある。
</details>

### Phase 1: 型・merge・validate・build
- `lib/types.ts`, `lib/merge.ts`, `lib/validate.ts`, `dot build`, `dot check`
- **完了条件**:
  - V-1〜V-10 それぞれに、失敗するケースと成功するケースのテストがある
  - 出自が正しく記録されることのテスト
  - 同じ入力で state.json が同一になることのテスト（NF-4）
  - `~` の展開と、`~` 配下への `owner = host.user` 自動付与のテスト（files / dirs / symlinks の 3 つ）
  - symlink のリンク先は存在チェックされないこと、絶対パスでなければ V-10 で落ちることのテスト

### Phase 2: source.py / dot_loader.py
- テスト環境: **systemd を PID 1 で起動した `archlinux:latest` コンテナ**（構築手順は `docs/decman-notes.md` §検証環境）。素のコンテナでは `systemctl daemon-reload` が失敗して apply が通らない。
- 実行は `tests/container/run-integration.sh` に自動化してある（コンテナ構築 → decman 1.2.2 のビルド導入 → リポジトリ持ち込み → Phase 2 / 3 / 4 の検査）。
- **完了条件**:
  - `archlinux:latest` のコンテナに decman を入れ、サンプルの state.json で `sudo decman --source` が通る
  - version 不一致のとき、明確なエラーで止まる
  - `decman.pacman` / `decman.aur` / `decman.systemd` が `None` のとき、足りないコマンド名を添えた `SourceError` で止まる（`devtools` を入れないコンテナで `decman.aur is None` を再現して確認する）
  - `docs/decman-notes.md` の「未確認」の残件を消化し、結果を notes に追記する

### Phase 3: plan / apply
- `lib/system.ts`（pacman・systemctl の呼び出し）、`lib/plan.ts`、CLI
- **`lib/system.ts` は外部コマンドを必ず `LC_ALL=C` で呼び、`COLUMNS` を子プロセスから削除する。** 実測で確定した事実（`docs/system-queries.md`）:
  - `pacman -Qi` は**フィールド名も値も翻訳される**（`Name` → `名前`、`Install Reason` の値も）。`LC_ALL=C` が必須
  - **`COLUMNS` が漏れると値が折り返される。** パイプかつ `COLUMNS` 未設定なら折り返しは起きない
  - `systemctl list-unit-files` は翻訳**されない**（カタログに msgid が無いことを確認済み）が、方針として `LC_ALL=C` を付ける
  - `Install Reason` は既知の 2 文字列と完全一致で比較し、**未知の値は例外にする**。フォールバックすると削除候補が爆発するか、逆に orphan が消えて plan が嘘をつく
  - パース後に `Name` を持たないレコードがあれば**例外にする**（ロケール事故を「orphan 0 件」という嘘に変えないため）
  - **`pacman -Qqn` が 0 件なら異常として落とす**（同期 DB が無いと全件 foreign になり削除候補の計算が壊れる）
- **完了条件**:
  - plan の差分計算のユニットテスト（パッケージの追加・削除候補・`--asdeps` 降格、ユニット、files/dirs/symlinks の各ケース）
  - orphan の推移閉包の計算のユニットテスト（optional のみの依存を orphan とみなすこと、再帰的に畳むこと）
  - 配置先が読めないファイルを「確認できない（要 sudo）」と表示することのテスト
  - コンテナ内で apply が通り、`.state/applied.json` が更新される
  - 確認で `N` と答えたら何も変更されない
  - snapper がない環境ではスナップショットを飛ばして警告を出す（コンテナでテストするため）
  - snapper がある環境で pre / post が `--pre-number` でペアになることの確認（**btrfs が必要なので再インストール後の実機で行う**）
  - 2 回目以降の apply が `--source` なしで走り、プロンプトが出ないことを確認する
  - `.state/applied.json` と decman の store（`/var/lib/decman/store.json`、`root:root 0600` と実機確認済み）が食い違っていたら plan で警告する。apply が途中で失敗すると decman 側だけが更新されてずれるため

### Phase 4: import
- **完了条件**: コンテナで `dot import` → orphan を掃除（`sudo pacman -Rns` か `ignore` へ）→ `dot plan` を実行したとき、パッケージの削除候補が 0 件になる
  - orphan を掃除しない状態では 0 件にならないのが正しい挙動（FR-8 の最後の項目）。テストはその両方を確認する

### Phase 5: README とサンプルモジュール
- README: 前提、初回のセットアップ手順、日常の運用、ロールバック手順、禁止事項（シークレット、`pacman -S` の直接実行）
- **初回セットアップの順序を明記する**（これを守らないと初回 apply で宣言外の explicit パッケージが全部削除候補になる）:
  1. Arch を入れる（btrfs + snapper + limine。**別の手順書。§2 を参照**）
  2. `sudo pacman -S bun git` — **素の Arch に bun は無いのでここだけ手で打つ**
  3. リポジトリを clone して `bun install`
  4. `dot import` で現状を吸い出す
  5. モジュールへ振り分け、orphan を掃除するか `ignore` に入れる
  6. `dot plan` で削除候補が 0 件になったことを確認してから `dot apply`
- サンプルモジュール: `system/boot.ts`, `desktop/hyprland.ts`, `dev/docker.ts`
- symlink のサンプルを 1 つ入れる（`files` / `dirs` と値の意味が違うことを示すため）

---

## 8. 運用ルール（README に書く内容）

1. パッケージの追加・削除は、**必ずモジュールを編集してから `dot apply`** で行う。`pacman -S` で直接入れたものは、次の apply で削除候補になる。
2. 一時的に試したいだけのパッケージは、`ignore` に入れるか、`pacman -S` で入れたあと plan で確認して判断する。
3. `~/.config/...` を直接編集しない。`files/` 側を編集して apply する。**decman の `Directory` はコピー方式なので配置先は上書きされる**（Phase 0 で確認済み）。
4. AUR のビルドに失敗したパッケージは、paru で自分でビルドし、`ignore.aur` に入れる。
5. 壊れたときは、ブートメニューから snapper のスナップショットで起動 → `snapper rollback` → 再起動。**これは limine がスナップショットをブートエントリとして出せる状態になっていることが前提**（§2 の別手順書の担当範囲。`limine-snapper-sync` 相当の設定が必要）。
6. **`dot apply` は `pacman -Syu` を伴う。** 設定ファイルだけ直したいときでもシステム全体が更新される。更新したくないタイミングでは apply しない。
7. **パッケージグループ（`base-devel` 以外の `pacman -S <group>` 的なもの）を使わない。** グループで入れると構成パッケージが全部 explicit になり、次の apply で全部削除候補になる。グループではなくメタパッケージを宣言する。
   - **`base-devel` は唯一の例外だが、副作用がある。** グループ名は `pacman -Qqn` / `-Qqen` に**絶対に現れない**（native / foreign の判定が「名前が同期 DB にあるか」で決まるため。`docs/system-queries.md` §2.1）。したがって `base-devel` は plan のインストール候補から**永久に消えず**、decman も毎回 `pacman -S base-devel` を走らせる（`--needed` が付くので実害は無い）。**パッケージ差分が 0 件になる plan は原理的に作れない**ことを承知しておく。実機で確認済み。
8. **`~/.ssh` のように「ディレクトリ自身の mode」が重要な場所は dot で管理しない。** decman はディレクトリの mode を設定できない（作成時 0755 になる）。
9. 配置先に手で置いたファイルは decman が消さない（decman が作ったファイルだけを追跡している）。配置先を宣言どおりに揃えたいときは手で消す。
10. `files/` にパスワード・トークン・秘密鍵を置かない。
11. AUR のビルドは `/var/tmp/decman/build` の chroot で行われる（`dot_loader.py` が設定）。`/tmp`（tmpfs、約 8GB）を避けてディスク上に置いている。ルートパーティションの空きを食うので、容量が苦しくなったらここを掃除する。
12. **`dot apply` 1 回でスナップショットが複数できるのは正常。** うちの pre/post に加えて、snap-pac が decman の pacman 呼び出しごとにペアを作る。
13. `symlinks` の値は**システム上の絶対パス（リンク先）**。`files` / `dirs` の値が `files/` 配下の相対パスなのと意味が違う。

---

## 9. 将来の拡張（v1 では実装しない。構造だけ邪魔しないようにする）
- 複数ホスト: `hosts/<hostname>.ts` を作り、`config.ts` で `os.hostname()` によって振り分ける
- flatpak への対応（decman の `flatpak` プラグインは AUR パッケージに同梱されている。実行順ステップ名は `flatpak`。既定の `execution_order` には入っていない）
- `pacman -Ssq` と AUR のパッケージ一覧から、パッケージ名のユニオン型を自動生成する（typo を型エラーにする）
- ファイル内容のテンプレート（変数の埋め込み）。decman の `file_variables` は Module 単位でしか使えないので、v1 の「Module を作らない」方針を変える必要がある
- **`decman.execution_order` を `config.ts` から上書きできるようにする**（v1 では `["pacman", "aur", "files", "systemd"]` 固定）
- **`decman.aur.build_dir` を `config.ts` から設定できるようにする**（v1 では `/var/tmp/decman/build` 固定）
- plan で mode / owner のずれも表示する（decman が毎回直すので機能上は不要）
- decman の `Module` を生成して `on_change` フック（`mkinitcpio -P` など）を使えるようにする

> **v1 で実装済みになったもの**（当初ここに置いていた項目）: `symlinks` 対応、`dot apply --only` / `--skip` による decman のステップのパススルー。後者はコンテナでの検証（pacman ステップを回すと宣言外パッケージが全部消えるため絞る必要がある）で必要になったため前倒しした。仕様は FR-7 に記載。

---

## 10. 決定事項と残る論点

### 決定済み（2026-12-09）

| 項目 | 決定 | 理由 |
|---|---|---|
| ランタイム | Bun | 仮決めのまま確定 |
| `symlinks` を v1 に入れるか | **入れる** | decman 1.x は `Symlink` に対応済みで、state.json にキーを 1 本足すだけ。FR-1 / V-10 に反映 |
| AUR のビルド先 | **`/var/tmp/decman/build` に固定** | Arch 既定の `/tmp` は tmpfs で約 8GB（RAM 16GB の半分）。decman の推奨は 6GB 以上でメモリを圧迫するため |
| 必須パッケージ（V-7） | §4 のリスト + `intel-ucode` | 実機が Intel Core Ultra 5 125H。GPU ドライバ（`mesa` / `vulkan-intel` / `intel-media-driver`）は内蔵 Arc 用に desktop モジュール側で宣言する |
| 実行順 | `["pacman", "aur", "files", "systemd"]` 固定 | decman 既定の `files` 先行だと pacman が `exists in filesystem` で止まりうる（notes §C） |
| リポジトリの位置づけ | **案 A: ツールと設定を同じ 1 リポジトリ。いまの場所（`~/dev/private/cli/dot`）で作り、Arch 移行時に clone する** | 「ツールか設定か」という区別が消えるので位置づけを決める必要がなくなる。置き場所の決定を移行当日まで遅らせられる。移行前に Phase 1〜4 をこの環境のコンテナで完成させられることは確認済み。**移行が本当に後からできるための要件は NF-8 に明文化した** |
| 移行前の準備 | **いまは何もしない** | NixOS の現構成を dot のモジュールへ持ち込むことはしない。Arch を入れてから `dot import` でやり直す |

### 残る論点

| 項目 | 状況 |
|---|---|
| リポジトリの置き場所と git 化 | 移行時に決める（NF-8 があるのでいつでも動かせる）。**現時点ではまだ git リポジトリではないので、Phase 1 を始めるときに `git init` する** |
| state.json を git に入れるか | 仮決め: 入れない。代替案は入れて差分でレビューする |
| `/etc` の管理 | 仮決め: 必要なファイルだけ files で宣言する。代替案は etckeeper も併用する |
| OS インストール手順書（§2 で対象外とした範囲） | **未着手。dot より先に必要。** 特に limine からスナップショットをブートできる設定（`limine-snapper-sync` 相当）は §8 のロールバック手順の前提。現在のルートは ext4 なので btrfs 前提の検証は再インストール後 |

---

## 11. 変更記録

### 2026-12-17: 実機（Arch 移行後）に合わせた見直し

| 項目 | 変更 | 理由 |
|---|---|---|
| ロールバック | **snapper / snap-pac / limine-snapper-sync を使わない。** `config.ts` の `requiredPacman` で既定リストから外した。`dot apply` は snapper が無ければスナップショットを飛ばして警告するだけ（既存の挙動）なので lib は変えていない | 移行時に「必要性を感じない」と判断。`@snapshots` サブボリュームも作っていない |
| 宣言の置き場所（2026-12-22） | `config.ts` と `modules/` を `~/dotfiles/dot` へ移し、このリポジトリはツールだけにする（§10 案 A を置き換え）。`"dot"` という名前の import を、起動時に張る `node_modules/dot` のリンクで解決する | パッケージの宣言と設定ファイルを 1 リポジトリで変更できる |
| 設定ファイルの置き方 | よく編集する `~/.config` 配下は **`symlinks` でリポジトリへリンク**する。`lib/paths.ts` の `repoFile()` が build のたびに実際の場所から絶対パスを作る（NF-8 を保つ）。コピー（`files` / `dirs`）は `/etc` 配下にだけ使う | `dot apply` は毎回 `pacman -Syu` を伴うので、設定を少し変えるたびに apply するのは重すぎる |
| リポジトリ | 旧 `kakuraccho/dotfiles` の中身（`config/`・`fonts/`・パッケージ一覧・keyd）をこのリポジトリの `files/` と `modules/` に統合した | ツールと設定を 1 リポジトリにする（§10 案 A） |
| モジュール | サンプルだったモジュール（iwd・systemd-resolved・wofi・foot など）を、実機に入っているものに合わせて書き直した | 実機の構成と食い違っていた |
| SSH | `~/.ssh/config` は管理しない | このリポジトリは public。接続先の IP が入る |
