"""dot_loader.py のテスト。

このマシンには decman も pacman も入っていないので、decman の**スタブ**を作って
`apply_state()` に渡す。実行:

    python3 -m unittest discover -s tests -p 'test_*.py' -v

スタブは本物の decman 1.2.2 の署名（docs/decman-notes.md §1）を模していて、

- `File` は `source_file` と `content` の排他を `ValueError` で再現する
- 3 クラスとも**本物に無いキーワード引数を `TypeError` で弾く**
  （`bin` → `bin_file` / `bin_files`、`mode` → `permissions` の取り違えを検出するため）
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
_REPO_ROOT = os.path.dirname(_TESTS_DIR)
_FIXTURES = os.path.join(_TESTS_DIR, "fixtures", "loader")

if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

import dot_loader  # noqa: E402  （sys.path を足したあとに import する必要がある）


# ---------------------------------------------------------------------------
# decman のスタブ
# ---------------------------------------------------------------------------


class StubSourceError(Exception):
    """`decman.SourceError` の代役。"""


def _check_kwargs(class_name: str, allowed: set[str], kwargs: dict) -> None:
    unexpected = sorted(set(kwargs) - allowed)
    if unexpected:
        raise TypeError(
            f"{class_name}() got unexpected keyword argument(s): "
            + ", ".join(unexpected)
        )


class StubFile:
    """`decman.File(source_file=None, content=None, bin_file=False,
    encoding="utf-8", owner=None, group=None, permissions=0o644)` の代役。"""

    ALLOWED = {
        "source_file",
        "content",
        "bin_file",
        "encoding",
        "owner",
        "group",
        "permissions",
    }

    def __init__(self, **kwargs):
        _check_kwargs("File", self.ALLOWED, kwargs)
        self.kwargs = dict(kwargs)
        source_file = kwargs.get("source_file")
        content = kwargs.get("content")
        # 本物と同じ排他（docs/decman-notes.md §1）。
        if source_file is not None and content is not None:
            raise ValueError("Both source_file and content were given.")
        if source_file is None and content is None:
            raise ValueError("Either source_file or content is required.")


class StubDirectory:
    """`decman.Directory(source_directory, bin_files=False, encoding="utf-8",
    owner=None, group=None, permissions=0o644)` の代役。"""

    ALLOWED = {
        "source_directory",
        "bin_files",
        "encoding",
        "owner",
        "group",
        "permissions",
    }

    def __init__(self, *args, **kwargs):
        _check_kwargs("Directory", self.ALLOWED, kwargs)
        self.args = args
        self.kwargs = dict(kwargs)
        if not args and "source_directory" not in kwargs:
            raise TypeError("Directory() missing required argument: source_directory")


class StubSymlink:
    """`decman.Symlink(target, owner=None, group=None)` の代役。"""

    ALLOWED = {"owner", "group"}

    def __init__(self, target, **kwargs):
        _check_kwargs("Symlink", self.ALLOWED, kwargs)
        self.target = target
        self.kwargs = dict(kwargs)


class StubPlugin:
    """pacman / aur / systemd プラグイン風オブジェクト。"""

    def __init__(self, name: str):
        self.name = name
        self.packages: set[str] = set()
        self.ignored_packages: set[str] = set()
        self.enabled_units: set[str] = set()
        self.enabled_user_units: dict[str, set[str]] = {}
        self.build_dir: str | None = None


class StubDecman:
    """`decman` モジュール風オブジェクト。"""

    def __init__(self):
        self.File = StubFile
        self.Directory = StubDirectory
        self.Symlink = StubSymlink
        self.SourceError = StubSourceError
        self.pacman = StubPlugin("pacman")
        self.aur = StubPlugin("aur")
        self.systemd = StubPlugin("systemd")
        self.files: dict = {}
        self.directories: dict = {}
        self.symlinks: dict = {}
        # decman 1.2.2 の既定値（files が先）。上書きされることを確かめるため。
        self.execution_order = ["files", "pacman", "aur", "systemd"]


def fixture_path(name: str) -> str:
    return os.path.join(_FIXTURES, name)


def load_fixture(name: str) -> dict:
    return dot_loader.load_state(fixture_path(name))


# ---------------------------------------------------------------------------
# 正常系
# ---------------------------------------------------------------------------


class TestApplyValidState(unittest.TestCase):
    def setUp(self):
        self.decman = StubDecman()
        self.state = load_fixture("state_valid.json")
        dot_loader.apply_state(self.decman, self.state)

    def test_packages(self):
        self.assertEqual(self.decman.pacman.packages, {"base", "git", "vim"})
        self.assertEqual(self.decman.aur.packages, {"decman"})

    def test_ignored_packages(self):
        self.assertEqual(self.decman.pacman.ignored_packages, {"rustup"})
        self.assertEqual(self.decman.aur.ignored_packages, {"paru"})

    def test_units(self):
        self.assertEqual(
            self.decman.systemd.enabled_units,
            {"NetworkManager.service", "sshd.socket"},
        )

    def test_user_units(self):
        self.assertEqual(
            self.decman.systemd.enabled_user_units,
            {"tester": {"syncthing.service"}},
        )

    def test_execution_order(self):
        # 既定（files 先行）から state の値に上書きされていること。
        self.assertEqual(
            self.decman.execution_order, ["pacman", "aur", "files", "systemd"]
        )

    def test_aur_build_dir(self):
        self.assertEqual(self.decman.aur.build_dir, "/var/tmp/decman/build")

    def test_file_targets_are_not_rewritten(self):
        self.assertEqual(
            sorted(self.decman.files),
            [
                "/etc/secret.conf",
                "/etc/vimrc",
                "/home/tester/.config/hypr/hyprland.conf",
                "/usr/local/bin/helper",
            ],
        )

    def test_file_with_src_only_passes_nothing_else(self):
        # mode / owner / group / bin が state に無いので引数も渡さない
        # （decman の既定 0o644 / root:root に任せる）。
        self.assertEqual(
            self.decman.files["/etc/vimrc"].kwargs,
            {"source_file": "/repo/files/etc/vimrc"},
        )

    def test_mode_is_converted_from_octal_string(self):
        kwargs = self.decman.files["/etc/secret.conf"].kwargs
        self.assertEqual(kwargs["permissions"], 0o600)
        self.assertEqual(kwargs["permissions"], 384)
        self.assertEqual(kwargs["owner"], "root")
        self.assertEqual(kwargs["group"], "wheel")
        self.assertNotIn("mode", kwargs)

    def test_content_entry(self):
        kwargs = self.decman.files["/home/tester/.config/hypr/hyprland.conf"].kwargs
        self.assertEqual(kwargs, {"content": "monitor=,preferred,auto,1\n", "owner": "tester"})
        self.assertNotIn("source_file", kwargs)

    def test_bin_uses_bin_file_for_files(self):
        kwargs = self.decman.files["/usr/local/bin/helper"].kwargs
        self.assertEqual(kwargs["bin_file"], True)
        self.assertEqual(kwargs["permissions"], 0o755)
        self.assertNotIn("bin", kwargs)
        self.assertNotIn("bin_files", kwargs)

    def test_dir_uses_source_directory_and_bin_files(self):
        entry = self.decman.directories["/home/tester/.config/waybar"]
        self.assertEqual(entry.args, ())
        self.assertEqual(
            entry.kwargs,
            {
                "source_directory": "/repo/files/desktop/waybar",
                "permissions": 0o640,
                "owner": "tester",
                "group": "tester",
                "bin_files": False,
            },
        )
        self.assertNotIn("bin_file", entry.kwargs)

    def test_dir_with_src_only(self):
        entry = self.decman.directories["/etc/pacman.d/hooks"]
        self.assertEqual(
            entry.kwargs, {"source_directory": "/repo/files/etc/pacman-hooks"}
        )

    def test_symlink_target_is_positional_and_untouched(self):
        link = self.decman.symlinks["/etc/resolv.conf"]
        self.assertIsInstance(link, StubSymlink)
        # リンク先は加工しない（`/run/...` は実行時にしか存在しない。§F / V-10）。
        self.assertEqual(link.target, "/run/systemd/resolve/resolv.conf")
        self.assertEqual(link.kwargs, {})

    def test_symlink_owner_and_group(self):
        link = self.decman.symlinks["/home/tester/.vimrc"]
        self.assertEqual(link.target, "/etc/vimrc")
        self.assertEqual(link.kwargs, {"owner": "tester", "group": "tester"})
        # symlink に mode は無い。
        self.assertNotIn("permissions", link.kwargs)

    def test_no_decman_module_is_created(self):
        # v1 では decman.Module を作らない（notes §H）。
        self.assertFalse(hasattr(self.decman, "modules"))


class TestSetsAreMergedNotReassigned(unittest.TestCase):
    """既にある集合・dict を潰さずに `|=` / `update` で足すこと（§0 の慣例）。"""

    def test_existing_values_are_kept(self):
        decman = StubDecman()
        decman.pacman.packages |= {"preexisting"}
        decman.aur.ignored_packages |= {"preexisting-aur"}
        decman.systemd.enabled_units |= {"preexisting.service"}
        decman.systemd.enabled_user_units["tester"] = {"preexisting-user.service"}
        decman.systemd.enabled_user_units["other"] = {"other.service"}

        dot_loader.apply_state(decman, load_fixture("state_valid.json"))

        self.assertIn("preexisting", decman.pacman.packages)
        self.assertIn("preexisting-aur", decman.aur.ignored_packages)
        self.assertIn("preexisting.service", decman.systemd.enabled_units)
        self.assertEqual(
            decman.systemd.enabled_user_units["tester"],
            {"preexisting-user.service", "syncthing.service"},
        )
        self.assertEqual(decman.systemd.enabled_user_units["other"], {"other.service"})


# ---------------------------------------------------------------------------
# 異常系
# ---------------------------------------------------------------------------


class TestVersionCheck(unittest.TestCase):
    def test_mismatched_version_raises_source_error(self):
        decman = StubDecman()
        state = load_fixture("state_bad_version.json")
        with self.assertRaises(StubSourceError) as ctx:
            dot_loader.apply_state(decman, state)
        message = str(ctx.exception)
        self.assertIn("1", message)  # 期待値
        self.assertIn("2", message)  # 実際の値
        self.assertIn("dot build", message)

    def test_missing_version_raises_source_error(self):
        decman = StubDecman()
        state = load_fixture("state_valid.json")
        del state["version"]
        with self.assertRaises(StubSourceError):
            dot_loader.apply_state(decman, state)

    def test_nothing_is_applied_when_version_is_wrong(self):
        decman = StubDecman()
        state = load_fixture("state_valid.json")
        state["version"] = 99
        with self.assertRaises(StubSourceError):
            dot_loader.apply_state(decman, state)
        self.assertEqual(decman.pacman.packages, set())
        self.assertEqual(decman.files, {})
        self.assertEqual(decman.execution_order, ["files", "pacman", "aur", "systemd"])


class TestFileSourceExclusivity(unittest.TestCase):
    def test_src_and_content_together_raises_value_error(self):
        decman = StubDecman()
        state = load_fixture("state_src_and_content.json")
        with self.assertRaises(ValueError):
            dot_loader.apply_state(decman, state)

    def test_neither_src_nor_content_raises_value_error(self):
        decman = StubDecman()
        state = load_fixture("state_valid.json")
        state["files"] = {"/etc/empty.conf": {"mode": "0644"}}
        with self.assertRaises(ValueError):
            dot_loader.apply_state(decman, state)


class TestPluginChecks(unittest.TestCase):
    def test_pacman_none(self):
        decman = StubDecman()
        decman.pacman = None
        with self.assertRaises(StubSourceError) as ctx:
            dot_loader.apply_state(decman, load_fixture("state_valid.json"))
        message = str(ctx.exception)
        self.assertIn("decman.pacman", message)
        self.assertIn("pacman", message)

    def test_aur_none_mentions_devtools(self):
        decman = StubDecman()
        decman.aur = None
        with self.assertRaises(StubSourceError) as ctx:
            dot_loader.apply_state(decman, load_fixture("state_valid.json"))
        message = str(ctx.exception)
        self.assertIn("decman.aur", message)
        for command in ("pacman", "git", "mkarchroot"):
            self.assertIn(command, message)
        self.assertIn("devtools", message)

    def test_systemd_none_mentions_systemctl(self):
        decman = StubDecman()
        decman.systemd = None
        with self.assertRaises(StubSourceError) as ctx:
            dot_loader.apply_state(decman, load_fixture("state_valid.json"))
        message = str(ctx.exception)
        self.assertIn("decman.systemd", message)
        self.assertIn("systemctl", message)

    def test_all_plugins_none_are_listed_together(self):
        decman = StubDecman()
        decman.pacman = None
        decman.aur = None
        decman.systemd = None
        with self.assertRaises(StubSourceError) as ctx:
            dot_loader.apply_state(decman, load_fixture("state_valid.json"))
        message = str(ctx.exception)
        for name in ("decman.pacman", "decman.aur", "decman.systemd"):
            self.assertIn(name, message)

    def test_missing_attribute_is_treated_as_none(self):
        decman = StubDecman()
        del decman.systemd
        with self.assertRaises(StubSourceError):
            dot_loader.apply_state(decman, load_fixture("state_valid.json"))

    def test_all_plugins_present_passes(self):
        dot_loader.check_plugins(StubDecman())  # 例外が出なければよい

    def test_missing_commands_uses_path(self):
        self.assertEqual(
            dot_loader.missing_commands(("sh", "dot-no-such-command-xyz")),
            ["dot-no-such-command-xyz"],
        )


class TestDecmanSettings(unittest.TestCase):
    def test_missing_execution_order_raises_source_error(self):
        decman = StubDecman()
        state = load_fixture("state_valid.json")
        del state["decman"]["executionOrder"]
        with self.assertRaises(StubSourceError) as ctx:
            dot_loader.apply_state(decman, state)
        self.assertIn("executionOrder", str(ctx.exception))

    def test_missing_aur_build_dir_raises_source_error(self):
        decman = StubDecman()
        state = load_fixture("state_valid.json")
        del state["decman"]["aurBuildDir"]
        with self.assertRaises(StubSourceError) as ctx:
            dot_loader.apply_state(decman, state)
        self.assertIn("aurBuildDir", str(ctx.exception))


# ---------------------------------------------------------------------------
# state.json の場所と main()
# ---------------------------------------------------------------------------


class TestStatePath(unittest.TestCase):
    def test_default_state_path_is_next_to_dot_loader(self):
        self.assertEqual(
            dot_loader.default_state_path(),
            os.path.join(os.path.dirname(os.path.abspath(dot_loader.__file__)),
                         "state.json"),
        )

    def test_default_state_path_is_absolute(self):
        self.assertTrue(os.path.isabs(dot_loader.default_state_path()))

    def test_load_state_reads_json(self):
        state = load_fixture("state_valid.json")
        self.assertEqual(state["version"], 1)
        self.assertEqual(state["host"]["user"], "tester")


class TestMain(unittest.TestCase):
    """`main()` は中で `import decman` するので、スタブを sys.modules に挿す。"""

    def setUp(self):
        self.decman = StubDecman()
        self.addCleanup(self._restore_decman, sys.modules.get("decman", None))
        sys.modules["decman"] = self.decman

    @staticmethod
    def _restore_decman(previous):
        if previous is None:
            sys.modules.pop("decman", None)
        else:
            sys.modules["decman"] = previous

    def test_main_applies_state_from_given_path(self):
        dot_loader.main(fixture_path("state_valid.json"))
        self.assertEqual(self.decman.pacman.packages, {"base", "git", "vim"})
        self.assertEqual(
            self.decman.execution_order, ["pacman", "aur", "files", "systemd"]
        )

    def test_missing_state_file_raises_source_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = os.path.join(tmp, "state.json")
            with self.assertRaises(StubSourceError) as ctx:
                dot_loader.main(missing)
        message = str(ctx.exception)
        self.assertIn("state.json", message)
        self.assertIn("dot build", message)

    def test_broken_json_raises_source_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            broken = os.path.join(tmp, "state.json")
            with open(broken, "w", encoding="utf-8") as handle:
                handle.write("{ not json")
            with self.assertRaises(StubSourceError) as ctx:
                dot_loader.main(broken)
        self.assertIn("dot build", str(ctx.exception))


class TestFixturesMatchSchema(unittest.TestCase):
    """fixture が lib/types.ts の STATE_VERSION と食い違っていないことの保険。"""

    def test_state_version_constant(self):
        self.assertEqual(dot_loader.STATE_VERSION, 1)

    def test_valid_fixture_has_every_top_level_key(self):
        state = load_fixture("state_valid.json")
        expected = {
            "version",
            "host",
            "pacman",
            "aur",
            "ignore",
            "units",
            "userUnits",
            "files",
            "dirs",
            "symlinks",
            "origins",
            "decman",
        }
        self.assertEqual(set(state), expected)

    def test_fixtures_are_valid_json(self):
        for name in sorted(os.listdir(_FIXTURES)):
            if not name.endswith(".json"):
                continue
            with self.subTest(fixture=name):
                with open(fixture_path(name), encoding="utf-8") as handle:
                    json.load(handle)


if __name__ == "__main__":
    unittest.main()
