# システム問い合わせ仕様（`lib/system.ts` の実装仕様）

Phase 3 の `lib/system.ts` が叩く外部コマンドの、呼び方・出力書式・パース手順をまとめたもの。
**これだけ読めば `lib/system.ts` が書ける**ことを目標にしている。

## この文書の前提

| 項目 | 内容 |
|---|---|
| 検証日 | 2026-12-09 / 2026-12-10 |
| 検証環境 | `archlinux:latest` の Docker コンテナ（systemd を PID 1 で起動）。手順は `docs/decman-notes.md` §検証環境 |
| pacman | **7.1.0 / libalpm 16.0.1** |
| systemd | **262 (262.2-1-arch)** |
| decman | **1.2.2**（tag `1.2.2` / commit `fc66860`）をソースから wheel ビルドして導入 |
| 対象システム | 188 パッケージ（Arch base + 検証用に仕込んだ 17 パッケージ） |

表記の約束（`docs/decman-notes.md` に倣う）:

- **【実測】** … このコンテナで実際にコマンドを実行して得た事実。fixture に生の出力が残っている
- **【ソース】** … pacman / systemd / decman のソースコードから読み取った推論。実測していない
- **【未確認】** … 確かめられなかったこと。実装では安全側に倒すこと

---

## 1. `pacman -Qi` のパース仕様

### 1.1 呼び方（これを守ること）

```ts
// 必須: LC_ALL=C と COLUMNS の除去。stdout はパイプ（tty を割り当てない）
spawn(["pacman", "-Qi"], {
  env: { ...filterEnv(process.env), LC_ALL: "C" },  // COLUMNS と LANG/LANGUAGE/LC_* を落とす
  stdout: "pipe",
});
```

- **`LC_ALL=C` は必須。** フィールド名も値も翻訳される（§1.5）
- **`COLUMNS` は子プロセスの環境から削除する。** 残っていると値が折り返される（§1.4）
- `pacman -Qi` は **sudo 不要**。ローカル DB（`/var/lib/pacman/local`）を読むだけで、一般ユーザーで完走する【実測】
- stderr に `warning: database file for 'core' does not exist` が出ることがある（同期 DB が無いとき）。**stdout だけを見ること**【実測】
- 引数なしの `pacman -Qi` は**インストール済み全パッケージ**を名前順（`strcmp` 順）に出す【実測】

### 1.2 レコードの構造【実測】

- 1 パッケージ = 1 レコード。**レコードの区切りは空行 1 行**
- **出力の末尾にも空行が 1 つある**（最後のレコードの後に `\n\n` で終わる）。パーサは末尾の空レコードを捨てること
- フィールドは常に **21 個、固定の順序で全部出る**。値が無いフィールドも省略されず `None` が入る
- ラベルは右側を空白で詰められ、**コロンは常に 17 カラム目（0-origin で 16）**。`LC_ALL=C` ではこの幅が全レコードで一定【実測】
- ラベルの直後は `": "`（コロン + 空白 1 個）

フィールド名の**正確な綴り**（`LC_ALL=C`、pacman 7.1.0、この 21 個で全部）【実測】:

```
Name            Version         Description     Architecture    URL
Licenses        Groups          Provides        Depends On      Optional Deps
Required By     Optional For    Conflicts With  Replaces        Installed Size
Packager        Build Date      Install Date    Install Reason  Install Script
Validated By
```

`lib/system.ts` が使うのは `Name` / `Install Reason` / `Required By` の 3 つ。
`Optional For` は「なぜ `pacman -Qqdt` と結果が違うか」を人間に説明するときだけ使える。

### 1.3 `Install Reason` の値【実測】

`LC_ALL=C` では**この 2 つしかない**（188 パッケージ中 19 + 169 で全件）:

| 値 | 意味 |
|---|---|
| `Explicitly installed` | `pacman -Qqe` に出るもの |
| `Installed as a dependency for another package` | `pacman -Qqd` に出るもの |

**文字列の完全一致で判定してよい。** ただし `Installed as a dependency for another package` は 46 文字あり、
折り返しが起きると 3 行に割れる（§1.4）。**継続行を空白 1 個で連結してから比較すること。**

> 実装上の推奨: `=== "Explicitly installed"` を explicit 判定に使い、それ以外を dep 扱いにするのではなく、
> **両方の文字列を明示的にチェックし、どちらでもなければ例外を投げる**。pacman の文言が変わったら
> 黙って全パッケージが dep 扱いになる（= 削除候補が爆発する）のを防ぐため。

### 1.4 複数値の書式と端末幅依存（最大の罠）

`Required By` / `Depends On` / `Optional For` / `Provides` / `Conflicts With` / `Replaces` /
`Licenses` / `Groups` は**リスト**で、**要素の区切りは空白 2 個**。値が無いときは `None`【実測】

```
Required By     : audit  base  bzip2  ca-certificates-utils  device-mapper  e2fsprogs  gawk  ...
Required By     : None
```

**折り返しは端末幅に依存する。実測結果:**

| 条件 | 折り返し |
|---|---|
| パイプ（非 tty）・`COLUMNS` 未設定 | **起きない。** どれだけ長くても 1 行【実測】 |
| パイプ・`COLUMNS=80` | **起きる**（80 桁で折り返す）【実測】 |
| パイプ・`COLUMNS=40` | **起きる**（40 桁）【実測】 |
| tty（`docker exec -t`）・`COLUMNS=80` | **起きる**【実測】 |
| パイプ・`COLUMNS=0` / `COLUMNS=notanumber` | 起きない（不正値は無視される）【実測】 |

