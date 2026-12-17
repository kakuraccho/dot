# decman 仕様調査メモ（Phase 0）

## 調査の前提

| 項目 | 内容 |
|---|---|
| 調査日 | 2026-12-09 |
| 対象 | decman **1.2.2**（GitHub `kiviktnm/decman`、tag `1.2.2` / commit `fc66860`） |
| AUR | `decman` **1.2.2-2**（`kiviktnm/decman-pkgbuild` の PKGBUILD を確認） |
| 方法 | 上流のソースと `docs/` の読解。加えて `exec` のスコープ挙動だけローカルの Python 3.13 で再現実験 |
| 未検証 | **実機の Arch では一切動かしていない。** decman も未インストール（現在の環境は NixOS） |

以下、根拠が「ソース読解」のものと「実験で確認」のものを区別して書く。実機で確かめるべきものは最後の §未確認 にまとめた。

---

## 0. 最重要: v1 でアーキテクチャが変わっている

plan.md が想定していた API（`decman.packages`、`decman.aur_packages`、`enabled_user_units[username]` といったトップレベル変数）は **v0 系のもので、1.x では使えない**。

1.x ではパッケージと systemd が**プラグイン**に分離された。配布物も 4 つに分かれている。

| 配布物 | 中身 | エントリポイント名 |
|---|---|---|
| `decman` | 本体。ファイル／ディレクトリ／シンボリックリンク、モジュール、Store、CLI | — |
| `decman-pacman` | pacman プラグインと aur プラグイン（`pyalpm`, `requests` に依存） | `pacman`, `aur` |
| `decman-systemd` | systemd プラグイン | `systemd` |
| `decman-flatpak` | flatpak プラグイン | `flatpak` |

AUR の `decman` パッケージ 1 つで**上記 4 つすべてが入る**（PKGBUILD の `build()`/`package()` が各 plugin の wheel もビルド・インストールしている）。なので V-7 の必須パッケージは `decman`（aur）1 つでよい。

AUR パッケージの `depends`: `python python-requests pyalpm devtools pacman systemd git less`

プラグインは `importlib.metadata` の entry point group `decman.plugins` から自動検出され、`Plugin.available()` が真のものだけが `decman.plugins` dict に入る（`src/decman/plugins/__init__.py:84`）。

- `pacman` プラグインの `available()`: `which("pacman")`
- `aur` プラグインの `available()`: `which("pacman") and which("git") and which("mkarchroot")` → **`devtools` が必要**
- `systemd` プラグインの `available()`: `which("systemctl")`
- `flatpak` プラグインの `available()`: flatpak コマンドの有無

**利用できないプラグインは `decman.pacman` / `decman.aur` / `decman.systemd` が `None` になる。** source.py は必ず None チェックをして、`decman.SourceError` で明示的に落とすこと。

新 API の宣言方法（これが source.py が叩くべき対象）:

```py
import decman

decman.pacman.packages        |= {"vim"}          # set[str]
decman.pacman.ignored_packages|= {"rustup"}       # set[str]（native のみ）
decman.aur.packages           |= {"decman"}       # set[str]
decman.aur.ignored_packages   |= {"yay"}          # set[str]（foreign のみ）
decman.systemd.enabled_units  |= {"sshd.service"} # set[str]
decman.systemd.enabled_user_units.setdefault("kakuraccho", set()).update({"syncthing.service"})

decman.files["/etc/foo.conf"]        = decman.File(source_file="...", owner=..., permissions=0o644)
decman.directories["/home/u/.config/hypr"] = decman.Directory(source_directory="...", owner="u")
decman.symlinks["/etc/resolv.conf"]  = "/run/systemd/resolve/resolv.conf"

decman.modules += [SomeModule()]
decman.execution_order = ["files", "pacman", "aur", "systemd"]
```

> ドキュメント注意: 上流は set への**再代入を禁止**している（`|=` / `update` を使う）。source.py は唯一の書き込み者なので再代入でも壊れないが、慣例に合わせて `|=` を使う。

---

## 1. `File` / `Directory` / `Symlink` のコンストラクタと既定値

ソース: `src/decman/core/fs.py`、ドキュメント: `docs/README.md` の「Files, directories and symlink」。

### `File`

```py
File(source_file=None, content=None, bin_file=False, encoding="utf-8",
     owner=None, group=None, permissions=0o644)
```

| 引数 | 既定 | 備考 |
|---|---|---|
| `source_file` | `None` | コピー元。`content` と**排他**。両方 None / 両方セットは `ValueError` |
| `content` | `None` | 文字列を直接書く |
| `bin_file` | `False` | True で変数置換を無効化しバイト列をそのまま書く |
| `encoding` | `"utf-8"` | テキストモードの読み書きに使う |
| `owner` | `None` | **ユーザー名（文字列）**。未指定なら chown しない → root が作るので `root:root` |
| `group` | `None` | グループ名。未指定なら `owner` の既定グループ |
| `permissions` | `0o644` | **int（8 進数）**。文字列ではない |

