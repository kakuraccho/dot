import { defineModule } from "../../lib/types.ts";

/**
 * ネットワーク。NetworkManager（wpa_supplicant バックエンド、名前解決も NetworkManager 任せ）
 * と Tailscale。
 *
 * Wi-Fi の接続設定（/etc/NetworkManager/system-connections）はパスワードを含むので
 * 管理しない（運用ルール: dotfiles にシークレットを置かない）。
 */
export default defineModule({
  name: "system/network",
  description: "NetworkManager と Tailscale",

  pacman: ["networkmanager", "tailscale"],

  units: [
    "NetworkManager.service",
    // ログインは初回だけ手で: sudo tailscale up --accept-dns=false
    "tailscaled.service",
  ],
});
