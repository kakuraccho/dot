import { defineModule } from "../../lib/types.ts";

/**
 * Hyprland のデスクトップ一式。
 *
 * ここだけで「ログインしてから使える状態」までを宣言する: コンポジタ、GPU
 * ドライバ、バー、ランチャー、ロック、音声、フォント。
 *
 * GPU ドライバ（mesa / vulkan-intel / intel-media-driver）は V-7 の必須リストに
 * 入れず、ここで宣言する（plan.md §4 FR-4 の補足）。実機の GPU は Core Ultra 5
 * 125H 内蔵の Intel Arc で、**デスクトップを使わない構成なら不要**なため。
 *
 * 音声（PipeWire）も当面ここに置く。モジュールが肥大したら desktop/audio.ts に
 * 分けるが、そのときも配置先が重ならないよう注意すること（同じ配置先に別の
 * 中身を宣言すると V-3 で落ちる）。
 */
export default defineModule({
  name: "desktop/hyprland",
  description: "Hyprland、Intel Arc のドライバ、waybar、PipeWire、フォント",

  pacman: [
    // --- コンポジタと周辺 --------------------------------------------------
    "hyprland",
    // 画面共有とファイル選択ダイアログ。xdg-desktop-portal 自体は依存で入る
    "xdg-desktop-portal-hyprland",
    "xdg-desktop-portal-gtk",
    // GUI からの権限昇格ダイアログ。user unit を持つので userUnits で有効化する
    "hyprpolkitagent",
    // アイドル制御と画面ロック
    "hypridle",
    "hyprlock",
    // X11 only のアプリを動かす
    "xorg-xwayland",
    // Qt アプリの Wayland バックエンド
    "qt5-wayland",
    "qt6-wayland",

    // --- GPU（Core Ultra 5 125H 内蔵の Intel Arc） -------------------------
    // OpenGL / Vulkan / ハードウェアデコード。plan.md §4 FR-4 の補足どおり
    // 必須リストではなくここで宣言する
    "mesa",
    "vulkan-intel",
    // VA-API ドライバ（iHD）。hyprland.conf で LIBVA_DRIVER_NAME=iHD を指定している
    "intel-media-driver",
    // vainfo。ハードウェアデコードが効いているかの確認に使う
    "libva-utils",

    // --- デスクトップの道具 ------------------------------------------------
    "waybar",
    "wofi",
    "foot",
    // スクリーンショット（binds.conf の Print キー）
    "grim",
    "slurp",
    "wl-clipboard",
    // バックライト。binds.conf と waybar の backlight モジュールが使う
    "brightnessctl",

    // --- 音声 --------------------------------------------------------------
    "pipewire",
    "pipewire-pulse",
    "pipewire-alsa",
    // セッションマネージャ。wpctl が binds.conf と waybar から呼ばれる
    "wireplumber",

    // --- フォント ----------------------------------------------------------
    // waybar / hyprlock / foot が参照する Nerd Font
    "ttf-jetbrains-mono-nerd",
    "noto-fonts",
    // 日本語。これが無いと和文が豆腐になる
    "noto-fonts-cjk",
    "noto-fonts-emoji",
  ],

  /**
   * ユーザーユニット（host.user = kakuraccho のもの）。
   *
   * decman は `systemctl --user -M <user>@` で enable するだけで start はしない
   * （docs/decman-notes.md §9）。次のログインから効く。
   */
  userUnits: [
    // PipeWire は socket activation 任せでも動くが、「何が有効か」を宣言で
    // 見えるようにするため明示的に有効化する
    "pipewire.service",
    "pipewire-pulse.service",
    "wireplumber.service",
    // 認証ダイアログ。user unit を持つので exec-once ではなくここで管理する
    "hyprpolkitagent.service",
  ],

  dirs: {
    /**
     * `~/.config/hypr` を丸ごと配置する例。
     *
     * 値は `files/` 配下の相対パス（`files/desktop/hypr/`）。ツリーの構造は
     * そのまま保たれる。`~` は合成時に `/home/kakuraccho` へ展開され、home 配下
     * なので owner に host.user が自動で付く。
     *
     * 注意:
     * - **この中のファイルを `files` で個別に宣言すると V-4 で build が落ちる。**
     *   ファイルを分けたいときは hyprland.conf から `source =` する
     *   （monitors.conf / binds.conf がその例）。
     * - `mode` はツリー内の全ファイルに一律で適用される（decman の仕様）。
     *   ファイルごとに変えたいなら `dirs` ではなく `files` にする。
     * - **ディレクトリ自身の mode は decman では設定できない。** 0700 が要る
     *   場所（`~/.ssh` など）を dot で管理しないのはこれが理由（運用ルール 8）。
     */
    "~/.config/hypr": "desktop/hypr",
  },

  files: {
    // waybar は 2 枚だけなので dirs にせず files で個別に宣言している。
    // `~/.config/hypr` と違ってディレクトリ全体を奪わないので、他のモジュールが
    // 同じディレクトリに別のファイルを足せる
    "~/.config/waybar/config.jsonc": "desktop/waybar/config.jsonc",
    "~/.config/waybar/style.css": "desktop/waybar/style.css",
  },
});
