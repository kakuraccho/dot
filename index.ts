/**
 * 設定側（dotfiles の config.ts / modules）に公開する入口。
 *
 * 設定側は `import { defineModule, repoFile } from "dot"` と書く。
 * `"dot"` は dot が起動時に張る `<設定ディレクトリ>/node_modules/dot` のリンクで
 * 解決されるので、設定側に dot の置き場所を書かなくてよい（NF-8）。
 */
export * from "./lib/types.ts";
export { repoFile } from "./lib/paths.ts";
