import { defineModule } from "../../lib/types.ts";

/**
 * ブートローダー（limine）とスナップショット（snapper / snap-pac）の運用。
 *
 * カーネル・btrfs-progs・limine・snapper 本体は V-7 の必須パッケージなので
 * system/base が宣言している。ここはその上に乗る「運用のための設定」を持つ:
 * スナップショットをブートエントリに出す仕組みと、保持数の設定。
 *
 * plan.md §8 の運用ルール 5（壊れたらスナップショットから起動して
 * `snapper rollback`）は、limine-snapper-sync が動いていることが前提。
 *
 * 管理しないもの:
 * - `/etc/mkinitcpio.conf`: 変更したら `mkinitcpio -P` を走らせないと反映され
 *   ないが、decman の Module フック（on_change）は v1 では使わない方針
 *   （docs/decman-notes.md §H）。initramfs の再生成が必要な設定は手で行う。
 * - `/boot/limine.conf`: limine-snapper-sync が書き換えるので dot と取り合いに
 *   なる。Windows Boot Manager のエントリもここに手で書く。
 */
export default defineModule({
  name: "system/boot",
  description: "limine + snapper。スナップショットからブートできる状態を保つ",

  pacman: [
    // UEFI のブートエントリ登録。limine の EFI バイナリを NVRAM に登録するのに使う
    "efibootmgr",
    // initramfs の生成。linux が initramfs provider として要求するが、
    // 自分で設定を触る対象なので明示的に宣言しておく
    "mkinitcpio",
    // limine-snapper-sync が .snapshots の変化を待ち受けるのに使う
    "inotify-tools",
    // Windows とのデュアルブート。Windows 側のパーティションを読み書きする
    "ntfs-3g",
  ],

  aur: [
    // snapper のスナップショットを limine のブートエントリとして書き出す。
    // ロールバック手順（運用ルール 5）の前提になる
    "limine-snapper-sync",
  ],

  units: [
    // .snapshots を監視して limine.conf を更新し続ける
    "limine-snapper-sync.service",
    // 定期スナップショットとその掃除。files の snapper 設定で
    // TIMELINE_CREATE="yes" / NUMBER_CLEANUP="yes" にしているのと対になる
    "snapper-timeline.timer",
    "snapper-cleanup.timer",
    // SSD の TRIM を週 1 で流す
    "fstrim.timer",
  ],

  files: {
    // limine-snapper-sync の設定。ESP の位置とスナップショットの出し方
    "/etc/default/limine": "etc/default/limine",

    // ルートサブボリュームの snapper 設定。保持数（NUMBER_LIMIT）は
    // snap-pac が apply のたびにペアを作るので効かせておかないと溢れる。
    // mode を明示しているのは snapper が入れる既定（0640）に合わせるため
    "/etc/snapper/configs/root": {
      src: "etc/snapper/configs/root",
      mode: "0640",
    },
  },
});
