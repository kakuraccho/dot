# dot

TypeScript で書いた宣言を [decman](https://github.com/kiviktnm/decman) に渡す薄いレイヤー。
Arch Linux のパッケージ・systemd ユニット・dotfiles をファイルベースで宣言的に管理する。

```
~/dotfiles/dot/{config.ts, modules/**/*.ts}   ← 宣言は dotfiles 側に置く
        │  bun（ユーザー権限）
        ▼
   state.json          ← 生成物。データのみ
        │
        ▼
   source.py → dot_loader.py   ← 固定のローダー（stdlib のみ）
        │  sudo decman（root）
        ▼
   システムに反映
```

**Python のコードは生成しない。** TS → JSON（データ）→ Python が読み込むだけ。
**TS のコードは root で実行しない。** root で動くのは decman と `source.py` / `dot_loader.py` だけ。

設計の背景と要件は [`plan.md`](plan.md)、decman 側の仕様調査は
[`docs/decman-notes.md`](docs/decman-notes.md) にある。

---

## 前提

- Arch Linux（btrfs + limine）。snapper は任意（2026-12-17 にロールバックは使わないと決めた。入っていなければ apply はスナップショットを飛ばして警告するだけ）
- 単一マシン・単一ユーザー
- decman **1.2.x**（AUR の `decman`。本体と **pacman / aur / systemd / flatpak** の 4 プラグインがこの 1 つで入る。
  `aur` プラグインは `mkarchroot` の存在を条件に読み込まれるため **`devtools` が必須**）
- Python 3.13 以上、Bun

対象外: OS のインストール、パーティション、btrfs サブボリューム、snapper と limine の初期設定。
これらは別の手順書で扱う。

---

## コマンド

| コマンド | 動作 |
|---|---|
| `./bin/dot check` | `tsc --noEmit` と build + validate。システムは変更しない |
| `./bin/dot build` | `state.json` を生成する |
| `./bin/dot plan` | build してから差分を表示する。システムは変更しない |
| `./bin/dot apply` | plan を表示 → `y/N` で確認 → snapper の pre → decman → post → 成功したら記録 |
| `./bin/dot import` | 現在のシステムから `~/dotfiles/dot/modules/imported.ts` を生成する。初回移行用 |

---

## 初回セットアップ

**この順番で行う。** 順番を飛ばすと、初回の apply で「宣言していない既存パッケージ」が
すべて削除候補になる。

1. **Arch を入れる**（btrfs + limine）。別の手順書。
2. **bun と git を手で入れる。**
   ```sh
   sudo pacman -S bun git
   ```
   素の Arch には bun が無いので、ここだけは宣言より先に手で打つ必要がある。
3. **リポジトリと dotfiles を置く。**
   ```sh
   git clone <url> ~/dev/private/cli/dot && cd ~/dev/private/cli/dot && bun install
   git clone <dotfiles の url> ~/dotfiles
   ```
   dot の置き場所はどこでもよい（リポジトリの場所を焼き込んでいない）。
   宣言（`config.ts` と `modules/`）は `~/dotfiles/dot` から読む（下の「宣言の場所」）。
4. **現状を吸い出す。**
   ```sh
   ./bin/dot import
   ```
   `modules/imported.ts` ができる。
5. **モジュールへ振り分ける。** `imported.ts` の中身を `modules/system/`,
   `modules/desktop/`, `modules/dev/` などへ手で分類する。
   import が出力した **orphan のコメント**を見て、掃除するか `ignore` に入れるか決める。
6. **差分を確認する。**
   ```sh
   ./bin/dot plan
   ```
   **削除候補が 0 件になるまで apply しない。**
7. **反映する。**
   ```sh
   ./bin/dot apply
   ```
   初回は decman が「このファイルを root で実行してよいか」を 2 回聞いてくる。
   **`Remember this choice?` には `y` と答える。** 次回以降は聞かれなくなる。

---

## 日常の運用

```sh
# モジュールを編集してから
./bin/dot plan      # 何が起きるか確認
./bin/dot apply     # 反映
```

### パッケージを足す / 消す
`~/dotfiles/dot/modules/**/*.ts` の `pacman` / `aur` を編集してから `apply`。

### 宣言の場所
`config.ts` と `modules/` はこのリポジトリではなく `~/dotfiles/dot` に置く。
別の場所にするときは環境変数 `DOT_CONFIG_DIR` で指定する。

宣言側は `import { defineModule, repoFile } from "dot"` と書く。dot は起動するたびに
`~/dotfiles/dot/node_modules/dot` をこのリポジトリへのリンクにするので、dot を移動しても
宣言側を直す必要はない（リンクは gitignore 済み）。

### dotfiles の場所
設定ファイルの実体は dot とは別のディレクトリ（dotfiles）に置く。場所は `config.ts` で指定する。

```ts
export default defineHost({
  user: "kakuraccho",
  home: "/home/kakuraccho",
  dotfiles: "~/dotfiles", // `~` は home に展開。相対パスは config.ts のあるディレクトリ基準。省略すると ./files
  modules: [...],
});
```

`files` / `dirs` の src と `repoFile()` は、すべてこのディレクトリからの相対パスになる。
場所を変えたら `dot plan` でリンク先の変更だけになっていることを確かめてから `apply` する。
存在しないディレクトリを指定すると build の時点でエラーになる。

### 設定ファイルを変える
置き方が 2 通りあり、モジュールごとに決めている。

| 置き方 | 使う場所 | 編集のしかた |
|---|---|---|
| **リンク**（`symlinks` + `repoFile()`） | よく編集する `~/.config` 配下（hypr、waybar、nvim、zsh など） | dotfiles 側でも `~/.config/...` 側でも同じファイル。**編集すれば即反映**、apply 不要 |
| **コピー**（`files` / `dirs`） | root が読む `/etc` 配下 | dotfiles 側を編集してから `apply`。配置先を直接編集しても次の apply で上書きされる |

リンクにしているのは、`dot apply` が毎回 `pacman -Syu` を伴うため。設定を少し変えるたびに
システム全体を更新したくない。

---

## 禁止事項・注意

1. **`pacman -S` で直接入れない。** 次の apply で削除候補になる。
   一時的に試すだけなら `ignore` に入れるか、入れたあと `plan` で確認して判断する。
2. **dotfiles にパスワード・トークン・秘密鍵を置かない。** このリポジトリは
   シークレット管理の仕組みを持たない。
3. **コピーで置いている `/etc/...` を直接編集しない。** dotfiles 側を編集する（リンクで置いている `~/.config` 配下は直接編集してよい）。
4. **`dot apply` は `pacman -Syu` を伴う。** 設定ファイルだけ直したいときでも
   システム全体が更新される。更新したくないタイミングでは apply しない。
5. **パッケージグループを使わない。** グループで入れると構成パッケージが全部
   explicit になり、次の apply で全部削除候補になる。グループではなくメタパッケージを宣言する。
6. **`~/.ssh` のように「ディレクトリ自身の mode」が重要な場所は dot で管理しない。**
   decman はディレクトリの mode を設定できない（作成時の umask 依存）。
7. **配置先に手で置いたファイルは decman が消さない。** decman が作ったファイルだけを
   追跡している。配置先を宣言どおりに揃えたいときは手で消す。
8. **AUR のビルドに失敗したパッケージ**は paru などで自分でビルドし、`ignore.aur` に入れる。
9. **`symlinks` の値はシステム上の絶対パス（リンク先）。** `files` / `dirs` の値が
   dotfiles 配下の相対パスなのと意味が違う。dotfiles 内を指すときは `repoFile()` を使う。
10. **`pacman` と `aur` の振り分けは「パッケージ名が公式リポジトリにあるか」で決まる。**
    どこから入れたかは関係ない。AUR 版を本家と同じ名前でビルドして入れると native と
    判定されるので、`aur` ではなく **`pacman` に書かないと毎回削除候補になる**。
    `foo-git` のような別名なら `provides=foo` でも AUR 扱い。
11. **apply 1 回でスナップショットが複数できるのは正常。** dot の pre/post に加えて、
    snap-pac が decman の pacman 呼び出しごとにペアを作る。
12. **AUR のビルドは `/var/tmp/decman/build`** の chroot で行う（`/tmp` は tmpfs なので避けている）。
    ルートパーティションの空きを食うので、容量が苦しくなったらここを掃除する。

---

## 壊れたときのロールバック

snapper によるロールバックは使っていない（2026-12-17 決定）。apply で壊れたら、
ライブ USB から chroot して `pacman` で古い版に戻す（`/var/cache/pacman/pkg` か Arch Linux Archive）。

apply が途中で失敗したときは `.state/applied.json` が更新されない。一方 decman 側の
store（`/var/lib/decman/store.json`）は部分的に更新されるので、次の `plan` が
両者の食い違いを警告する。

---

## モジュールの書き方

```ts
import { defineModule, repoFile } from "dot";

export default defineModule({
  name: "dev/docker",
  description: "コンテナ実行環境",

  pacman: ["docker", "docker-buildx"],
  aur: [],
  units: ["docker.socket"],
  userUnits: [],

  // 配置先 → dotfiles からの相対パス
  files: {
    "/etc/docker/daemon.json": "etc/docker/daemon.json",
    // オプション付き
    "~/.config/foo/bar.conf": { src: "dev/foo/bar.conf", mode: "0600" },
    // 中身を直接書く
    "~/.config/foo/baz.conf": { content: "key = value\n" },
  },

  // 配置先 → dotfiles 配下のディレクトリ（中身をまるごとコピー）
  dirs: {
    "~/.config/hypr": "desktop/hypr",
  },

  // リンクを置く場所 → リンク先（システム上の絶対パス）
  symlinks: {
    "/etc/resolv.conf": "/run/systemd/resolve/resolv.conf",
    // dotfiles 内を指すときは repoFile()（lib/paths.ts）。build のたびに
    // config.ts の dotfiles を基準に絶対パスを作る
    "~/.config/hypr": repoFile("config/hypr"),
  },
});
```

- 配置先では `~` が使える。合成時にホームディレクトリへ展開される。
- `~` 配下のものには `owner` が自動で付く。それ以外は root 所有になる。
- `mode` は `"0644"` のような 8 進文字列。
- `dirs` の `mode` は**ツリー内の全ファイルに一律で適用される**。ファイルごとに
  変えたいときは `files` で個別に宣言する。

書いたモジュールは `config.ts` の `modules` に並べる。

---

## 開発

```sh
bun install
bun test                                        # TypeScript 側
python3 -m unittest discover -s tests -p 'test_*.py'   # ローダー側
./bin/dot check                                 # 型チェック + 検証

# Arch 以外のマシンでの統合テスト（Docker で systemd 入りの Arch コンテナを立てる）
# 注意: 宣言を dotfiles へ移してからは未対応（コンテナへ宣言を持ち込む処理が要る）
tests/container/run-integration.sh
KEEP=1 tests/container/run-integration.sh       # 調査用にコンテナを残す
```

`tests/fixtures/system/` には実機の Arch（pacman 7.1.0）で採取した `pacman -Qi` や
`systemctl list-unit-files` の生出力が入っている。パースの仕様と採取方法は
[`docs/system-queries.md`](docs/system-queries.md) にある。**`pacman -Qi` は
ロケールで翻訳され、`COLUMNS` が漏れると折り返される**ので、外部コマンドは必ず
`lib/exec.ts` 経由で呼ぶこと。

`lib/merge.ts` / `lib/validate.ts` / `lib/plan.ts` は純粋関数で、外部コマンドの出力は
引数で注入する。副作用は `lib/config.ts` / `lib/exec.ts` / `lib/system.ts` / `lib/apply.ts` に閉じている。
