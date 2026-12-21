import { describe, expect, test } from "bun:test";

import { canonicalStringify } from "../lib/json.ts";
import { merge, resolveDotfilesRoot } from "../lib/merge.ts";
import { repoFile } from "../lib/paths.ts";
import {
  AUR_BUILD_DIR,
  EXECUTION_ORDER,
  STATE_VERSION,
  defineModule,
  type Host,
  type MergeContext,
  type Module,
} from "../lib/types.ts";

const REPO = "/srv/dotfiles";
const USER = "kakuraccho";
const HOME = "/home/kakuraccho";
const ctx: MergeContext = { repoRoot: REPO };

function host(...modules: Module[]): Host {
  return { user: USER, home: HOME, modules };
}

/** noUncheckedIndexedAccess を黙らせつつ、キーが無ければテストを落とす。 */
function at<T>(rec: Record<string, T>, key: string): T {
  const v = rec[key];
  if (v === undefined) {
    throw new Error(`missing key ${JSON.stringify(key)} in ${JSON.stringify(Object.keys(rec))}`);
  }
  return v;
}

// ---------------------------------------------------------------------------
// パッケージ・ユニット
// ---------------------------------------------------------------------------

describe("パッケージ・ユニットの合成", () => {
  const a = defineModule({
    name: "a",
    pacman: ["vim", "git", "git"],
    aur: ["decman"],
    ignore: { pacman: ["nano"] },
    units: ["sshd.service", "sshd.service"],
  });
  const b = defineModule({
    name: "b",
    pacman: ["bun", "git"],
    aur: ["decman", "yay"],
    ignore: { pacman: ["nano"], aur: ["some-aur-pkg"] },
    units: ["NetworkManager.service"],
  });

  test("和集合・重複排除・昇順ソートになる", () => {
    const { state } = merge(host(a, b), ctx);
    expect(state.pacman).toEqual(["bun", "git", "vim"]);
    expect(state.aur).toEqual(["decman", "yay"]);
    expect(state.ignore).toEqual({ pacman: ["nano"], aur: ["some-aur-pkg"] });
    // コードユニット順なので大文字が先（localeCompare を使っていない証拠）。
    expect(state.units).toEqual(["NetworkManager.service", "sshd.service"]);
  });

  test("未宣言のフィールドは空配列になる", () => {
    const { state } = merge(host(defineModule({ name: "empty" })), ctx);
    expect(state.pacman).toEqual([]);
    expect(state.aur).toEqual([]);
    expect(state.ignore).toEqual({ pacman: [], aur: [] });
    expect(state.units).toEqual([]);
    expect(state.files).toEqual({});
    expect(state.dirs).toEqual({});
    expect(state.symlinks).toEqual({});
  });

  test("大文字小文字が混ざってもソートはコードユニット順で安定する", () => {
    const { state } = merge(
      host(defineModule({ name: "m", pacman: ["zsh", "Bar", "aa", "AA"] })),
      ctx,
    );
    expect(state.pacman).toEqual(["AA", "Bar", "aa", "zsh"]);
  });
});

describe("userUnits", () => {
  test("1 つも無ければ空オブジェクト", () => {
    const { state } = merge(
      host(defineModule({ name: "a", pacman: ["git"] })),
      ctx,
    );
    expect(state.userUnits).toEqual({});
  });

  test("host.user の 1 キーに集約され、ソート・重複排除される", () => {
    const { state } = merge(
      host(
        defineModule({ name: "a", userUnits: ["pipewire.service", "mpris-proxy.service"] }),
        defineModule({ name: "b", userUnits: ["pipewire.service", "waybar.service"] }),
      ),
      ctx,
    );
    expect(state.userUnits).toEqual({
      [USER]: ["mpris-proxy.service", "pipewire.service", "waybar.service"],
    });
    expect(Object.keys(state.userUnits)).toEqual([USER]);
  });
});

// ---------------------------------------------------------------------------
// パス展開と正規化
// ---------------------------------------------------------------------------

