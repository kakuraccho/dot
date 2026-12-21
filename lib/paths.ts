/**
 * dotfiles ディレクトリ（`Host.dotfiles`）からの相対パスを、リンク先として宣言する。
 * **`symlinks` の値に使う。**
 *
 * よく編集する `~/.config` 配下は、コピー（files / dirs）ではなく dotfiles への
 * シンボリックリンクで置く。dotfiles 側を編集すればすぐ反映され、apply
 * （= `pacman -Syu` を伴う）を毎回走らせなくて済むため。
 *
 * モジュールは config.ts より先に読み込まれるので、ここでは絶対パスにしない。
 * merge が `Host.dotfiles` を基準に解決する。
 *
 * ```ts
 * symlinks: { "~/.config/hypr": repoFile("config/hypr") }
 * ```
 */
export function repoFile(rel: string): { dotfiles: string } {
  return { dotfiles: rel };
}
