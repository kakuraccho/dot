import { defineHost } from "./lib/types.ts";

import base from "./modules/system/base.ts";
import boot from "./modules/system/boot.ts";
import network from "./modules/system/network.ts";
import hyprland from "./modules/desktop/hyprland.ts";
import audio from "./modules/desktop/audio.ts";
import input from "./modules/desktop/input.ts";
import zsh from "./modules/shell/zsh.ts";
import tools from "./modules/dev/tools.ts";
import docker from "./modules/dev/docker.ts";
import desktopApps from "./modules/apps/desktop-apps.ts";
import services from "./modules/apps/services.ts";

/**
 * ホスト設定と、使うモジュールの列挙。
 *
 * user / home は**実行環境から推測せず、ここの値を使う**（NF-8）。
 * modules の並び順は結果に影響しない（merge が集合を取ってソートする。NF-4）。
 */
export default defineHost({
  user: "kakuraccho",
  home: "/home/kakuraccho",

  /**
   * dotfiles の置き場所。files / dirs の src と repoFile() はここからの相対パス。
   * `~` は home に展開する。相対パスならこのリポジトリが基準。省略すると ./files。
   */
  dotfiles: "~/dotfiles",

  /**
   * V-7 の必須パッケージ。ロールバック（snapper / snap-pac）は使わないと決めたので
   * 既定のリストから外している（2026-12-17）。system/base と system/boot が宣言する。
   */
  requiredPacman: [
    "base",
    "base-devel",
    "btrfs-progs",
    "bun",
    "devtools",
    "git",
    "intel-ucode",
    "limine",
    "linux",
    "linux-firmware",
    "python",
    "sudo",
  ],
  requiredAur: ["decman"],

  modules: [
    // system: 土台
    base,
    boot,
    network,
    // desktop
    hyprland,
    audio,
    input,
    // shell / dev
    zsh,
    tools,
    docker,
    // apps
    desktopApps,
    services,
  ],
});