- **バイナリ対応: あり。** ただし `content` 経由のバイナリは「str を `encoding` で encode したバイト列」という扱いで実質使えない。バイナリは必ず `source_file` を使う。
- 補足: `source_file` を使い、かつ変数置換が空のときは `shutil.copy` でバイト列コピーになる（`fs.py:163`）。v1 では `file_variables` を使わないので、**`bin_file` を立てなくてもバイナリは壊れない**。とはいえ将来置換を入れる可能性があるので型には `bin` を用意しておく。
- 中身が同一なら書き込まない（差分があるときだけ置換）。戻り値がその判定。
- **chown / chmod は差分の有無にかかわらず毎回実行される**（`fs.py:153-158`）。

### `Directory`

```py
Directory(source_directory, bin_files=False, encoding="utf-8",
          owner=None, group=None, permissions=0o644)
```

- `source_directory` 配下を `os.walk` で再帰的にたどり、各ファイルを `File` として配置先へコピーする。相対構造は保たれる。
- **`permissions` はツリー内の全ファイルに一律で適用される。** ファイルごとに mode を変えたい場合は `Directory` ではなく個別の `File` にするしかない。
- **ディレクトリ自体の mode は設定できない。** 作成される中間ディレクトリは `os.mkdir` の既定（`0777 & ~umask`）。decman はディレクトリに chmod しない（`umask` を触るコードも無い。grep 済み）。
  → **decman を呼ぶプロセスの umask で結果が変わる。** 実機検証では umask が `0000` の環境で中間ディレクトリが **`0777`（world-writable）** になった。**`dot apply` は decman を起動する前に `umask 022` を設定すること。**
  → **`~/.ssh`（0700 必須）のようなディレクトリは decman では管理できない。** README の禁止事項に書く。

### `Symlink`

```py
Symlink(target, owner=None, group=None)
```

- `decman.symlinks[link_name] = "target"` と文字列で書くショートハンドもある。
- `owner` / `group` は**作成される親ディレクトリ**のためのもの（シンボリックリンク自体には mode が無い）。リンク本体には `follow_symlinks=False` で chown する。
- 既に別のファイル／リンクが存在する場合は `os.unlink` してから張り直す。

### 共通

- 親ディレクトリは再帰的に自動作成される（`fs.py:11 create_missing_dirs`）→ §8 参照。
- 配置先パスの `~` は**展開されない**（`expanduser` / `expandvars` は decman のソース中に存在しない。grep 済み）。→ plan.md の FR-3（合成時に展開する）は正しい。

---

## 2. 相対パスの解決基準

**source.py があるディレクトリ。** `src/decman/app.py:158-171`:

```py
source_path = os.path.abspath(source)
source_dir  = os.path.dirname(source_path)
store["source_file"] = source_path
...
os.chdir(source_dir)
sys.path.append(".")
exec(content)
```

カレントディレクトリは `source_dir` に移され、`main()` の `finally` で元に戻るだけなので、`files` ステップの実行中もずっと `source_dir` のままである。したがって `source_file="./files/vimrc"` はリポジトリルート基準で解決される。

ただし:

- `Directory.copy_to` は内部で `os.chdir(self.source_directory)` し、`finally` で戻す（`fs.py:426-447`）。一時的なものなので外からは影響なし。
- **それでも state.json には絶対パスを出す**（plan.md FR-5 のまま）。source.py が呼ばれる cwd に依存しないほうが安全で、エラーメッセージも読みやすい。

---

## 3. 設定から外したファイルは削除されるか

**される。ファイルは削除、ディレクトリは残る。**

`src/decman/core/file_manager.py:113-128`:

```py
to_remove = [f for f in store["all_files"] if f not in all_checked_files]
...
for file in to_remove:
    os.remove(file)          # 失敗しても警告だけ
store["all_files"] = all_checked_files
```

- 判定の基準は decman 自身の Store の `all_files`。つまり**「前回 decman が作ったが今回宣言に無いもの」**が削除対象。decman が一度も作っていないファイルは消さない。
- `os.remove` のみなので**空になったディレクトリは残る**。上流ドキュメントも明言している（「decman won't remove directories as they might contain files that weren't created by decman」）。
- シンボリックリンクも `all_files` に入るので同様に削除される。
- ファイル配置に 1 つでも失敗した場合（`FSInstallationFailedError`）は**削除を一切行わず Store も更新しない**。

---

## 4. `Directory` はコピーかシンボリックリンクか / 宣言外のファイルを消すか

- **コピー。** `Directory` は `File` を使って 1 ファイルずつコピーする。シンボリックリンクではない。
  → plan.md §8 の運用ルール 3（`~/.config/...` を直接編集しない。`files/` 側を編集する）は**そのまま有効**。配置先を直接編集しても次の apply で上書きされる。
- **配置先にある「宣言外のファイル」は、decman が過去に作ったものだけ消える。** `Directory.copy_to` は source 側を walk するだけなので target 側を列挙しない。消えるかどうかは §3 の `all_files` 判定で決まる。
  - `files/hypr/a.conf` を削除して apply → 配置先の `a.conf` は消える（前回 `all_files` に入っていたから）。
  - 配置先に手で置いた `b.conf` は消えない（decman が作っていないから）。
- つまり **`Directory` は「宣言したツリーのミラー」ではなく「decman が作ったファイルの集合の管理」**。配置先を完全に宣言どおりにしたい（手置きファイルも消したい）という挙動は decman には無い。

---

## 5. パッケージの削除ロジック

pacman プラグイン（`plugins/decman-pacman/src/decman/plugins/pacman.py:92-131`）と aur プラグイン（`.../aur/__init__.py:169-224`）で対称。native と foreign を厳密に分けて扱う。