つまり **`COLUMNS` が子プロセスに漏れると書式が変わる。** zsh / bash は通常 `COLUMNS` を
export しないが、`shopt -s checkwinsize` や一部のターミナル・CI は export する。
**`lib/system.ts` は子プロセスの env から `COLUMNS` を明示的に削除すること。**

折り返しが起きたときの形【実測】:

- 継続行は**ラベル幅と同じ空白でインデントされる**（`LC_ALL=C` では 18 空白）
- 要素間の空白 2 個が「改行 + インデント」に置き換わる
- **折り返しはリストだけでなく、ほぼ全フィールドで起きる。** `Description`、`Install Date`、
  そして **`Install Reason` も折り返す**【実測、`COLUMNS=40`】:

  ```
  Install Reason  : Installed as a
                    dependency for another
                    package
  ```

- `Optional Deps` は**折り返しが無くても複数行**になる（1 エントリ 1 行）。しかも狭いとエントリの
  途中でも折り返すので、**`Optional Deps` から個々のエントリを復元するのは不可能**に近い。
  幸い `lib/system.ts` は `Optional Deps` を使わない【実測】

### 1.5 ロケール依存【実測・証拠あり】

**フィールド名も値も翻訳される。`LC_ALL=C` は必須。**

`LANG=ja_JP.UTF-8`（`locale-gen` で ja_JP.UTF-8 を生成し、pacman の `ja/LC_MESSAGES/pacman.mo` が
入っている状態）での実測:

```
名前                   : bash
依存パッケージ         : readline  libreadline.so=8-64  glibc  ncurses
提案パッケージ         : bash-completion: for tab completion
必要パッケージ         : audit  base  bzip2  ...
任意パッケージ         : ncurses  pcre2  tzdata
グループ               : なし
インストール方法       : 他のパッケージの依存関係としてインストール
```

- `Name` → `名前`、`Required By` → `必要パッケージ`、`Install Reason` → `インストール方法`
- **`None` → `なし`**
- **`Install Reason` の値も翻訳される**（`Explicitly installed` → `明示的にインストール`、
  dep 側 → `他のパッケージの依存関係としてインストール`）
- `Optional Deps` の `[installed]` も `[インストール済み]` になる
- ラベル幅（コロンの位置）も変わる（ja では 24 カラム目）
- `URL` だけは翻訳されない（原文と同じ訳語）

証拠は `tests/fixtures/system/pacman-qi-ja.txt`。
**この入力を §1.6 のパーサに食わせると `KeyError: 'Name'` 相当で落ちる**（実測）。
つまり「黙って間違った答えを返す」のではなく「落ちる」のが現状の挙動だが、
TS 側で `records.map(r => r["Name"])` が `undefined` を返す実装にすると
**orphan 集合が空になり、plan が「削除するものは何もない」と嘘をつく。**
そうならないよう §1.6 の検証ステップを必ず入れること。

> 補足【実測】: `archlinux:latest` の Docker イメージは `/etc/pacman.conf` に
> `NoExtract = usr/share/locale/*`（en 以外を除外）を持っているため、素のコンテナでは
> この翻訳が再現しない。再現には NoExtract 行をコメントアウトして `pacman -S glibc pacman` を
> 再実行し、`locale-gen` する必要がある。**実機の Arch には翻訳カタログが普通に入っている**ので、
> 「コンテナで翻訳されなかった」を根拠に安全だと判断してはいけない。

### 1.6 パース手順（境界条件つき）

```
レコード = 空行で分割。空白だけの行も区切り扱い。末尾の空レコードは捨てる
各行:
  1. 行が空（trim して "") なら → レコード終了
  2. 行の 1 文字目が空白文字なら → 直前のキーの値に「空白 1 個 + trim した行」を連結
     （継続行。1 文字目が空白かどうかで判定する。「コロンが無い行」では判定しない）
  3. それ以外 → 最初の ":" で分割。左を trim してキー、右を trim して値
```

境界条件と注意点:

1. **キーの判定は「最初のコロン」で行う。** 値にコロンが入るフィールドが実在する
   （`URL : https://...`、`Build Date : Mon Jun 29 13:16:29 2026`、
   `Description : dot verify: explicit foreign root`、`Optional Deps : foo: 説明`）。
   逆に**ラベルにコロンが入るフィールドは存在しない**ので、最初のコロンで切れば安全【実測】
2. **継続行の判定を「コロンを含まない行」でやってはいけない。** `Optional Deps` の継続行は
   `                  tk: gitk and git gui` のようにコロンを含む【実測】
3. **継続行の連結は「空白 1 個」で行う。** `""` で連結すると `Install Reason` の文字列比較が壊れ、
   `"\n"` で連結すると `split()` 前に正規化が必要になる。空白 1 個なら、折り返しの有無に関係なく
   同じ結果になる（`COLUMNS` 未設定 / 80 / 40 の 3 通りで orphan 集合が一致することを実測）
4. **リスト値は `None` を空集合に変換してから `split(/\s+/)` する。** 区切りは空白 2 個だが、
   折り返しで 1 個になるので**空白の連続で分割する**のが正しい
