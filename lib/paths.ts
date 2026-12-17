import { join, resolve } from "node:path";

/**
 * リポジトリルートの絶対パス。
 *
 * build のたびに「このファイルの位置」から求める。リポジトリの場所を焼き込まない
 * ので、clone し直した場所でもそのまま動く（NF-8）。
 */
export const REPO_ROOT = resolve(import.meta.dir, "..");

/**
 * `files/` 配下の相対パスを絶対パスにする。**`symlinks` のリンク先に使う。**
 *
 * よく編集する `~/.config` 配下は、コピー（files / dirs）ではなくリポジトリへの
 * シンボリックリンクで置く。リポジトリ側を編集すればすぐ反映され、apply
 * （= `pacman -Syu` を伴う）を毎回走らせなくて済むため。
 *
 * ```ts
 * symlinks: { "~/.config/hypr": repoFile("config/hypr") }
 * ```
 */
export function repoFile(rel: string): string {
  return join(REPO_ROOT, "files", rel);
}