### native（pacman プラグイン）

```py
to_remove = (explicit_native | native_orphans) - pacman.packages - pacman.ignored_packages

dependants_to_keep = pacman.packages | explicit_foreign
for pkg in to_remove:
    if get_dependants(pkg) & dependants_to_keep:   # 推移的な依存元を全部たどる
        set_as_dependencies(pkg)                   # pacman -D --asdeps（削除しない）
    else:
        remove(pkg)                                # pacman -Rs
```

### foreign（aur プラグイン）

```py
to_remove = (explicit_foreign | foreign_orphans) - aur.packages - custom_package_names - aur.ignored_packages

dependants_to_keep = aur.packages | custom_package_names | explicit_native
                     | (aur.ignored_packages & explicit_foreign)
# 以降 native と同じ
```

### 読み取れる事実

1. **明示インストールだけでなく orphan も削除対象**。plan.md FR-7 の「明示的にインストールされている（`pacman -Qqe`）のに宣言にも ignore にもないもの」は**不足している**。
2. **orphan の定義が pacman より広い。** 「optional dependency としてのみ必要とされているパッケージも orphan 扱い」（上流 `docs/pacman.md` と `docs/migrate-to-v1.md` が明言）。pyalpm の `compute_requiredby()` が optdepends を含まないため。
   - pacman の CLI 相当: `pacman -Qqdt` ではなく **`pacman -Qqdtt`**（`-tt` で optional も無視）。
3. **orphan 判定は再帰的**（`_get_orphans` の `while changed` ループ、`pacman.py:279-294`）。「orphan にしか必要とされていない dep パッケージ」も orphan に畳み込まれる。`pacman -Qqdtt` 1 回では 1 段しか取れない。
4. **宣言済みパッケージの依存になっているものは削除されず `--asdeps` に降格される。** これは「削除」ではないので plan の差分表示でも別カテゴリにすべき。
5. **native / foreign の分類基準は「同期 DB に存在するか」**。`pacman -Qqen`（native explicit）/ `-Qqem`（foreign explicit）と同じ基準なので、plan.md FR-8 の import の使い分けは正しい。
6. `ignore` は「インストールもしない、削除もしない」。pacman 側には native だけ、aur 側には foreign だけを入れる必要がある（plan.md が `ignore: { pacman, aur }` に分けているのは正しい）。
7. **パッケージグループと相性が悪い**（上流 `docs/pacman.md`）。グループを `pacman -S` で入れると構成パッケージが全部 explicit になり、次の apply で全部削除候補になる。グループではなくメタパッケージを使う。

### apply は必ず `pacman -Syu` を走らせる

`pacman.py:123-125` と `aur/__init__.py:211-214`。**`dot apply` は常にシステム全体のアップグレードを伴う。** plan.md はこれに触れていないので追記した。設定ファイルだけ反映したいときは decman の `--only files` / `--skip pacman aur` が使える（§追加 D）。

---

## 6. dry-run 相当の機能

**ある。** `decman --dry-run`（別名 `--print`）。ただし `dot plan` にそのまま使うのは不向き。

| 事実 | 根拠 | 影響 |
|---|---|---|
| **root が必須**（uid != 0 なら exit 1） | `app.py:69-71` | plan で sudo が必要になる。plan.md NF-1/NF-2 の思想（plan は無害）と噛み合わない |
| `--source` を渡すと**毎回 2 回プロンプト**が出る | §追加 A | 非対話で回せない。NF-5（2 秒以内）も無理 |
| Store を保存しない（`Store.save()` が即 return） | `store.py:46-47` | dry-run では `source_file` も記憶されない |
| 出力は人間向けの整形テキスト | `core/output.py:149 print_list` | 機械可読でなくパースが脆い |
| mode / owner だけの差分は「変更なし」と報告される | `fs.py:149-158`（chmod/chown が差分判定の外） | 実 apply では直るが dry-run には出ない |
| `pacman -Syu` は走らない | `pacman.py:124` | 安全ではある |

**結論: `dot plan` は decman の dry-run を使わず、plan.md の設計どおり自前で差分計算する。** 将来 `dot plan --decman`（sudo 付きの裏取り用）を足す余地は残す。

---

## 7. 状態の保存場所（Store の実体）

- パス: **`/var/lib/decman/store.json`**。`app.py:13` に `_STORE_FILE` としてハードコードされており、**設定で変更できない**。
- 形式: JSON（`indent=2`）。Python の `set` は `{"__type__": "set", "items": [...]}` にエンコードされる（`store.py:67-86`）。
- 書き込み: 同ディレクトリの一時ファイル → `fsync` → `os.replace` でアトミック。
  **`tempfile.NamedTemporaryFile` の既定パーミッションは 0600 で、`os.replace` はそれを保つ → store.json は root しか読めない。**（ソースからの推論。実機で `stat` して確認すること）
- 保存タイミング: `main()` の `with Store(...)` の `__exit__`。**途中で失敗しても、そこまでの変更は保存される。**
- decman 本体が使うキー: `allow_running_source_without_prompt`, `source_file`, `enabled_modules`, `module_on_disable_scripts`, `all_files`
- プラグインが使うキー: `packages_for_module`, `aur_packages_for_module`, `custom_packages_for_module`, `systemd_units`, `systemd_units_for_module`, `systemd_user_units`, `systemd_user_units_for_module`
- キャッシュは別で `/var/cache/decman`（`config.cache_dir`）。`sys.pycache_prefix` もここに向けられるので、**リポジトリに `__pycache__` は作られない**（`app.py:21`）。
- v0 から上げた場合は store と cache を消す必要がある（`docs/migrate-to-v1.md`）。新規インストールなので今回は無関係。