5. **フィールド名の検証を入れる。** パース後に「`Name` キーを持たないレコードが 1 つでもあったら
   例外」にする。ロケール事故・pacman のバージョン差を、黙って誤答にせず即座に落とすため
6. パッケージ名に空白は入らない（pacman が禁止している）ので、リスト値の空白分割は安全【ソース】
7. **`pacman -Qi` は native / foreign を教えてくれない。** §3.2 を参照

### 1.7 fixture

| ファイル | 内容 |
|---|---|
| `tests/fixtures/system/pacman-qi.txt` | `LC_ALL=C pacman -Qi`（`COLUMNS` 未設定、パイプ）の**全出力**。188 レコード / 4201 行 |
| `pacman-qi-subset.txt` | 同じシステムの 32 パッケージ分だけ。読みやすいユニットテスト用。orphan の答えは全出力と**同一**（§3.4） |
| `pacman-qi-subset-wrapped80.txt` | 同じ 32 パッケージを `COLUMNS=80` で取ったもの。**折り返しあり** |
| `pacman-qi-subset-wrapped40.txt` | 同じ 32 パッケージを `COLUMNS=40` で取ったもの。`Install Reason` と `Description` も折り返す最悪ケース |
| `pacman-qi-ja.txt` | 同じ 32 パッケージを `LANG=ja_JP.UTF-8` で取ったもの。**壊れる証拠** |

**ユニットテストの必須ケース**: 上の `pacman-qi-subset*.txt` の 3 つが**同じ orphan 集合**を返すこと。

---

## 2. パッケージ集合を取るコマンド

### 2.1 一覧

| コマンド | 意味 | sudo |
|---|---|---|
| `LC_ALL=C pacman -Qqen` | explicit かつ native（同期 DB に名前がある） | 不要【実測】 |
| `LC_ALL=C pacman -Qqem` | explicit かつ foreign（同期 DB に名前が無い） | 不要【実測】 |
| `LC_ALL=C pacman -Qqm` | **全**（explicit + dep）foreign | 不要【実測】 |
| `LC_ALL=C pacman -Qqn` | **全** native | 不要【実測】 |
| `LC_ALL=C pacman -Qqdt` | dep 理由 かつ 誰からも（optional 含めて）必要とされていない | 不要【実測】 |
| `LC_ALL=C pacman -Qqdtt` | dep 理由 かつ 誰からも必要とされていない（optional は無視） | 不要【実測】 |

- `-q` を付けるので出力は**パッケージ名だけ 1 行 1 個**。折り返しもロケール依存も無い【実測】
- `-n` / `-m` の判定基準は「**パッケージ名が同期 DB に存在するか**」。
  **decman の `_is_native`（`_name_index` への名前引き）と完全に一致した**（172 パッケージで全一致）【実測】
- **`-n` / `-m` は「どこからインストールしたか」ではない。**
  `pacman -U` で手元ビルドのパッケージを入れても、その**名前が同期 DB にあれば native 扱い**になる。
  検証では `sl` という名前の自作パッケージを `pacman -U` で入れ、`pacman -Qqm` に出ず
  `pacman -Qqn` に出ることを確認した【実測】。
  → **AUR の `foo-git` が `provides=foo` でも、パッケージ名が `foo-git` なら foreign。
    逆に AUR 版を本家と同じ名前でビルドすると native 扱いになり、`dot` では `aur` ではなく
    `pacman` モジュールに書かないと毎回削除候補になる。** README の注意事項候補
- 同期 DB が無い（`pacman -Sy` を一度もしていない）と `-n` / `-m` が全件 foreign になる。
  stderr に警告が出るので、**`lib/system.ts` は `pacman -Qqn` が 0 件なら異常として落ちること**

### 2.1.1 グループ名は `-Qqn` / `-Qqen` に現れない【実測】

native / foreign の判定が「**パッケージ名が同期 DB に存在するか**」で決まる（§2.1）ことの帰結として、**パッケージグループの名前は `pacman -Qq*` のどの出力にも出てこない**。グループは実体を持たないため。

→ `base-devel` のようなグループを宣言すると、`宣言 − (pacman -Qqen)` に**常に残り続ける**。plan のインストール候補から永久に消えず、decman も毎回 `pacman -S base-devel` を走らせる（`--needed` が付くので実害は無い）。

→ **パッケージ差分が 0 件になる plan は原理的に作れない。** 統合テストでも全 plan に `+ base-devel ← system/base` が出続けた。plan.md §8 の運用ルール 7 に注記済み。

### 2.2 `-Qqdt` / `-Qqdtt` の差（実測値）

> **公式リポジトリだけで再現できる最短ケース【実測】**: `pacman -S --asdeps fortune-mod` を実行すると `recode` が依存として入る。このとき
> `pacman -Qqdtt` は **`fortune-mod` だけ**を返し、`./bin/dot plan` は **`fortune-mod` と `recode` の両方**を削除候補に出す。
> `recode` は `fortune-mod`（それ自身 orphan）からのみ必要とされているため、**再帰の段を踏まないと出てこない**。
> 合成パッケージを作らずに `archlinux:latest` で再現できるので、fixture を作り直さずに実機確認できる。
> 統合テストはこのケースを hard assert にしている（`-Qqdtt` が `recode` を拾うようになったら落ちる）。

検証システムでの実測:

```
pacman -Qqdt  : dotfpkg dotleaf jq sl
pacman -Qqdtt : bash-completion dotfpkg dotleaf dotopt jq sl
decman の合計 : bash-completion dotfpkg dotleaf dotmid dotopt jq oniguruma sl
```

- `-Qqdtt` が `-Qqdt` より広いのは **optdepends としてのみ必要とされているパッケージ**を含むから
  （`bash-completion` は `bash` の optdepend、`dotopt` は `dotbase` の optdepend）【実測】
- **`-Qqdtt` でも decman に足りない。** `oniguruma`（`jq` にだけ必要とされている）と
  `dotmid`（`dotleaf` にだけ必要とされている）が抜ける。
  これが「**再帰が 1 段しか効かない**」という `docs/decman-notes.md` §5-3 の主張の実測証拠【実測】
- **どちらも native / foreign を分けてくれない。** decman は分けて扱うので、
  `-Qqdtt` をそのまま使うことはできない

---

## 3. orphan 判定（plan FR-7 の 3 段アルゴリズム）

### 3.1 結論

**plan FR-7 のアルゴリズムは decman 1.2.2 と完全に一致した。**

| | native | foreign |
|---|---|---|
| decman `get_native_orphans()` / `get_foreign_orphans()` | `bash-completion jq oniguruma sl` | `dotfpkg dotleaf dotmid dotopt` |
| plan FR-7 を `pacman -Qi` + `pacman -Qqm` から計算 | **同じ** | **同じ** |

差分は native / foreign どちら方向にも 0 件【実測】。
この結果は `tests/fixtures/system/expected-orphans.json` に保存した。

### 3.2 実装（決定版）

```
入力:
  qi      = LC_ALL=C pacman -Qi      (COLUMNS なし、パイプ)
  foreign = LC_ALL=C pacman -Qqm     (集合)

reason[name], requiredBy[name] を qi からパースする
  requiredBy[name] = (Required By == "None") ? ∅ : Required By.split(/\s+/)

orphans(wantNative):
  # 段 1: 理由で絞り、さらに native/foreign で絞る（この順序が重要）
  cand = { n | reason[n] == "Installed as a dependency for another package"
               && (foreign.has(n) ? !wantNative : wantNative) }
  # 段 2・3: 変化がなくなるまで、候補集合の外から必要とされているものを外す
  do {
    changed = false
    for n of [...cand] {
      if (requiredBy[n] has any element not in cand) { cand.delete(n); changed = true }
    }
  } while (changed)
  return cand

native  = orphans(true)
foreign = orphans(false)
```

**`pacman -Qi` だけでは足りない。`pacman -Qqm`（または `-Qqn`）が必ず要る。**
`pacman -Qi` のどのフィールドにも「同期 DB にあるか」の情報が無い（`Repository` フィールドは
`-Si` にしかなく、`-Qi` には無い）【実測】。
plan §5 NF-5 の「`pacman -Qi` 1 回」は正確には **`pacman -Qi` 1 回 + `pacman -Qqm` 1 回**。
`-Qqm` は 1 行 1 パッケージで軽い（検証システムで 16 行）ので NF-5 の 2 秒は余裕で守れる。

### 3.3 なぜこの順序でなければならないか【実測で裏付けた】

- **段 1 で native/foreign を絞る前に fixpoint を回すと間違う。**
  検証では `tree`（native, dep 理由）を `dotfpkg`（foreign の orphan）だけが必要としている状態を作った。
  - 正しい手順（先に絞る）: native 候補に `dotfpkg` が入らない → `tree` は「候補外から必要とされている」
    → native orphan **ではない**。decman も `tree` を返さない【実測】
  - 間違った手順（全体で fixpoint → 最後に native で絞る）: `dotfpkg` も orphan になるので
    `tree` も orphan になり、**`tree` を誤って削除候補にしてしまう**
- **`requiredBy` は「候補集合に入っていない名前」すべてを外す理由にする。**
  反対側（foreign）のパッケージ名も、explicit なパッケージ名も、等しく「外」として扱う。
  decman の `_requiredby_index` は native/foreign で分けずに全ローカルパッケージから作られており、
  `self._requiredby_index.get(name, set()) - orphans` で引き算しているので同じ挙動【ソース + 実測】
- **fixpoint は「最大不動点」なので依存の循環も orphan に含まれる。** `A` と `B` が互いに依存し
  両方 dep 理由なら、両方 orphan になる。decman の `while changed` ループも同じ【ソース】。
  検証システムには循環が無かったので **【未確認】**。TS 側も同じアルゴリズムなら自動的に一致する

### 3.4 検証シナリオと fixture

`tests/fixtures/system/` の fixture を作るために、意図的に以下の状態を作った。

native（`pacman -S --asdeps` で導入）:

| パッケージ | 状態 | 期待 |
|---|---|---|
| `bash-completion` | dep 理由、`Required By: None`、`Optional For: bash` | **orphan**（optdepend のみ）。`-Qqdtt` にのみ出る |
| `jq` | dep 理由、`Required By: None` | **orphan**。`-Qqdt` にも出る |
| `oniguruma` | dep 理由、`Required By: jq` | **orphan**（再帰）。`-Qqdt` / `-Qqdtt` どちらにも出ない |
| `tree` | dep 理由、`Required By: dotfpkg`（foreign orphan） | orphan **でない**（§3.3） |
| `sl` | **手元ビルドを `pacman -U`**、dep 理由、`Required By: None` | **orphan**。名前が同期 DB にあるので native 扱い |

