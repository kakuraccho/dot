"""state.json を読んで decman の API に流し込むローダー。

- 固定のコード。設定は書かない。state.json（`dot build` の生成物）がすべて。
- 標準ライブラリだけを使う。外部プロセスは起動しない（`shutil.which` は OK）。
- Python >= 3.13 前提（decman の requires-python）。
- decman の `Module` は作らない。トップレベルの `decman.files` /
  `decman.pacman.packages` などへまとめて流し込むだけ（docs/decman-notes.md §H）。

このファイルは `source.py` から普通に import される。つまり `__file__` が正しく
使えるので、state.json は「このファイルと同じディレクトリ」から読む。
（`source.py` 側では `__file__` が decman の app.py を指すため使えない。§B）

decman は `main()` の中でだけ import する。こうしておくと decman が入っていない
マシンでもこのモジュールを import してテストできる（テストは decman のスタブを
`apply_state()` に渡す）。
"""

from __future__ import annotations

import json
import os
import shutil
from typing import Any

#: 対応する state.json のスキーマバージョン（lib/types.ts の STATE_VERSION）。
STATE_VERSION = 1

#: プラグイン名 → それが要求するコマンド（docs/decman-notes.md §0）。
#: 1 つでも欠けると `available()` が偽になり `decman.<name>` が None になる。
PLUGIN_COMMANDS: dict[str, tuple[str, ...]] = {
    "pacman": ("pacman",),
    "aur": ("pacman", "git", "mkarchroot"),
    "systemd": ("systemctl",),
}

#: コマンド → それを提供する pacman パッケージ（エラーメッセージ用）。
_COMMAND_PACKAGES: dict[str, str] = {
    "pacman": "pacman",
    "git": "git",
    "mkarchroot": "devtools",
    "systemctl": "systemd",
}


# ---------------------------------------------------------------------------
# state.json の読み込み
# ---------------------------------------------------------------------------


def default_state_path() -> str:
    """このファイルと同じディレクトリの state.json の絶対パス。"""
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "state.json")


def load_state(path: str) -> dict[str, Any]:
    """state.json を読んで dict を返す。検証はしない（`check_version` が担当）。"""
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


# ---------------------------------------------------------------------------
# 検証
# ---------------------------------------------------------------------------


def check_version(decman_module: Any, state: dict[str, Any]) -> None:
    """スキーマバージョンが一致しなければ `decman.SourceError` を投げる。"""
    actual = state.get("version")
    if actual != STATE_VERSION:
        raise decman_module.SourceError(
            "state.json のスキーマバージョンが一致しません"
            f"（期待: {STATE_VERSION!r}、実際: {actual!r}）。"
            "dot_loader.py と state.json の組み合わせが古いか新しすぎます。"
            "リポジトリのルートで `dot build` を実行し直し、"
            "state.json を作り直してください。"
        )


def missing_commands(commands: tuple[str, ...]) -> list[str]:
    """`commands` のうち PATH に見つからないものを返す。"""
    return [command for command in commands if shutil.which(command) is None]


def check_plugins(decman_module: Any) -> None:
    """pacman / aur / systemd プラグインが揃っているか確認する。

    対応コマンドが無い環境では `decman.<plugin>` が None になり、そのカテゴリが
    黙って一切管理されなくなる（docs/decman-notes.md §0）。黙って通さず
    `decman.SourceError` で落とす。
    """
    unavailable = [
        name
        for name in ("pacman", "aur", "systemd")
        if getattr(decman_module, name, None) is None
    ]
    if not unavailable:
        return

    lines = [
        "decman のプラグインが利用できません: " + ", ".join(unavailable) + "。",
        "対応コマンドが PATH に無いとプラグインは読み込まれず、"
        "そのカテゴリがまったく管理されません。",
    ]
    for name in unavailable:
        commands = PLUGIN_COMMANDS[name]
        required = " / ".join(
            _describe_command(command) for command in commands
        )
        lines.append(f"  - decman.{name} is None: 必要なコマンド {required}")
        missing = missing_commands(commands)
        if missing:
            found = ", ".join(_describe_command(command) for command in missing)
            lines.append(f"    PATH に見つからないコマンド: {found}")
        else:
            lines.append(
                "    コマンドはすべて PATH にあります。"
                "decman のプラグイン（AUR の decman パッケージ）が"
                "正しくインストールされているか確認してください。"
            )
    raise decman_module.SourceError("\n".join(lines))


def _describe_command(command: str) -> str:
    package = _COMMAND_PACKAGES.get(command)
    if package is None or package == command:
        return command
    return f"{command}（{package}）"


# ---------------------------------------------------------------------------
# decman の引数の組み立て
#
# 共通の約束: state のエントリに **キーが無いオプションは引数を渡さない**。
# decman 側の既定（permissions=0o644、owner/group=None → root:root）に任せる。
# ---------------------------------------------------------------------------


def _mode_to_permissions(mode: str) -> int:
    """`"0644"` のような 8 進文字列を int にする（JSON に 8 進リテラルが無い）。"""
    return int(mode, 8)


def _common_kwargs(entry: dict[str, Any], bin_key: str) -> dict[str, Any]:
    """mode / owner / group / bin を decman の引数名に変換する。

    `bin_key` は File なら `"bin_file"`、Directory なら `"bin_files"`（引数名が違う）。
    """
    kwargs: dict[str, Any] = {}
    if "mode" in entry:
        kwargs["permissions"] = _mode_to_permissions(entry["mode"])
    if "owner" in entry:
        kwargs["owner"] = entry["owner"]
    if "group" in entry:
        kwargs["group"] = entry["group"]
    if "bin" in entry:
        kwargs[bin_key] = entry["bin"]
    return kwargs


