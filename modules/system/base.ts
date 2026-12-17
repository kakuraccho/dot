import { defineModule } from "../../lib/types.ts";

/**
 * システムの土台。V-7 の必須パッケージはここで宣言する。
 *
 * V-7 を意味のある検証に保つため、必須リストを lib/types.ts の定数から
 * 参照するのではなく**明示的に並べる**。こうしておけば、うっかり宣言を
 * 消したときに build が落ちる。
 */
export default defineModule({
  name: "system/base",
  description: "ブート、ファイルシステム、スナップショット、dot 自身の動作に必要なもの",

  pacman: [
    // ベース
    "base",
    "base-devel",
    "linux",
    "linux-firmware",
    "sudo",

    // Intel Core Ultra 5 125H（Meteor Lake）
    "intel-ucode",

    // btrfs + スナップショット + ブートローダー
    "btrfs-progs",
    "limine",
    "snapper",
    "snap-pac",

    // decman と dot の動作に必要
    "python",
    "bun",
    "git",
    // aur プラグインの読み込み条件（mkarchroot）。無いと decman.aur が None になる
    "devtools",
  ],

  aur: [
    // decman 自身。本体と pacman / aur / systemd / flatpak の 4 プラグインがこの 1 つで入る
    // （aur は decman-pacman 配布物が提供する 2 つ目のエントリポイント。上の
    //  devtools はこの aur プラグインの読み込み条件 mkarchroot のため）
    "decman",
  ],
});