### `.state/applied.json` との関係（plan.md FR-7 への注意）

systemd ユニットの有効化／無効化と、ファイルの削除は**どちらも decman の store を基準に判定される**。plan.md は自前の `.state/applied.json` と比べる設計だが、両者はずれうる:

- apply が途中で失敗 → decman の store は部分的に更新される。`applied.json` は（成功時のみ書くので）更新されない。
- store を手で消した／v0 から移行した。

→ Phase 3 では `applied.json` を主としつつ、**可能なら `sudo cat /var/lib/decman/store.json` を読んで突き合わせ、食い違ったら警告する**。plan で嘘をつかないために必要。

---

## 8. 必要な Python のバージョン / 親ディレクトリの自動作成

- **Python >= 3.13**。`pyproject.toml` の `requires-python = ">=3.13"`（4 つの配布物すべて）。Arch の `python` は現在 3.13 系なのでそのままでよいが、`source.py` も 3.13 前提で書ける。
- **親ディレクトリは再帰的に自動作成される。** `fs.py:11-22 create_missing_dirs`:
  - 無ければ親から順に `os.mkdir`。
  - `owner` を指定していれば作成したディレクトリも同じ uid/gid に chown する。
  - **chmod はしない** → mode は `0777 & ~umask`（root の umask 022 なら 0755）。§1 の注意を参照。
  - `dry_run` のときはディレクトリを作らない（差分判定は target を読むだけなので問題ない）。
- `File` / `Directory` / `Symlink` のいずれでも同じ関数が使われる。

---

## 9. user unit の指定方法

`enabled_user_units[username]` という**トップレベル変数ではなくなった**。systemd プラグインのインスタンス属性になっている（`plugins/decman-systemd/.../systemd.py:80`）。

```py
# source.py から直接
decman.systemd.enabled_user_units.setdefault("kakuraccho", set()).update({"syncthing.service"})

# モジュール内から（デコレータ）
from decman.plugins import systemd

@systemd.user_units
def my_user_units(self) -> dict[str, set[str]]:
    return {"kakuraccho": {"syncthing.service"}}
```

型は `dict[str, set[str]]`（ユーザー名 → ユニット名の集合）。`decman.systemd` が `None` のときは systemctl が無い環境なので、source.py 側で弾く。

実行されるコマンド（`SystemdCommands`）:

```
systemctl --user -M <user>@ enable  <units...>
systemctl --user -M <user>@ disable <units...>
systemctl --user -M <user>@ daemon-reload
```

> **訂正（2026-12-10、実測）**: ここには当初「`-M <user>@` は `systemd-machined` 経由なので、対象ユーザーの systemd --user が起動していないと失敗する」と書いていたが、**実測で否定された。** `systemd-machined` が inactive のまま、linger 無し・`/run/user/<uid>` 不在の新規ユーザーに対して `enable` / `disable` / `daemon-reload` / `list-unit-files` が**すべて rc=0** で通った。バス問い合わせが user manager をオンデマンドで起動する。
> **したがって Phase 3 のテストから user unit を外す必要はない。** 詳細は `docs/system-queries.md`。

`enable` は `check=True` なので失敗すれば CommandFailedError で apply が落ちる（`disable` と `daemon-reload` は `check=False`）という点は変わらない。

その他:

- decman は **enable / disable しかしない。start / stop はしない**（上流ドキュメント明言）。
- 判定基準は decman の store（`systemd_units` / `systemd_user_units`）。**一度も宣言していないユニットには触らない。** → plan.md FR-7 の「現在のシステムではなく applied state と比べる」は正しい。
- ユニット名のバリデーションは decman 側では一切していない。

---

## 追加で判明した重要事項

### A. `--source` を渡すと毎回 2 回プロンプトが出る（apply の設計に直撃）

`app.py:132-156`:

```py
source = store.get("source_file", None)
source_changed = False
if args.source is not None:
    source = args.source
    source_changed = True          # ← --source を渡すと必ず True
...
if source_changed or not store.get("allow_running_source_without_prompt", False):
    # 「Decman will run the file '...' as root!」の警告
    if not prompt_confirm("Proceed?", default=False): sys.exit(1)
    if prompt_confirm("Remember this choice?", default=False):
        store["allow_running_source_without_prompt"] = True
```

- `--source` を渡すと `source_changed=True` になるので、「覚えておく」に答えていても**毎回 2 回聞かれる**。
- `--source` を**省略すると** store の `source_file` が使われ、`allow_running_source_without_prompt` が立っていればプロンプトなしで走る。
- プロンプトは `input()`（`output.py:247`）なので標準入力から食わせることは可能だが、decman はこの後 pacman を PTY 上で対話的に動かすため、stdin をパイプで潰すのは危険。

**→ `dot apply` の実装方針:**

