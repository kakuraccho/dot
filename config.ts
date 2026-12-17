import { defineHost } from "./lib/types.ts";

import base from "./modules/system/base.ts";
import boot from "./modules/system/boot.ts";
import network from "./modules/system/network.ts";
import hyprland from "./modules/desktop/hyprland.ts";
import docker from "./modules/dev/docker.ts";

/**
 * ホスト設定と、使うモジュールの列挙。
 *
 * user / home は**実行環境から推測せず、ここの値を使う**（NF-8）。
 * 開発マシンと移行先でユーザー名が違うため。
 *
 * modules の並び順は結果に影響しない（merge が集合を取ってソートするので、
 * 同じ宣言なら state.json はバイト単位で同一になる。NF-4）。読みやすさの
 * ためにディレクトリ構成と同じ順に並べている。
 */
export default defineHost({
  user: "kakuraccho",
  home: "/home/kakuraccho",

  modules: [
    // system: 土台。V-7 の必須パッケージは base にある
    base,
    boot,
    network,
    // desktop: Hyprland 一式。GPU ドライバもここ
    hyprland,
    // dev: 開発用
    docker,
  ],
});
