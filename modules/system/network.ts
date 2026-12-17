import { defineModule } from "../../lib/types.ts";

/**
 * ネットワークと Bluetooth。
 *
 * 構成: NetworkManager（接続管理）+ iwd（Wi-Fi バックエンド）
 * + systemd-resolved（名前解決）。
 *
 * systemd-resolved は systemd 本体に入っているのでパッケージの宣言は要らず、
 * ユニットの有効化だけが必要。こういう「パッケージは不要だがユニットは必要」な
 * ものがあるので、units と pacman は 1 対 1 に対応しない。
 */
export default defineModule({
  name: "system/network",
  description: "NetworkManager + iwd + systemd-resolved、Bluetooth",

  pacman: [
    // 有線 / Wi-Fi / VPN の接続管理。nmcli と nmtui が付いてくる
    "networkmanager",
    // Wi-Fi のバックエンド。既定の wpa_supplicant より再接続が速い。
    // conf.d/wifi-backend.conf で NetworkManager に使わせている
    "iwd",
    // Bluetooth のスタックと bluetoothctl
    "bluez",
    "bluez-utils",
  ],

  units: [
    // 接続管理の本体
    "NetworkManager.service",
    // 名前解決。/etc/resolv.conf の symlink（下記）とセットで効く
    "systemd-resolved.service",
    // Bluetooth。ノート PC でイヤホンとマウスを使う
    "bluetooth.service",

    // iwd.service は入れない:
    // NetworkManager のバックエンドとして使うときは NetworkManager が D-Bus
    // 経由で起動する。独立して有効化すると両方が Wi-Fi を掴んで競合する。
  ],

  files: {
    // DNS を systemd-resolved に寄せ、NetworkManager に resolv.conf を
    // 触らせない設定
    "/etc/NetworkManager/conf.d/dns.conf": "etc/NetworkManager/conf.d/dns.conf",

    // 3 行しかないファイルは content で直接書ける（files/ に実ファイルを
    // 置かなくてよい）。src と content はどちらか一方だけ指定する
    "/etc/NetworkManager/conf.d/wifi-backend.conf": {
      content: ["[device]", "wifi.backend=iwd", ""].join("\n"),
    },
  },

  symlinks: {
    /**
     * symlink のサンプル。
     *
     * **`symlinks` の値は `files/` 配下の相対パスではなく、システム上の
     * 絶対パス（リンク先）である**（plan.md §8 の運用ルール 13）。
     * `files` / `dirs` の値とは意味が違うので混同しないこと。
     *
     * ここで指している `/run/systemd/resolve/stub-resolv.conf` は
     * systemd-resolved が起動してから作るので、**apply の時点では存在しない**。
     * dot がリンク先の存在を検証しない（V-10 は絶対パスかどうかだけを見る）のは
     * この用途のため。V-5（src の存在チェック）も symlinks には適用されない。
     *
     * 配置先が `/etc` 配下なので owner は付かず root:root になる。
     */
    "/etc/resolv.conf": "/run/systemd/resolve/stub-resolv.conf",
  },
});