1. 初回、または state に記録した source パスが変わったときだけ `sudo decman --source <repo>/source.py` を実行し、2 つのプロンプトはユーザーに手で答えてもらう（「Remember this choice?」は y 推奨）。
2. 2 回目以降は **`sudo decman`（`--source` なし）**。
3. 「どのパスで `--source` を渡したか」は `.state/` に記録して判断する。

plan.md FR-7 の `sudo decman --source <repo>/source.py` を毎回実行する記述は修正した。

### B. source.py は `exec()` で読まれる。スコープの罠がある

`app.py:171` は `exec(content)` を**関数内のローカルスコープで**実行する。グローバルは `decman.app` モジュールのものになる。ローカル実験（Python 3.13）で確認した結果:

```
__file__ inside source = .../app_sim.py          ← source.py のパスではない！
top-level ref to STATE works: {'k': 'v'}
class/method ref FAILED: name 'STATE' is not defined
function ref FAILED:     name 'STATE' is not defined
function using imported json FAILED: name 'json' is not defined
```

つまり:

1. **`__file__` は decman の `app.py` を指す。** source.py 自身の場所を知るには `os.getcwd()` を使う（decman が source のディレクトリに chdir してから exec するため）。
2. **source.py のトップレベルで定義した名前は、同じ source.py 内の関数本体・クラス本体から見えない。** トップレベル同士（`for` ループを含む）なら `LOAD_NAME` になるので見える。
3. source.py 内で `import json` しても、関数の中からは `json` が見えない。

上流の `example/` がモジュールクラスを別ファイル（`base.py`）に置いて `from base import BaseModule` しているのは、おそらくこれが理由。

**→ FR-6 の実装方針:** `source.py` は 4 行のシムにして、実体は**隣に置いた普通の Python モジュール**に書く。decman は exec 前に cwd を source のディレクトリにし `sys.path.append(".")` しているので、素の `import` が通る。

```py
# source.py （固定。触らない）
import dot_loader
dot_loader.main()
```

`dot_loader.py` は通常の import なので `__file__` が正しく、関数もクラスも普通に書けて、`python -m pytest` で単体テストもできる。state.json は `dot_loader.py` の `__file__` 基準で解決する。

名前は stdlib や site-packages と衝突しないものにする（`dot_loader`）。`sys.pycache_prefix` が `/var/cache/decman/python/` に向いているので、リポジトリに `__pycache__` は作られない。

### C. 既定の実行順は `files` が先。fresh install で衝突する

既定は `decman.execution_order = ["files", "pacman", "aur", "systemd"]`（`src/decman/__init__.py:69`）。

**ファイル配置がパッケージインストールより先に走る。** pacman は、パッケージが持つファイルが既にファイルシステム上にあり、かつそれが `backup` 配列に無い場合、`exists in filesystem` でトランザクションを中断する。初回セットアップでは十分起こりうる。

**→ source.py では `decman.execution_order = ["pacman", "aur", "files", "systemd"]` を設定する。** 逆順の弊害（設定ファイルが無いとインストールに失敗するパッケージ）は稀。将来 config.ts から上書きできるようにする余地は残す。

### D. decman のステップは `--skip` / `--only` で絞れる

```sh
sudo decman --only files          # ファイルだけ反映（pacman -Syu を回避）
sudo decman --skip aur            # AUR をスキップ
sudo decman --params aur-force    # プラグインへの追加パラメータ
```

`dot apply --only files` のような薄いパススルーは後で足せる。v1 では実装しない。

### E. AUR ビルドは chroot。`/tmp` が tmpfs だと容量に注意

- ビルドディレクトリは既定 `/tmp/decman/build`。**`/tmp` が tmpfs なら 6 GB 以上を推奨**（上流 `docs/aur.md`）。
  → **実機は RAM 16GB で、Arch 既定の `/tmp` は tmpfs でその半分（約 8GB）。推奨値とほぼ同じでメモリも圧迫するため、`dot_loader.py` が `decman.aur.build_dir = "/var/tmp/decman/build"` を設定すると決定した（2026-12-09）。**
- `makepkg` の実行ユーザーは既定 `nobody`。GPG 鍵が必要な AUR パッケージでは `makepkg_user` と `GNUPGHOME` を設定する。
- `mkarchroot` / `arch-nspawn` / `makechrootpkg` を使う → **`devtools` 必須**。無いと aur プラグインが読み込まれず `decman.aur` が `None` になる。

### F. v1 には `Symlink` がある（plan.md に無かった機能）→ **v1 に入れると決定**

`decman.symlinks[link] = "target"` または `Symlink(target, owner=, group=)`。dotfiles 管理では「コピーではなくリンクしたい」ケースがあり、実装コストはほぼゼロ（state.json に `symlinks` を 1 本足すだけ）。

**2026-12-09 にオーナー判断で v1 採用。** plan.md の FR-1（`SymlinkSpec`）、FR-4（V-3 / V-4 の対象に追加、V-10 を新設）、FR-5、FR-6、FR-7 に反映した。設計上の注意:

- `owner` / `group` は**親ディレクトリ用**。シンボリックリンク自体に mode は無いので `permissions` は無い。
- **リンク先の存在チェックはしてはいけない。** `/etc/resolv.conf -> /run/systemd/resolve/resolv.conf` のように実行時にしか存在しないものを指すのが正当な用途（上流ドキュメントの例もこれ）。V-5（src の存在チェック）を symlink に適用しないこと。
- `decman.symlinks` の値は `str` でも `Symlink` でも受け付ける（`file_manager._install_symlinks` が `type(target) is fs.Symlink` で分岐）。`dot_loader.py` は常に `Symlink` を渡せばよい。
- リンクは `all_files` に入るので、宣言から外すと `os.remove` で消える（ファイルと同じ扱い）。