describe("~ の展開と正規化", () => {
  const { state } = merge(
    host(
      defineModule({
        name: "paths",
        files: {
          "~/a.conf": "x",
          "~": "x",
          "~foo/x": "x",
          "~//.config//x": "x",
          "~/./y/": "x",
          "/etc//z/": "x",
          "/etc/p/../q": "x",
          "/": "x",
        },
      }),
    ),
    ctx,
  );
  const keys = Object.keys(state.files);

  test("`~/x` が home に展開される", () => {
    expect(keys).toContain(`${HOME}/a.conf`);
  });

  test("`~` 単独が home に展開される", () => {
    expect(keys).toContain(HOME);
  });

  test("`~foo` は他ユーザー表記なので展開しない（V-6 に任せる）", () => {
    expect(keys).toContain("~foo/x");
  });

  test("`//` と `/./` と末尾スラッシュが正規化される", () => {
    expect(keys).toContain(`${HOME}/.config/x`);
    expect(keys).toContain(`${HOME}/y`);
    expect(keys).toContain("/etc/z");
    expect(keys).toContain("/etc/q");
  });

  test("`/` 単独は `/` のまま", () => {
    expect(keys).toContain("/");
  });

  test("origins / placements のキーも展開済みのパスになる", () => {
    expect(Object.keys(state.origins.files)).toContain(`${HOME}/a.conf`);
    const { placements } = merge(
      host(defineModule({ name: "p", files: { "~/a.conf": "x" } })),
      ctx,
    );
    expect(placements[0]?.target).toBe(`${HOME}/a.conf`);
  });

  test("symlink のリンク先も `~` 展開・正規化される", () => {
    const { state: s } = merge(
      host(
        defineModule({
          name: "sl",
          symlinks: {
            "~/.zshrc": "~/dotfiles//zsh/./zshrc",
            "/etc/resolv.conf": "/run/systemd/resolve/stub-resolv.conf",
          },
        }),
      ),
      ctx,
    );
    expect(at(s.symlinks, `${HOME}/.zshrc`).target).toBe(`${HOME}/dotfiles/zsh/zshrc`);
    expect(at(s.symlinks, "/etc/resolv.conf").target).toBe(
      "/run/systemd/resolve/stub-resolv.conf",
    );
  });
});

// ---------------------------------------------------------------------------
// owner の既定値
// ---------------------------------------------------------------------------

describe("owner の既定値", () => {
  const { state } = merge(
    host(
      defineModule({
        name: "own",
        files: { "~/.bashrc": "shell/bashrc", "/etc/foo.conf": "etc/foo.conf" },
        dirs: {
          "~/.config/hypr": "desktop/hypr",
          "~": "home",
          "/etc/skel": "etc/skel",
        },
        symlinks: {
          "~/.zshrc": "/opt/zsh/zshrc",
          "/etc/resolv.conf": "/run/systemd/resolve/stub-resolv.conf",
          // リンク先が home 配下でも、置く場所が /etc なので owner は付かない。
          "/etc/link-to-home": "~/target",
        },
      }),
    ),
    ctx,
  );

  test("home 配下の file には owner = host.user が付く", () => {
    expect(at(state.files, `${HOME}/.bashrc`).owner).toBe(USER);
  });

  test("home 配下の dir / symlink にも owner = host.user が付く", () => {
    expect(at(state.dirs, `${HOME}/.config/hypr`).owner).toBe(USER);
    expect(at(state.symlinks, `${HOME}/.zshrc`).owner).toBe(USER);
  });

  test("home 自身も home 配下として扱う", () => {
    expect(at(state.dirs, HOME).owner).toBe(USER);
  });

  test("/etc 配下では owner キー自体が存在しない（decman の既定 root:root）", () => {
    expect("owner" in at(state.files, "/etc/foo.conf")).toBe(false);
    expect("owner" in at(state.dirs, "/etc/skel")).toBe(false);
    expect("owner" in at(state.symlinks, "/etc/resolv.conf")).toBe(false);
  });

  test("owner はリンクを置く場所で判定し、リンク先では判定しない", () => {
    const e = at(state.symlinks, "/etc/link-to-home");
    expect(e.target).toBe(`${HOME}/target`);
    expect("owner" in e).toBe(false);
  });

  test("home と紛らわしい兄弟ディレクトリは home 配下にしない", () => {
    const { state: s } = merge(
      host(defineModule({ name: "x", files: { "/home/kakuraccho-old/.bashrc": "a" } })),
      ctx,
    );
    expect("owner" in at(s.files, "/home/kakuraccho-old/.bashrc")).toBe(false);
  });

  test("明示的な owner / group が自動付与より優先される", () => {
    const { state: s } = merge(
      host(
        defineModule({
          name: "x",
          files: { "~/.netrc": { src: "net/netrc", owner: "root", group: "wheel" } },
          dirs: { "~/.local/share/x": { src: "x", owner: "root" } },
          symlinks: {
            "~/.ssh/config": { target: "/opt/ssh/config", owner: "root", group: "wheel" },
            "/etc/motd": { target: "/opt/motd", owner: USER },
          },
        }),
      ),
      ctx,
    );
    expect(at(s.files, `${HOME}/.netrc`).owner).toBe("root");
    expect(at(s.files, `${HOME}/.netrc`).group).toBe("wheel");
    expect(at(s.dirs, `${HOME}/.local/share/x`).owner).toBe("root");
    expect(at(s.symlinks, `${HOME}/.ssh/config`)).toEqual({
      target: "/opt/ssh/config",
      owner: "root",
      group: "wheel",
    });
    expect(at(s.symlinks, "/etc/motd").owner).toBe(USER);
  });
});

