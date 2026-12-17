import { defineModule } from "../../lib/types.ts";

/**
 * Docker。チーム開発でコンテナを使うため（FHS 非準拠を避けて Arch に戻った
 * 理由そのもの。plan.md §1）。
 *
 * dot で管理できないもの:
 * - **docker グループへのユーザー追加。** decman の extras にユーザー管理は
 *   あるが v1 では使わない（docs/decman-notes.md §G）。
 *   `sudo usermod -aG docker kakuraccho` を初回だけ手で実行する。
 * - **`~/.docker/config.json`。** `docker login` の資格情報が入るので
 *   `files/` に置いてはいけない（運用ルール 10）。
 */
export default defineModule({
  name: "dev/docker",
  description: "Docker とログローテーション設定",

  pacman: [
    // デーモンと CLI
    "docker",
    // `docker build` の実体（Docker 23 以降は buildx が既定のビルダー）
    "docker-buildx",
    // compose.yaml を使うため。`docker compose` サブコマンドを足す
    "docker-compose",
  ],

  units: [
    // デーモンを常駐させる。docker.socket（ソケット起動）でも使えるが、
    // `restart: unless-stopped` のコンテナを再起動後に自動で立ち上げたいので
    // service を有効化する
    "docker.service",
  ],

  files: {
    // ログを放っておくとコンテナのログでルートパーティションが埋まるので
    // json-file の上限を決めておく。AUR の chroot ビルドも同じ
    // パーティションを食う（運用ルール 11）ため容量には余裕を持たせたい。
    //
    // default-address-pools は既定の 172.17/16 を避けるための設定。
    // 社内 VPN の経路と衝突すると VPN 側が死ぬ。
    "/etc/docker/daemon.json": "etc/docker/daemon.json",
  },
});