### G. `decman.extras` にユーザー・グループ・PGP 鍵の管理モジュールがある

`decman.extras.users` / `decman.extras.gpg`（上流 `docs/extras.md`）。単一ユーザーが既に存在する今回の構成では不要。AUR パッケージの GPG 検証で `builduser` を作りたくなったら使える。

### H. Module フック（`on_change` など）は v1 では使わない

decman の `Module` はサブクラスを作る前提で、`on_change`（mkinitcpio の再生成など）が書ける。これは便利だが:

- source.py に Module クラスを定義すると §B のスコープの罠を踏む（`dot_loader.py` 側に書けば回避できる）。
- `on_disable` は「生成されたスクリプトに逐語コピーされる」という強い制約がある（外部変数・外部 import 禁止、`@staticmethod` 必須）。

v1 では decman の Module を作らず、`decman.files` / `decman.pacman.packages` などのトップレベルにまとめて流し込む。TS 側の「モジュール」は出自情報として state.json に残り、`dot plan` の表示に使うだけ。`on_change` 相当（`mkinitcpio -P` など）が必要になったら v2 で `dot_loader.py` 側に生成する。

---

## plan.md に入れた修正

| 箇所 | 修正内容 |
|---|---|
| §1 方式 | decman 1.2.2 / プラグイン構成であることを明記。`source.py` + `dot_loader.py` の 2 ファイル構成に変更（§B） |
| §4 FR-1 | `mode` は decman が対応しているので型に残す（`permissions: int` に変換）。`owner` / `group` / `bin` を追加。`DirSpec` にオブジェクト形式を追加。Directory の mode は一律・ディレクトリ自体の mode は不可という制約を注記 |
| §4 FR-4 V-7 | 必須パッケージに `devtools` と `base-devel` を追加（§0, §E）。`bun` は `extra` に実在することを確認済み |
| §4 FR-4 V-8 | ユニット名の許容サフィックスに `.automount .slice .swap` を追加し、`name@instance.service` 形式を許可 |
| §4 FR-5 | `mode` を 8 進文字列で持つこと、`userUnits` を `{user: [...]}` 形式にすることを追記 |
| §4 FR-6 | Python >= 3.13。`__file__` が使えないこと、`exec` スコープの罠、`dot_loader.py` への分離、`execution_order` の上書き、プラグイン None チェック、state.json → decman API の対応表を明記 |
| §4 FR-7 plan の差分 | パッケージ削除候補の定義を decman の実ロジックに合わせて書き直し（orphan を含む / optional のみの依存も orphan / 再帰的 / `--asdeps` 降格は別カテゴリ） |
| §4 FR-7 apply | `--source` を毎回渡さない方針に変更（§A）。`pacman -Syu` が常に走ることを明記 |
| §4 FR-8 | **orphan も削除候補になるので、explicit だけを import しても plan は 0 件にならない。** orphan 一覧をコメントとして生成する方針を追記 |
| §5 NF-5 | plan は `pacman -Qi` 1 回で orphan の推移閉包まで計算する方針を注記（decman の dry-run は使わない） |
| §6 構成 | `dot_loader.py` を追加 |
| §7 Phase 0 | 完了として記録。当初の 9 項目は `<details>` に畳んだ |
| §7 Phase 2 | source.py のテストに「`decman.pacman` が None のとき明示エラー」と「notes の未確認 9 件の消化」を追加 |
| §7 Phase 3 | orphan 推移閉包のユニットテスト、2 回目以降の apply がプロンプトなしで走る確認、decman の store と `applied.json` のずれを検出して警告する項目を追加（§7） |
| §7 Phase 4 | 完了条件を「orphan を掃除したうえで削除候補 0 件」に修正 |
| §8 運用ルール | パッケージグループを使わない、`~/.ssh` のような mode 0700 ディレクトリは管理対象外、`dot apply` は `pacman -Syu` を伴う、を追加 |
| §4 FR-1 / FR-4 / FR-5 / FR-6 / FR-7 | **`symlinks` を v1 に追加**（オーナー判断）。`SymlinkSpec` 型、V-3 / V-4 の対象拡大、V-10 新設、state.json とローダーの対応、plan の差分定義 |
| §4 FR-6 | `decman.aur.build_dir = "/var/tmp/decman/build"` を設定する（オーナー判断。tmpfs の `/tmp` を避ける） |
| §4 FR-7 | plan で「配置先が読めないファイル」を「確認できない（要 sudo）」と出す。snapper の post に `--pre-number` を渡す。snap-pac が pacman 呼び出しごとにペアを作ることを明記 |
| §5 / §7 Phase 3 | `lib/system.ts` は外部コマンドを `LC_ALL=C` で呼ぶ（`pacman -Qi` などの出力がロケールで翻訳されるため） |
| §7 Phase 5 | 初回セットアップの順序（`pacman -S bun git` → clone → import → 選別 → plan → apply）を明記 |
| §9 / §10 | `decman.execution_order` と `aur.build_dir` の config.ts からの上書きを将来拡張に。§10 を「決定事項」と「残る論点」に再構成 |

