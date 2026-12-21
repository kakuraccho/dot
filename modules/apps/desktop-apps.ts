import { defineModule } from "../../lib/types.ts";
import { repoFile } from "../../lib/paths.ts";

/** 日常で使う GUI アプリ。Super+数字の割り当ては dotfiles の config/hypr/hyprland.lua。 */
export default defineModule({
  name: "apps/desktop-apps",
  description: "ターミナル、ブラウザ、メール、ノート、音楽、チャット",

  pacman: [
    "ghostty",
    // 予備のターミナル（Hyprland の既定設定が使う）
    "kitty",
    "firefox",
    "thunderbird",
    "obsidian",
  ],

  aur: [
    "zen-browser-bin",
    "claude-desktop",
    "spotify",
    "figma-linux-bin",
    "teams-for-linux-bin",
  ],

  symlinks: {
    "~/.config/ghostty": repoFile("config/ghostty"),
  },
});