foreign（`.PKGINFO` を手書きして `bsdtar` で固め、`pacman -U` で導入。makepkg / base-devel 不要）:

| パッケージ | 状態 | 期待 |
|---|---|---|
| `dotbase` | explicit、`Depends On: dotdep1`、`Optional Deps: dotopt, dotmissing` | — |
| `dotdep1` | dep、`Required By: dotbase`(explicit) | orphan でない |
| `dotdep2` | dep、`Required By: dotdep1` | orphan でない（dotdep1 が外れるので連鎖して外れる） |
| `dotopt` | dep、`Required By: None`、`Optional For: dotbase` | **orphan**（optdepend のみ） |
| `dotleaf` | dep、`Required By: None`、`Depends On: dotmid` | **orphan** |
| `dotmid` | dep、`Required By: dotleaf` | **orphan**（再帰） |
| `dotfpkg` | dep、`Required By: None`、`Depends On: tree` | **orphan**。§3.3 の材料 |
| `dotwide` | dep、`Required By: dotwide-consumer-01..08`（全部 explicit） | orphan でない。**`Required By` の折り返しを再現するための長い行** |
| `dotwide-consumer-01..08` | explicit | — |

### 3.5 `pacman -Qi` の `Required By` は decman の `compute_requiredby()` と一致するか

**一致した。188 パッケージ全件で `Required By` / `Optional For` / `Install Reason` が
pyalpm の `compute_requiredby()` / `compute_optionalfor()` / `reason` と完全一致した（不一致 0 件）**【実測】。

- 根拠（補強）: pacman の `-Qi` の `Required By` は `alpm_pkg_compute_requiredby()` の結果、
  pyalpm の `Package.compute_requiredby()` も同じ libalpm 関数のラッパ。**同じ値になるのが当然**【ソース】
- `compute_requiredby()` は **optdepends を含まない**（だから decman の orphan が `-Qqdt` より広い）
- `Required By` の要素は**「そのパッケージに依存しているパッケージの名前」**。
  provides 経由で満たしている場合も、実体のパッケージ名が入る【ソース、実測で矛盾なし】

### 3.6 比較の取り方（再現手順）

decman の値は Python から直接取った。リポジトリには置かず、コンテナ内 `/root` で実行した。

```py
import pyalpm
from decman.plugins.pacman import PacmanCommands, PacmanInterface
from decman.plugins.aur.commands import AurPacmanInterface

DBSIG, DBPATH = pyalpm.SIG_DATABASE_OPTIONAL, "/var/lib/pacman/"
pm  = PacmanInterface(PacmanCommands(), False, set(), DBSIG, DBPATH)
apm = AurPacmanInterface(PacmanCommands(), False, set(), DBSIG, DBPATH)
print(sorted(pm.get_native_orphans()))
print(sorted(apm.get_foreign_orphans()))
```

- `AurPacmanInterface.get_foreign_orphans()` は `self._get_orphans(PacmanInterface._is_foreign)` の
  1 行委譲なので、`devtools`（aur プラグインの `available()` 要件）が無くても import して呼べる【実測】
- `PacmanCommands()` をそのまま渡せる。`list_pacman_repos()` が `pacman-conf --repo-list` 相当を
  実行して同期 DB を登録する

---

## 4. `systemctl list-unit-files --state=enabled`（FR-8 の import 用）

### 4.1 呼び方

```sh
LC_ALL=C systemctl list-unit-files --state=enabled --no-legend --plain --full --no-pager
```

ユーザーユニット側:

```sh
LC_ALL=C systemctl --user list-unit-files --state=enabled --no-legend --plain --full --no-pager
```

- `--no-legend` でヘッダ行（`UNIT FILE  STATE  PRESET`）と末尾の `42 unit files listed.` が消える【実測】
- `--plain` でツリー装飾を出さない
- `--full` は省略記号での切り詰めを無効にする。**実測ではパイプでも tty でも `COLUMNS=60` でも
  切り詰めは起きなかった**が、systemd の表出力は一般に端末幅で省略するので保険として付ける
- `--no-pager` は非 tty では不要だが無害
- **sudo 不要**（system 側も読み取りだけ）【実測】

### 4.2 出力の書式【実測】

3 列・空白埋めの固定幅テーブル。**空白の連続で 3 分割する**のが正しいパース。

```
getty@.service                          enabled enabled
systemd-networkd.service                enabled enabled
systemd-networkd.socket                 enabled disabled
remote-fs.target                        enabled enabled
```

| 列 | 内容 | 取りうる値（実測） |
|---|---|---|
| 1 | ユニットファイル名 | `foo.service` / `foo@.service` / `foo.socket` / `foo.target` … |
| 2 | STATE | `enabled`（`--state=enabled` で絞っているので常にこれ） |
| 3 | PRESET | `enabled` / `disabled` / `-` |

- ユニット名に空白は入らないので空白分割で安全
- **`--state=enabled` は `enabled-runtime` を含まない。** 別物として
  `--state=enabled,enabled-runtime` を指定しないと出ない【実測】。
  検証では `console-getty.service` と `systemd-remount-fs.service` が `enabled-runtime` だった。
  これは `/run` 配下の一時的な有効化なので、**import では拾わないのが正しい**（既定の
  `--state=enabled` がそうなっている）
