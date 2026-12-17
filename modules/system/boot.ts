import { defineModule } from "../../lib/types.ts";

/**
 * ブートローダー（limine）。Win11 とのデュアルブートで、Linux 用の ESP（1GB）を /boot に
 * マウントしている。Windows は別の ESP にあり、limine.conf からチェインロードする。
 *
 * ロールバック（snapper）は使わない（2026-12 決定）。
 *
 * 管理しないもの:
 * - `/boot/limine.conf`: カーネルのコマンドラインに UUID が入る。手で管理する。
 * - `/etc/mkinitcpio.conf`: 変更したら `mkinitcpio -P` が要るが、v1 ではフックを使わない
 *   （docs/decman-notes.md §H）。
 */
export default defineModule({
  name: "system/boot",
  description: "limine と、更新時に ESP のブートローダーを差し替える pacman フック",

  pacman: [
    "limine",
    // UEFI のブートエントリ登録
    "efibootmgr",
  ],

  units: [
    // SSD の TRIM を週 1 で流す
    "fstrim.timer",
  ],

  files: {
    // limine は /usr/share/limine を更新するだけなので、ESP 側を自動で差し替える
    "/etc/pacman.d/hooks/limine-efi.hook": "etc/pacman.d/hooks/limine-efi.hook",
  },
});