// ---------------------------------------------------------------------------
// 未指定のキーを作らない（NF-4）
// ---------------------------------------------------------------------------

describe("未指定のオプションはキーを作らない", () => {
  test("file: mode / group / bin が無い", () => {
    const { state } = merge(
      host(defineModule({ name: "m", files: { "/etc/a.conf": "etc/a.conf" } })),
      ctx,
    );
    const e = at(state.files, "/etc/a.conf");
    expect(Object.keys(e).sort()).toEqual(["src"]);
    expect("mode" in e).toBe(false);
    expect("group" in e).toBe(false);
    expect("bin" in e).toBe(false);
    expect("content" in e).toBe(false);
    expect("owner" in e).toBe(false);
  });

  test("dir: mode / group / bin が無い", () => {
    const { state } = merge(
      host(defineModule({ name: "m", dirs: { "/etc/d": "etc/d" } })),
      ctx,
    );
    expect(Object.keys(at(state.dirs, "/etc/d")).sort()).toEqual(["src"]);
  });

  test("symlink: owner / group が無い", () => {
    const { state } = merge(
      host(defineModule({ name: "m", symlinks: { "/etc/l": "/opt/t" } })),
      ctx,
    );
    expect(Object.keys(at(state.symlinks, "/etc/l")).sort()).toEqual(["target"]);
  });

  test("指定されたときだけキーが入る", () => {
    const { state } = merge(
      host(
        defineModule({
          name: "m",
          files: {
            "/etc/a.conf": { src: "etc/a.conf", mode: "0600", group: "wheel", bin: true },
          },
          dirs: { "/etc/d": { src: "etc/d", mode: "0644", group: "wheel", bin: false } },
        }),
      ),
      ctx,
    );
    expect(at(state.files, "/etc/a.conf")).toEqual({
      src: `${REPO}/files/etc/a.conf`,
      mode: "0600",
      group: "wheel",
      bin: true,
    });
    // bin: false は「指定されている」のでキーを残す。
    expect(at(state.dirs, "/etc/d").bin).toBe(false);
  });

  test("content 指定では src / absSrc / rawSrc を作らない", () => {
    const { state, placements } = merge(
      host(
        defineModule({
          name: "m",
          files: { "~/.hushlogin": { content: "" }, "/etc/hostname": { content: "arch\n" } },
        }),
      ),
      ctx,
    );
    expect(at(state.files, `${HOME}/.hushlogin`)).toEqual({ content: "", owner: USER });
    expect("src" in at(state.files, "/etc/hostname")).toBe(false);
    expect(at(state.files, "/etc/hostname").content).toBe("arch\n");
    for (const p of placements) {
      expect("absSrc" in p).toBe(false);
      expect("rawSrc" in p).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// src の解決
// ---------------------------------------------------------------------------

describe("src の解決", () => {
  test("files / dirs の src は repoRoot/files 配下の絶対パスになる", () => {
    const { state } = merge(
      host(
        defineModule({
          name: "m",
          files: { "~/.bashrc": "shell/bashrc", "/etc/a.conf": { src: "etc/a.conf" } },
          dirs: { "~/.config/hypr": "desktop/hypr" },
        }),
      ),
      ctx,
    );
    expect(at(state.files, `${HOME}/.bashrc`).src).toBe(`${REPO}/files/shell/bashrc`);
    expect(at(state.files, "/etc/a.conf").src).toBe(`${REPO}/files/etc/a.conf`);
    expect(at(state.dirs, `${HOME}/.config/hypr`).src).toBe(`${REPO}/files/desktop/hypr`);
  });

  test("repoRoot は ctx から取る（別のルートを渡せば src だけが変わる）", () => {
    const h = host(defineModule({ name: "m", files: { "~/.bashrc": "shell/bashrc" } }));
    const { state } = merge(h, { repoRoot: "/home/kakuraccho/dotfiles" });
    expect(at(state.files, `${HOME}/.bashrc`).src).toBe(
      "/home/kakuraccho/dotfiles/files/shell/bashrc",
    );
  });

  test("dotfiles を指定すると files / dirs / repoFile() の基準が変わる", () => {
    const h: Host = {
      ...host(
        defineModule({
          name: "m",
          files: { "/etc/a.conf": "etc/a.conf" },
          dirs: { "~/.config/x": "config/x" },
          symlinks: {
            "~/.config/hypr": repoFile("config/hypr"),
            "~/.zshrc": { ...repoFile("config/zsh/.zshrc"), group: "wheel" },
          },
        }),
      ),
      dotfiles: "~/dotfiles",
    };
    const { state, placements } = merge(h, ctx);
    expect(at(state.files, "/etc/a.conf").src).toBe(`${HOME}/dotfiles/etc/a.conf`);
    expect(at(state.dirs, `${HOME}/.config/x`).src).toBe(`${HOME}/dotfiles/config/x`);
    expect(at(state.symlinks, `${HOME}/.config/hypr`)).toEqual({
      target: `${HOME}/dotfiles/config/hypr`,
      owner: USER,
    });
    expect(at(state.symlinks, `${HOME}/.zshrc`)).toEqual({
      target: `${HOME}/dotfiles/config/zsh/.zshrc`,
      owner: USER,
      group: "wheel",
    });
    // V-5 で存在と包含を見るため、repoFile() の symlink には rawSrc / absSrc が付く。
    const p = placements.find((x) => x.target === `${HOME}/.config/hypr`);
    expect(p?.rawSrc).toBe("config/hypr");
    expect(p?.absSrc).toBe(`${HOME}/dotfiles/config/hypr`);
  });

  test("resolveDotfilesRoot: 既定・~・絶対・相対", () => {
    const base = host();
    expect(resolveDotfilesRoot(base, REPO)).toBe(`${REPO}/files`);
    expect(resolveDotfilesRoot({ ...base, dotfiles: "~/dotfiles/" }, REPO)).toBe(
      `${HOME}/dotfiles`,
    );
    expect(resolveDotfilesRoot({ ...base, dotfiles: "/opt/dots" }, REPO)).toBe("/opt/dots");
    expect(resolveDotfilesRoot({ ...base, dotfiles: "../dots" }, REPO)).toBe("/srv/dots");
  });

  test("symlinks の target は repoRoot と結合されない", () => {
    const { state } = merge(
      host(
        defineModule({
          name: "m",
          symlinks: {
            "/etc/resolv.conf": "/run/systemd/resolve/stub-resolv.conf",
            "~/.config/nvim": { target: "/opt/nvim-config" },
          },
        }),
      ),
      ctx,
    );
    expect(at(state.symlinks, "/etc/resolv.conf").target).toBe(
      "/run/systemd/resolve/stub-resolv.conf",
    );
    expect(at(state.symlinks, `${HOME}/.config/nvim`).target).toBe("/opt/nvim-config");
    expect(canonicalStringify(state.symlinks)).not.toContain(REPO);
  });

  test("placements の absSrc / rawSrc が記録される", () => {
    const { placements } = merge(
      host(defineModule({ name: "m", files: { "~/.bashrc": "shell/bashrc" } })),
      ctx,
    );
    expect(placements).toHaveLength(1);
    expect(placements[0]?.absSrc).toBe(`${REPO}/files/shell/bashrc`);
    expect(placements[0]?.rawSrc).toBe("shell/bashrc");
  });
});

// ---------------------------------------------------------------------------
// origins
// ---------------------------------------------------------------------------

describe("origins", () => {
  test("同じパッケージを 2 モジュールが宣言すると 2 つ入り、ソート済みになる", () => {
    const { state } = merge(
      host(
        defineModule({ name: "z/last", pacman: ["docker"] }),
        defineModule({ name: "a/first", pacman: ["docker", "git"] }),
      ),
      ctx,
    );
    expect(state.origins.pacman["docker"]).toEqual(["a/first", "z/last"]);
    expect(state.origins.pacman["git"]).toEqual(["a/first"]);
  });

  test("同じモジュールが重複宣言しても 1 つにまとまる", () => {
    const { state } = merge(
      host(defineModule({ name: "m", pacman: ["git", "git"] })),
      ctx,
    );
    expect(state.origins.pacman["git"]).toEqual(["m"]);
  });

  test("全フィールドの origins が記録される", () => {
    const { state } = merge(
      host(
        defineModule({
          name: "m",
          pacman: ["git"],
          aur: ["decman"],
          ignore: { pacman: ["nano"], aur: ["some-aur-pkg"] },
          units: ["sshd.service"],
          userUnits: ["pipewire.service"],
          files: { "~/.bashrc": "shell/bashrc" },
          dirs: { "~/.config/hypr": "desktop/hypr" },
          symlinks: { "/etc/resolv.conf": "/run/x" },
        }),
      ),
      ctx,
    );
    expect(state.origins).toEqual({
      pacman: { git: ["m"] },
      aur: { decman: ["m"] },
      ignorePacman: { nano: ["m"] },
      ignoreAur: { "some-aur-pkg": ["m"] },
      units: { "sshd.service": ["m"] },
      userUnits: { "pipewire.service": ["m"] },
      files: { [`${HOME}/.bashrc`]: ["m"] },
      dirs: { [`${HOME}/.config/hypr`]: ["m"] },
      symlinks: { "/etc/resolv.conf": ["m"] },
    });
  });
});

// ---------------------------------------------------------------------------
// placements（衝突はエラーにしない）
// ---------------------------------------------------------------------------

describe("placements", () => {
  test("同じ配置先に 2 モジュールが宣言したら 2 件残り、中身が同じなら fingerprint も同じ", () => {
    const { state, placements } = merge(
      host(
        defineModule({ name: "a", files: { "/etc/a.conf": "etc/a.conf" } }),
        defineModule({ name: "b", files: { "/etc/a.conf": "etc/a.conf" } }),
      ),
      ctx,
    );
    const hits = placements.filter((p) => p.target === "/etc/a.conf");
    expect(hits).toHaveLength(2);
    expect(hits.map((p) => p.module).sort()).toEqual(["a", "b"]);
    expect(hits[0]?.fingerprint).toBe(hits[1]?.fingerprint);
    expect(state.origins.files["/etc/a.conf"]).toEqual(["a", "b"]);
    // state 側は 1 エントリに畳まれる。
    expect(Object.keys(state.files)).toEqual(["/etc/a.conf"]);
  });

  test("中身が違えば fingerprint が食い違う（判定は validate の仕事）", () => {
    const { placements } = merge(
      host(
        defineModule({ name: "a", files: { "/etc/a.conf": "etc/a.conf" } }),
        defineModule({ name: "b", files: { "/etc/a.conf": { src: "etc/a.conf", mode: "0600" } } }),
      ),
      ctx,
    );
    const hits = placements.filter((p) => p.target === "/etc/a.conf");
    expect(hits).toHaveLength(2);
    expect(hits[0]?.fingerprint).not.toBe(hits[1]?.fingerprint);
  });

  test("file と symlink が同じ配置先に来てもエラーにせず両方残す", () => {
    const { placements } = merge(
      host(
        defineModule({ name: "a", files: { "/etc/x": "etc/x" } }),
        defineModule({ name: "b", symlinks: { "/etc/x": "/opt/x" } }),
      ),
      ctx,
    );
    expect(placements.map((p) => p.kind).sort()).toEqual(["file", "symlink"]);
  });

  test("fingerprint は解決後のエントリの正規化 JSON と一致する", () => {
    const { state, placements } = merge(
      host(defineModule({ name: "m", files: { "~/.bashrc": "shell/bashrc" } })),
      ctx,
    );
    expect(placements[0]?.fingerprint).toBe(
      canonicalStringify(at(state.files, `${HOME}/.bashrc`)),
    );
  });

  test("kind が file / dir / symlink で付く", () => {
    const { placements } = merge(
      host(
        defineModule({
          name: "m",
          files: { "/etc/f": "f" },
          dirs: { "/etc/d": "d" },
          symlinks: { "/etc/s": "/opt/s" },
        }),
      ),
      ctx,
    );
    expect(placements.map((p) => [p.target, p.kind])).toEqual([
      ["/etc/d", "dir"],
      ["/etc/f", "file"],
      ["/etc/s", "symlink"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 決定性（NF-4）
// ---------------------------------------------------------------------------

describe("決定性（NF-4）", () => {
  const a = defineModule({
    name: "a",
    pacman: ["git", "vim"],
    aur: ["decman"],
    ignore: { pacman: ["nano"] },
    units: ["sshd.service"],
    userUnits: ["pipewire.service"],
    files: { "~/.bashrc": "shell/bashrc", "/etc/a.conf": { src: "etc/a.conf", mode: "0600" } },
    dirs: { "~/.config/hypr": "desktop/hypr" },
    symlinks: { "/etc/resolv.conf": "/run/systemd/resolve/stub-resolv.conf" },
  });
  const b = defineModule({
    name: "b",
    pacman: ["bun", "git"],
    aur: ["decman", "yay"],
    units: ["NetworkManager.service"],
    userUnits: ["waybar.service"],
    files: { "~/.zshrc": "shell/zshrc" },
    dirs: { "/etc/skel": "etc/skel" },
    symlinks: { "~/.config/nvim": { target: "/opt/nvim" } },
  });
  const c = defineModule({
    name: "c",
    // a と完全に同じ宣言（重複宣言は許される）。
    files: { "/etc/a.conf": { src: "etc/a.conf", mode: "0600" } },
  });

  test("同じ入力なら canonicalStringify がバイト単位で同一", () => {
    const x = canonicalStringify(merge(host(a, b, c), ctx).state);
    const y = canonicalStringify(merge(host(a, b, c), ctx).state);
    expect(x).toBe(y);
  });

  test("モジュールの順番を入れ替えても同一", () => {
    const base = canonicalStringify(merge(host(a, b, c), ctx).state);
    for (const order of [
      [c, b, a],
      [b, a, c],
      [a, c, b],
      [c, a, b],
      [b, c, a],
    ] as Module[][]) {
      expect(canonicalStringify(merge(host(...order), ctx).state)).toBe(base);
    }
  });

  test("placements も順番に依存しない", () => {
    const x = canonicalStringify(merge(host(a, b, c), ctx).placements);
    const y = canonicalStringify(merge(host(c, a, b), ctx).placements);
    expect(x).toBe(y);
  });

  test("state の各レコードのキーが昇順に並ぶ", () => {
    const { state } = merge(host(a, b, c), ctx);
    for (const rec of [state.files, state.dirs, state.symlinks, state.origins.pacman]) {
      const keys = Object.keys(rec);
      expect(keys).toEqual([...keys].sort());
    }
  });
});

// ---------------------------------------------------------------------------
// 固定のメタ情報
// ---------------------------------------------------------------------------

describe("メタ情報", () => {
  test("version / host / decman が契約どおり", () => {
    const { state } = merge(host(defineModule({ name: "m" })), ctx);
    expect(state.version).toBe(STATE_VERSION);
    expect(state.host).toEqual({ user: USER, home: HOME });
    expect(state.decman).toEqual({
      executionOrder: [...EXECUTION_ORDER],
      aurBuildDir: AUR_BUILD_DIR,
    });
  });

  test("decman.executionOrder は定数そのものを共有しない（呼び出し側の改変で壊れない）", () => {
    const { state } = merge(host(defineModule({ name: "m" })), ctx);
    expect(state.decman.executionOrder).not.toBe(EXECUTION_ORDER);
  });
});