- PRESET 列の `-` は、`--state=enabled` で絞った行には実測では現れなかった（`enabled` / `disabled` のみ）。
  絞らずに全件出すと `-` が多数出る【実測】

### 4.3 ロケール依存【実測】

**翻訳されない。`LC_ALL=C` を付けなくても壊れないが、方針として付ける。**

- `LANG=ja_JP.UTF-8` かつ **systemd の ja カタログ（`/usr/share/locale/ja/LC_MESSAGES/systemd.mo`）を
  実際にインストールした状態**で実測し、ヘッダ（`UNIT FILE` / `STATE` / `PRESET`）も
  状態文字列（`enabled` / `disabled`）も**英語のまま**だった【実測】
- 根拠の補強: systemd の ja カタログは 287 エントリしかなく、`"UNIT FILE"` / `"STATE"` /
  `"PRESET"` / `"disabled"` / `"enabled-runtime"` の msgid が**存在しない**
  （中身はほぼ polkit のアクション説明）【実測、`gettext.translation()` でカタログを直接検査】
- STATE / PRESET の文字列は `unit_file_state_to_string()` の C の対応表から来るので、
  そもそも gettext を通らない【ソース】
- 最初の検証では `archlinux:latest` が `NoExtract = usr/share/locale/*` を持っていて
  systemd の ja カタログが存在しなかった。**カタログを入れ直してから再測定した**ので、
  上の結論は「カタログが無いから翻訳されなかった」ではない

### 4.4 ディストリ標準で有効なものの区別【実測】

**PRESET 列が材料として使える。** plan FR-8 の「コメントで区別するだけでよい」は満たせる。

- `PRESET == "enabled"` → preset ポリシー（`/usr/lib/systemd/system-preset/*.preset`）が
  「有効にせよ」と言っているユニット。実測では `systemd-*.service` 群がこれ
- `PRESET == "disabled"` → preset は無効を指示しているのに有効になっている
  = **オーナーが自分で有効化した可能性が高いもの**。import で本当に拾いたいのはこちら
- **区別は完全ではない。** PRESET は「ポリシーが何を言うか」であって「誰が有効化したか」ではない。
  preset が `enabled` のユニットを管理者が手で有効化した場合は区別できない【ソース】。
  → import では「PRESET=enabled の行はコメントアウトして出す」程度に留め、
    オーナーが手で選別する前提にすること

### 4.5 テンプレートユニットの重大な落とし穴【実測】

**`systemctl list-unit-files` は「ディスク上のユニットファイル」を列挙するので、
テンプレートのインスタンスは一切出てこない。**

実測:

- `dottmpl@.service` を置き、`systemctl enable dottmpl@inst1.service` を実行
  → `/etc/systemd/system/multi-user.target.wants/dottmpl@inst1.service` のシンボリックリンクが作られる
- `systemctl is-enabled dottmpl@inst1.service` → **`enabled`**
- `systemctl is-enabled dottmpl@.service` → **`indirect`**
- `systemctl list-unit-files --state=enabled` に **`dottmpl@inst1.service` も `dottmpl@.service` も
  出てこない**

→ **`list-unit-files --state=enabled` だけで import すると、有効化済みのテンプレートインスタンスを
  全部取りこぼす。** 実機で該当しうるもの: `getty@tty1.service`、`btrfs-scrub@-.timer`、
  `systemd-nspawn@*.service`、`sshd@*.service`、`fstrim@*.timer` など。

補える材料（実測）:

- `getty@.service` は `DefaultInstance` を持つため **テンプレート自身が `enabled` として列挙される**。
  つまりテンプレートが出るかどうかは `DefaultInstance` の有無次第で、一貫していない
- インスタンスを拾うには**有効化シンボリックリンクを直接読む**しかない:
  `/etc/systemd/system/*.wants/`、`/etc/systemd/system/*.requires/`
  （実測で `dottmpl@inst1.service` がここに出た）。
  ユーザー側は `~/.config/systemd/user/*.wants/`
- もう一段安全な方法は、上で見つけた名前を `systemctl is-enabled <unit>` で裏取りすること

**plan FR-8 への申し送り**: import は `list-unit-files --state=enabled` を主とし、
**`/etc/systemd/system/*.wants/` と `*.requires/` の配下で、`@` を含みインスタンス名が
空でない名前**（`@` の直後が `.` でないもの）を追加で拾ってコメントとして出すこと。

取りこぼしの影響範囲を正確に書くと: decman は「一度も宣言していないユニットには触らない」
（notes §9）ので、**取りこぼしたインスタンスが apply で無効化されることはない**。
影響は「宣言から漏れて `dot` の管理対象外のままになる」だけで、壊れはしない。
それでも import の目的は現状の写し取りなので、コメントとして出す価値はある。

### 4.6 fixture

| ファイル | 内容 |
|---|---|
| `tests/fixtures/system/systemctl-list-unit-files-enabled.txt` | `LC_ALL=C systemctl list-unit-files --state=enabled --no-legend --plain --full` の生出力。テンプレート（`getty@.service`、`dottmpl@.service`）と 80 桁を超える長いユニット名を含む |
| `systemctl-list-unit-files-enabled-legend.txt` | `--no-legend` を**付けない**出力（ヘッダと `N unit files listed.` の形を確認するため） |
| `systemctl-list-unit-files-enabled-runtime.txt` | `--state=enabled,enabled-runtime` の出力（`enabled-runtime` が別物である証拠） |
| `systemctl-enablement-symlinks.txt` | `/etc/systemd/system/*.wants/` と `*.requires/` の一覧（§4.5 の取りこぼしの証拠。`getty@tty1.service` と `dottmpl@inst1.service` が入っている） |
| `systemctl-user-list-unit-files-enabled.txt` | `systemctl --user -M tester@ list-unit-files --state=enabled --no-legend --plain --full` の出力（§5） |

