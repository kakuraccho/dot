import { defineModule } from "../../lib/types.ts";
import { repoFile } from "../../lib/paths.ts";

/**
 * Hyprland のデスクトップ一式: コンポジタ、GPU ドライバ、バー、ランチャー、通知、壁紙。
 *
 * Hyprland は 0.55 以降の Lua 形式（dotfiles の config/hypr/hyprland.lua）。
 * 起動は TTY から `start-hyprland`。
 */
export default defineModule({
  name: "desktop/hyprland",
  description: "Hyprland、Intel Arc のドライバ、waybar、rofi、mako、hyprpaper",

  pacman: [
    "hyprland",
    "xdg-desktop-portal-hyprland",
    // GUI からの権限昇格ダイアログ
    "hyprpolkitagent",
    "hyprpaper",
    "waybar",
    "rofi",
    "mako",
    "brightnessctl",
    "pavucontrol",
    // hyprpaper の壁紙スクリプトが使う
    "jq",

    // GPU（Core Ultra 5 125H 内蔵の Intel Arc）
    "mesa",
    "vulkan-intel",
    "intel-media-driver",
  ],

  userUnits: [
    // 認証ダイアログ。hyprland.lua の自動起動ではなくユニットで管理する
    "hyprpolkitagent.service",
  ],

  // よく編集するのでコピーではなくリポジトリへのリンク（lib/paths.ts）
  symlinks: {
    "~/.config/hypr": repoFile("config/hypr"),
    "~/.config/waybar": repoFile("config/waybar"),
  },
});