def file_kwargs(entry: dict[str, Any]) -> dict[str, Any]:
    """state の files エントリ → `decman.File` の引数。

    `source_file` と `content` は decman では排他（両方渡すと `ValueError`）。
    ここでは state にあるほうだけを渡し、**排他の判定は decman に任せる**。
    不正な state.json を黙って通さないため、どちらかに寄せたりはしない。
    """
    kwargs = _common_kwargs(entry, "bin_file")
    if "src" in entry:
        kwargs["source_file"] = entry["src"]
    if "content" in entry:
        kwargs["content"] = entry["content"]
    return kwargs


def dir_kwargs(entry: dict[str, Any]) -> dict[str, Any]:
    """state の dirs エントリ → `decman.Directory` の引数。"""
    kwargs = _common_kwargs(entry, "bin_files")
    kwargs["source_directory"] = entry["src"]
    return kwargs


def symlink_kwargs(entry: dict[str, Any]) -> dict[str, Any]:
    """state の symlinks エントリ → `decman.Symlink` のキーワード引数。

    `target` は位置引数で渡すのでここには入れない。symlink に mode は無いので
    `permissions` も無い（owner / group は親ディレクトリ用。§F）。
    """
    kwargs: dict[str, Any] = {}
    if "owner" in entry:
        kwargs["owner"] = entry["owner"]
    if "group" in entry:
        kwargs["group"] = entry["group"]
    return kwargs


# ---------------------------------------------------------------------------
# 流し込み
# ---------------------------------------------------------------------------


def apply_decman_settings(decman_module: Any, state: dict[str, Any]) -> None:
    """`execution_order` と `aur.build_dir` を state の値で上書きする。

    どちらも既定のままだと問題がある（docs/decman-notes.md §C / §E）ので、
    state に無ければ黙って既定に落とさずエラーにする。
    """
    settings = state.get("decman") or {}

    order = settings.get("executionOrder")
    if not order:
        raise decman_module.SourceError(
            "state.json に decman.executionOrder がありません。"
            "decman 既定（files が pacman より先）だと pacman が"
            "'exists in filesystem' でトランザクションを中断しうるため、"
            "既定には落としません。`dot build` を実行し直してください。"
        )
    decman_module.execution_order = list(order)

    build_dir = settings.get("aurBuildDir")
    if not build_dir:
        raise decman_module.SourceError(
            "state.json に decman.aurBuildDir がありません。"
            "decman 既定の /tmp/decman/build は tmpfs 上にあり RAM を圧迫するため、"
            "既定には落としません。`dot build` を実行し直してください。"
        )
    decman_module.aur.build_dir = build_dir


def apply_packages(decman_module: Any, state: dict[str, Any]) -> None:
    """パッケージと ignore を流し込む。set への再代入はしない（§0 の慣例）。"""
    ignore = state.get("ignore") or {}
    decman_module.pacman.packages |= set(state.get("pacman") or [])
    decman_module.aur.packages |= set(state.get("aur") or [])
    decman_module.pacman.ignored_packages |= set(ignore.get("pacman") or [])
    decman_module.aur.ignored_packages |= set(ignore.get("aur") or [])


def apply_units(decman_module: Any, state: dict[str, Any]) -> None:
    """system / user の systemd ユニットを流し込む（enable のみ。start はしない）。"""
    decman_module.systemd.enabled_units |= set(state.get("units") or [])
    for user, units in (state.get("userUnits") or {}).items():
        decman_module.systemd.enabled_user_units.setdefault(user, set()).update(units)


def apply_filesystem(decman_module: Any, state: dict[str, Any]) -> None:
    """files / dirs / symlinks を流し込む。配置先はすでに絶対パスなので加工しない。"""
    for target, entry in (state.get("files") or {}).items():
        decman_module.files[target] = decman_module.File(**file_kwargs(entry))

    for target, entry in (state.get("dirs") or {}).items():
        decman_module.directories[target] = decman_module.Directory(
            **dir_kwargs(entry)
        )

    for link, entry in (state.get("symlinks") or {}).items():
        # リンク先は state の値をそのまま渡す。存在チェックもしない（§F / V-10）。
        decman_module.symlinks[link] = decman_module.Symlink(
            entry["target"], **symlink_kwargs(entry)
        )


def apply_state(decman_module: Any, state: dict[str, Any]) -> None:
    """検証してから state の中身を decman に流し込む。

    `decman_module` を引数で受けるのは、decman が入っていない環境でも
    スタブを渡してテストできるようにするため。
    """
    check_version(decman_module, state)
    check_plugins(decman_module)
    apply_decman_settings(decman_module, state)
    apply_packages(decman_module, state)
    apply_units(decman_module, state)
    apply_filesystem(decman_module, state)


def main(state_path: str | None = None) -> None:
    """source.py から呼ばれるエントリポイント。

    `state_path` はテスト用。decman から呼ばれるときは常に省略され、
    このファイルの隣の state.json を読む。
    """
    import decman

    path = state_path or default_state_path()
    try:
        state = load_state(path)
    except FileNotFoundError as error:
        raise decman.SourceError(
            f"state.json が見つかりません: {path}。"
            "リポジトリのルートで `dot build` を実行してから apply してください。"
        ) from error
    except json.JSONDecodeError as error:
        raise decman.SourceError(
            f"state.json を JSON として読めません: {path}（{error}）。"
            "手で編集した場合は `dot build` で作り直してください。"
        ) from error

    apply_state(decman, state)