---

## 5. user unit（`systemctl --user -M <user>@`）

### 5.1 結論: **systemd 入りコンテナで動く。`loginctl enable-linger` は不要だった**

decman が実行するコマンド（`docs/decman-notes.md` §9）をコンテナでそのまま実測した結果:

| コマンド | 結果 |
|---|---|
| `systemctl --user -M tester@ enable dotuser.service` | **rc=0**。`~/.config/systemd/user/default.target.wants/` にリンクが作られる【実測】 |
| `systemctl --user -M tester@ enable dotusertmpl@i1.service`（テンプレートのインスタンス） | **rc=0** |
| `systemctl --user -M tester@ disable dotuser.service` | **rc=0** |
| `systemctl --user -M tester@ daemon-reload` | **rc=0** |
| `systemctl --user -M tester@ list-unit-files --state=enabled` | **rc=0**、正しい出力 |
| `systemctl --user -M nosuchuser@ enable foo.service` | **rc=1**、stderr に `Failed to enable unit: Transport endpoint is not connected` |

**`loginctl enable-linger` は要らなかった。** 新規に `useradd` しただけで、linger 無し・
ログインセッション無し・`/run/user/<uid>` 不在の状態から:

- `systemctl --user -M tester3@ show -p Version --value` （**純粋なバス問い合わせ**。ファイル操作を伴わない）
  が `262.2-1-arch` を返して rc=0
- その直後に `/run/user/1002` が生成され、`user@1002.service` が `active` になった【実測】

→ **`-M <user>@` への接続要求がそのユーザーの systemd --user をオンデマンドで起動する。**
`systemctl --user -M tester3@ is-system-running` も `running` を返した。

### 5.2 `docs/decman-notes.md` §9 の記述を修正すべき点

notes §9 は「`-M <user>@` は `systemd-machined` 経由でそのユーザーの user manager に繋ぐ。
つまり対象ユーザーの systemd --user が起動していないと失敗する」と書いているが、
**実測では両方の前提が成り立たなかった**:

- **`systemd-machined.service` は `inactive` のまま**で成功した【実測】。
  `-M user@`（マシン名が空）の形はローカルユーザーのユーザーバスに繋ぐだけで machined を要さない
- **user manager は事前に起動していなくてよい。** 接続時にオンデマンドで起動される

ただし次は必要だった（どちらもコンテナで満たされていた）:

- **`systemd-logind.service` が active であること**（`/run/user/<uid>` と `user@<uid>.service` を
  起動するのは logind 系の仕組み）【実測で active だったが、停止させて失敗を再現する実験は **【未確認】**】
- 対象ユーザーが実在し、ホームディレクトリがあること（存在しないユーザーは rc=1）【実測】
- systemd が PID 1 で動いていること（`docs/decman-notes.md` §検証環境 の
  `--privileged --cgroupns=host` 構成）【実測】

### 5.3 Phase 3 への判断材料

**user unit のテストをコンテナから外す必要はない。** 上記 5 コマンドすべてが rc=0 で通るので、
Phase 3 は user unit を含めた apply を検証できる。ただし:

- `enable` は `check=True` で呼ばれる（notes §9）。**存在しないユーザー名を `config.ts` に書くと
  apply が落ちる。** validate 側でユーザーの実在チェックを入れるか、少なくとも
  `Transport endpoint is not connected` が出たときのエラーメッセージを読めるようにしておくこと
- `systemctl --user ... list-unit-files` も**テンプレートのインスタンスを列挙しない**（§4.5 と同じ）。
  実測で `dotusertmpl@i1.service` は `is-enabled` が `enabled` なのに一覧に出ず、
  テンプレート `dotusertmpl@.service` は `indirect` と表示された【実測】。
  ユーザー側のインスタンスを拾うには `~/.config/systemd/user/*.wants/` を読む
- **`loginctl enable-linger` を `dot` が自動で実行する必要はない。** ただし「ログアウトしても
  ユーザーユニットを動かし続けたい」のは linger の仕事なので、**運用上**は別途必要になりうる。
  これは enable の成否とは別の話

## 6. `decman --dry-run` を非 root で実行したとき【実測】

```
$ LC_ALL=C decman --dry-run           # 一般ユーザー
rc = 1
stdout: [DECMAN] ERROR: Not running as root. Please run decman as root.
stderr: (空)
```

- **終了コードは 1**
- **メッセージは stdout に出る。stderr は空。** エラーを stderr から拾う実装にすると何も見えない
- `--dry-run` / `--source` / `--no-color` の有無で**メッセージも終了コードも変わらない**。
  `decman`（dry-run なし）でも同じ【実測】
