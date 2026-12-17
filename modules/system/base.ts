import { defineModule } from "../../lib/types.ts";

/**
 * システムの土台。V-7 の必須パッケージはここで宣言する。
 *
 * 必須リストは config.ts の requiredPacman / requiredAur と対になっている。
 * lib/types.ts の定数を参照せず**明示的に並べる**のは、うっかり宣言を消したときに
 * build を落とすため。
 */
export default defineModule({
  name: "system/base",
  description: "ベースシステムと、decman / dot 自身の動作に必要なもの",

  pacman: [
    "base",
    "base-devel",
    "linux",
    "linux-firmware",
    "sudo",
    // Intel Core Ultra 5 125H（Meteor Lake）
    "intel-ucode",
    // ルートは btrfs（@ と @home）
    "btrfs-progs",
    // スワップは zram（設定は下の files）
    "zram-generator",
    // decman と dot の動作に必要
    "python",
    "bun",
    "git",
    // aur プラグインの読み込み条件（mkarchroot）。無いと decman.aur が None になる
    "devtools",
    // 最低限の道具
    "openssh",
    "vim",
  ],

  aur: [
    // decman 本体（pacman / aur / systemd / flatpak の 4 プラグイン込み）
    "decman",
    // AUR の検索と、decman のビルドが通らないときの手動ビルド用
    "paru-bin",
  ],

  files: {
    "/etc/systemd/zram-generator.conf": {
      content: ["[zram0]", "zram-size = ram / 2", "compression-algorithm = zstd", ""].join("\n"),
    },
    // TTY のキー配列。日本語キーボード
    "/etc/vconsole.conf": { content: "KEYMAP=jp106\n" },
  },
});
