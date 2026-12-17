import { defineModule } from "../../lib/types.ts";
import { repoFile } from "../../lib/paths.ts";

/**
 * 日本語入力・キーマップ・フォント。
 *
 * fcitx5 は `fcitx5-im` グループで入れたが、グループは decman と相性が悪いので
 * 中身を個別に並べている（運用ルール: パッケージグループを使わない）。
 */
export default defineModule({
  name: "desktop/input",
  description: "fcitx5 + Mozc、keyd、フォント",

  pacman: [
    // fcitx5-im グループの中身
    "fcitx5",
    "fcitx5-configtool",
    "fcitx5-gtk",
    "fcitx5-qt",
    "fcitx5-mozc",

    // CapsLock を半角/全角にするなどのキーマップ
    "keyd",

    // フォント
    "noto-fonts",
    "noto-fonts-cjk",
    "noto-fonts-emoji",
    "ttf-nerd-fonts-symbols",
    "ttf-jetbrains-mono-nerd",
  ],

  units: ["keyd.service"],

  files: {
    // root が読む設定なのでリンクではなくコピー
    "/etc/keyd/default.conf": "etc/keyd/default.conf",
  },

  symlinks: {
    // waybar などが使う Zen Kaku Gothic New
    "~/.local/share/fonts/ZenKakuGothic": repoFile("fonts/ZenKakuGothic"),
  },
});