- uid チェックは `--source` のプロンプトより**前**にあるので、**プロンプトは一切出ない**【実測】
- **色付けは stdout が tty のときだけ。** パイプでは `[DECMAN] ERROR: ...` のプレーンテキスト。
  tty では `[\e[1;35mDECMAN\e[m] \e[91mERROR\e[m: ...` になる【実測】
  → `dot` が decman の出力をパースするなら、パイプで受ける限り ANSI 除去は不要。
    ただし decman は pacman を PTY 上で動かすので、**pacman の出力には色が乗る**【ソース】

→ `docs/decman-notes.md` 残件 3 はこれで解消。notes §6 の「root が必須（uid != 0 なら exit 1）」は
ソース読解のとおりで正しかった。**plan が decman の dry-run を使わない方針は変えなくてよい。**

---

## 7. Phase 3 の実装者への申し送り

- **外部コマンドは必ず `LC_ALL=C` で呼ぶ。** `pacman -Qi` はフィールド名も値も翻訳される（§1.5）。
  `LANG` / `LANGUAGE` / 他の `LC_*` も落とすこと（`LC_ALL` が最優先なので上書きで足りるが、明示的に消すほうが読みやすい）
- **子プロセスの環境から `COLUMNS` を削除する。** 残ると `pacman -Qi` の値が折り返される（§1.4）
- **`pacman -Qi` のパーサは継続行を「空白 1 個」で連結する。** 継続行の判定は
  「1 文字目が空白文字か」。「コロンを含まない行か」で判定してはいけない（§1.6）
- **`Install Reason` は 2 つの既知文字列と完全一致で比較し、どちらでもなければ例外を投げる。**
  未知の値を dep 扱いにフォールバックすると、削除候補が全パッケージに爆発する（§1.3）
- **パース後に「`Name` を持たないレコード」が 1 つでもあれば例外を投げる。**
  ロケール事故を「orphan 0 件」という嘘に変えないため（§1.6）
- **orphan 計算には `pacman -Qqm`（または `-Qqn`）が必ず必要。`pacman -Qi` だけでは
  native / foreign を判定できない。** plan NF-5 の「`pacman -Qi` 1 回」は
  「`-Qi` 1 回 + `-Qqm` 1 回」に読み替える（§3.2）
- **orphan の fixpoint ループは「native / foreign で絞ってから」回す。** 順序を逆にすると
  `tree` のような「foreign の orphan からだけ必要とされている native パッケージ」を
  誤って削除候補にする（§3.3）
- **`pacman -Qqdt` / `-Qqdtt` を orphan 計算に使ってはいけない。** 再帰が効かず、
  native / foreign も分かれていない（§2.2）
- **`pacman -Qqn` が 0 件なら異常として落とす。** 同期 DB が無いと全パッケージが foreign になり、
  native の削除候補が消え foreign の削除候補が爆発する（§2.1）
- **`systemctl list-unit-files` はテンプレートのインスタンスを列挙しない。**
  import で `foo@inst.service` を拾いたいなら `/etc/systemd/system/*.wants/` を読む（§4.5）
- **`--state=enabled` に `enabled-runtime` は含まれない。** 含めてはいけない（§4.2）
- **ユニットテストは `pacman-qi-subset.txt` / `-wrapped80.txt` / `-wrapped40.txt` の 3 つが
  同じ orphan 集合（`expected-orphans.json`）を返すことを必須ケースにする。**
  `pacman-qi-ja.txt` は「例外が飛ぶ」ことを確認するネガティブケースにする
- **decman のエラーは stdout に出る。** 非 root での `decman` は rc=1 で
  `[DECMAN] ERROR: Not running as root. ...` を **stdout** に書く。stderr だけ見ていると
  「rc が 1 なのに理由が分からない」になる（§6）
- **user unit はコンテナでも動く。linger も machined も不要。** ただし
  存在しないユーザー名を渡すと `enable` が rc=1 で落ちて apply 全体が失敗する（§5）
- **`lib/system.ts` の外部コマンド呼び出しは全部「非 root で完走する」ことを前提にできる。**
  `pacman -Q*` も `systemctl list-unit-files` も `systemctl --user -M user@ list-unit-files` も
  sudo 不要だった（§1.1, §4.1, §5.1）。sudo が要るのは decman と snapper だけ（plan NF-2 のとおり）

---

## 8. まだ確かめていないこと（安全側に倒すこと）

- **依存の循環がある環境での orphan 集合。** 検証システムには循環が無かった。
  decman も TS 側も同じ最大不動点アルゴリズムなら自動的に一致するが、実測していない（§3.3）
- **`systemd-logind` が停止している環境での `systemctl --user -M user@`。**
  active な環境でしか試していない（§5.2）
- **パッケージグループを入れた状態での削除候補**（`docs/decman-notes.md` 残件 9）。
  この検証では扱っていない
- **`pacman` / `aur` ステップを含む apply の通し**（notes 残件 10）。この検証では
  パッケージの**問い合わせ**だけを扱い、decman の apply は走らせていない
- **pacman 7.1.0 以外のバージョンでのフィールド名。** `-Qi` の 21 フィールドは
  pacman 7.1.0 での実測。将来の pacman で増減しうるので、§1.6 の
  「`Name` が無いレコードがあれば例外」が最後の防波堤になる
- **`pacman -Qi` の値に 2 バイト文字が入るケース。** `Packager` や `Description` に
  非 ASCII が入ることはありうるが、検証システムでは出なかった。
  パーサは行をバイト数ではなく文字で扱うこと（TS の文字列なら自動的に満たす）
