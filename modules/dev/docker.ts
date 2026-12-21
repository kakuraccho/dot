import { defineModule } from "../../lib/types.ts";

/**
 * Docker。チーム開発でコンテナを使うため（Arch に戻った理由そのもの）。
 *
 * dot で管理しないもの（初回だけ手で行う）:
 * - docker グループへの追加: `sudo usermod -aG docker kakuraccho`
 * - btrfs の CoW を切る: Docker を初めて起動する前に `sudo chattr +C /var/lib/docker`
 * - `~/.docker/config.json`: `docker login` の資格情報が入るので dotfiles に置かない
 */
export default defineModule({
  name: "dev/docker",
  description: "Docker とログローテーション設定",

  pacman: ["docker", "docker-compose"],

  units: ["docker.service"],

  files: {
    // ログの上限と、既定の 172.17/16 を避けるアドレス範囲。変えたら docker の再起動が要る
    "/etc/docker/daemon.json": "etc/docker/daemon.json",
  },
});