---

## 実機検証（2026-12-09、Arch コンテナで実施）

systemd を PID 1 で起動した `archlinux:latest` コンテナに decman 1.2.2 を入れ、`source.py` + `dot_loader.py` のシム構成で実際に走らせた。手順は §検証環境。

| # | 確認項目 | 結果 |
|---|---|---|
| 1 | `/var/lib/decman/store.json` のパーミッション | **確認: `root:root 0600`**。非 root では読めない → `dot plan` は `applied.json` を主とし、突き合わせには sudo が必要（§7 のとおり） |
| 2 | `--source` 省略時にプロンプトが出ないか | **確認: 出ない。** stdin を `/dev/null` にしても正常完走。初回に `--source` 付きで `y` / `y` と答えると `allow_running_source_without_prompt: true` が store に入り、以降は無音（§A の方針で問題なし） |
| 4 | プラグインが `None` になる条件 | **確認: flatpak バイナリの無いコンテナで `decman.flatpak is None`**、他 3 つは非 None。`available()` によるゲートが実際に効いている |
| 5 | `create_missing_dirs` が作るディレクトリの mode | **要注意。umask 依存で、観測値は `0777`**（systemd 配下の umask が `0000` だったため）。decman は chmod しないので、`~/.config` のような中間ディレクトリが world-writable になりうる。**`dot apply` は decman を呼ぶ前に `umask 022` を設定すること。** `/var/lib/decman` 自体も同じ理由で `0777` になっていた |
| 6 | `execution_order` の上書き | **確認: `["pacman","aur","files","systemd"]` で正常動作** |
| — | ファイル配置の owner / mode | **確認。** `owner="tester", permissions=0o600` → `tester:tester 600`。親ディレクトリは再帰的に作られ、owner も伝播する |
| — | 宣言から外したファイルの削除 | **確認。** state から外すと配置先のファイルが消え、`store["all_files"]` が更新される。ユニットも同様に `disable` される |
| — | `version` 不一致 | **確認。** `SourceError` が送出され `[DECMAN] ERROR: Error raised manually in the source: ...` で **rc=1**。FR-6 と Phase 2 の完了条件を実機で満たした |
| — | シム構成（§B） | **確認。** `dot_loader.py` 側では `__file__ == "/cfg/dot_loader.py"` と正しく、cwd は source のディレクトリ（`/cfg`）だった |

### 残件の消化状況（2026-12-10 の追加検証）

`docs/system-queries.md` の検証で以下が解決した。

| # | 結果 |
|---|---|
| 3 | **解決。** `decman --dry-run` を非 root で実行すると **rc=1**、メッセージは **stdout** に出る（stderr は空）: `[DECMAN] ERROR: Not running as root. Please run decman as root.`。`--dry-run` / `--source` / `--no-color` の有無で変わらない |
| 7 | **解決。しかも §9 の記述が誤りだった**（上の訂正を参照）。machined も linger も不要で user unit は動く |
| 8 | **解決。plan FR-7 の 3 段アルゴリズムは decman 1.2.2 と完全一致**（差分 0 件）。`pacman -Qqdtt` は decman の orphan に届かない（再帰分が抜ける）ことも実測で確認 |

**引き続き未確認:**

9. パッケージグループを入れた状態で plan の削除候補がどう出るか。
   - **半分は解決した。** グループ名は `-Qqn` / `-Qqen` に現れないので、宣言したグループは plan のインストール候補から永久に消えない（`docs/system-queries.md` §2.1.1）。
   - 未測定なのは「`pacman -S base-devel` でメンバーが explicit になった状態で、削除候補にどう出るか」。メンバーは宣言に無いので削除候補に並ぶはずだが、実測していない。
10. `pacman` / `aur` ステップを含めた apply の通し。
    - 統合テストは `--only files systemd` に絞っている。pacman ステップを回すと**コンテナ内の宣言外パッケージ（python や decman 自身を含む）が全部削除される**ため。
    - **コンテナで原理的に不可なのではなく、専用の state が必要**という状態。コンテナの実際のパッケージ構成を宣言に写した state（あるいは `dot import` の出力をそのまま使う構成）を用意すれば実施できる。
11. snapper の pre / post が `--pre-number` でペアになること。**btrfs が必要なので再インストール後の実機で行う**（コンテナでは不可）。

### 統合テストで検証済みの範囲（2026-12-10）

`tests/container/run-integration.sh` が **43 件の検査**を hard assert で通している（コンテナを作り直して 3 回連続で同一結果）。実装のバグは 0 件だった。

- Phase 2: `sudo decman --source` の通し、version 不一致（`SourceError` + 実際の値 + exit 1 + 何も配置されない）、**`mkarchroot` を PATH から隠して `decman.aur is None` を本物の decman で再現**（戻すと復活することも確認）
- Phase 3: apply の通しと `applied.json` 更新、owner の伝播、mode 0640、symlink（リンク先が存在しなくても張る）、**umask 022 が効いて `~/.config` が 0755**、確認で `n` と答えたときに何も変わらないこと（TTY 無しの経路も別途）、snapper 不在時の警告、2 回目以降に `--source` を渡さずプロンプトが出ないこと、store と `applied.json` のずれの警告、systemd の enable / disable（**user ユニットが linger なしで通る**）、apply 後の plan に files / units の差分が残らない冪等性
- Phase 4: import → orphan 掃除 → 削除候補 0 件（`pacman -Qqdtt` も空）、掃除前は 0 件でないこと、**再帰的 orphan（`fortune-mod` → `recode`）が候補に出ること**、残った候補に explicit が 1 つも無いこと（import の取りこぼし検出）

### 追加で判明した注意点（README 候補）

**`-Qqn` / `-Qqm` の native / foreign 判定は「パッケージ名が同期 DB にあるか」だけで決まる。** どこから入れたかは関係ない。手元ビルドのパッケージを `pacman -U` で入れても、**その名前がリポジトリにあれば native 扱い**になる（`sl` で実測）。

→ AUR 版を本家と同じ名前でビルドして入れると native と判定されるので、`aur` ではなく **`pacman` モジュールに書かないと毎回削除候補になる**。逆に `foo-git` のような別名なら `provides=foo` でも foreign。

### 検証環境

このリポジトリを書いているマシンは NixOS で pacman も decman も無いが、**Docker で完結できる**ことを確認した。

```sh
# systemd を PID 1 で起動した Arch コンテナ（daemon-reload を通すために必須）
docker run -d --name dottest --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock \
  archlinux:latest /usr/lib/systemd/systemd

# decman のインストール（AUR / makepkg を経由せず PKGBUILD と同じことをする。こちらが速い）
pacman -Sy --noconfirm --needed python python-build python-installer python-wheel \
  python-setuptools pyalpm python-requests devtools git less
python -m build --wheel --no-isolation .                       # 本体
python -m build --wheel --no-isolation plugins/decman-pacman   # 以下プラグイン
python -m build --wheel --no-isolation plugins/decman-systemd
python -m build --wheel --no-isolation plugins/decman-flatpak
python -m installer dist/*.whl plugins/*/dist/*.whl
```

**systemd なしの素のコンテナでは apply が失敗する。** `systemctl enable` / `disable` はファイル操作なので PID 1 無しでも rc=0 で通る（シンボリックリンクも作られる）が、**`systemctl daemon-reload` が rc=1 で落ちる**。decman の systemd プラグインはこれを `check=True` で呼ぶため `apply` が `False` を返して全体が失敗する。上記の `--privileged --cgroupns=host` 構成なら rc=0 になる。

snapper は btrfs が要るのでコンテナでは試せない。Phase 3 の「snapper が無ければ飛ばして警告」をそのまま検証対象にする（統合テストは snapper を**インストールしない**ことでこの条件を作っている）。

### コンテナで統合テストを書くときの落とし穴【実測】

`tests/container/run-integration.sh` を書く過程で踏んだもの。再現手順つきで残す。

1. **`docker cp` の宛先に `/tmp` を使ってはいけない。** systemd を PID 1 で起動すると `tmp.mount` が `/tmp` に tmpfs をかぶせる。`docker cp` はその**下**に書き込むため、コンテナ内からは見えない（`cp` 直後の `ls` が `No such file`）。持ち込みは `/fixture` や `/usr/local/bin` のような tmpfs でないパスへ。
2. **`dot apply` の確認プロンプトに答えるには pty を割り当てたうえで「1 行ずつ」答える必要がある。** `script -qec` で pty を用意するだけでは足りない。`printf 'y\ny\ny\n' | script -qec ...` だと、plan の計算に数秒かかる間に 3 行が端末バッファに溜まり、**最初の読み手（`dot` の `confirm()`）が 1 チャンクで全部受け取る**。答えが `"y\ny\ny"` になって `y` と一致せず中止し、decman にも答えが届かない。
   - 最小再現: 即座に読むと `CHUNK "y\n"`、2 秒待ってから読むと `CHUNK "y\ny\ny\n"`。
   - 対策として `tests/container/pty-expect.py`（expect 相当の pty ドライバ）を置いた。プロンプトが出てから 1 行ずつ答える。実測値と最小再現はそのファイルの冒頭にある。
3. **decman の確認プロンプトの正確な文面**（`src/decman/core/output.py:247`。メッセージが**末尾**に来る書式なので expect のパターンに注意）:
   ```
   [DECMAN] PROMPT (y/N): Proceed?
   [DECMAN] PROMPT (y/N): Remember this choice?
   ```
4. **リポジトリの `units` はコンテナに入っていないパッケージのもの**（`NetworkManager.service` など）。decman の `systemctl enable` は `check=True` なので、存在しないユニットで apply が落ちる。systemd ステップの検証は専用の fixture 構成をコンテナ内に置いて行う。
5. **docker は `/etc/resolv.conf` を bind mount する。** decman が symlink を張ろうとすると `os.unlink` が EBUSY で失敗する。bind mount を外せば通るが、外すと名前解決が死ぬので**ネットワークが必要な処理は全部 apply より前に済ませる**。

### `confirm()` の既知の挙動【実測】

`lib/output.ts` の `confirm()` は `Bun.stdin.stream()` の 1 チャンクを丸ごと答えとして扱う。端末から複数行がまとめて届くと `"y\ny\ny"` という答えになり `y` と一致せず**中止する**。

人が 1 行打つ運用では問題にならず、しかも**安全側（中止）に倒れる**ので NF-1 的には正しい。ただし副作用として「後続の decman に渡すはずだった入力まで食べて捨てる」ので、自動化するときは上記 2 の方法を使うこと。
