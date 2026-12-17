import { defineModule } from "../../lib/types.ts";
import { repoFile } from "../../lib/paths.ts";

/** 開発ツール・言語・エディタ。言語のバージョン管理は mise（shell/zsh）。 */
export default defineModule({
  name: "dev/tools",
  description: "git、neovim、言語と LSP、CLI の道具",

  pacman: [
    // git
    "git-lfs",
    "github-cli",

    // エディタ
    "neovim",
    "tree-sitter-cli",

    // 言語と LSP
    "python",
    "gcc",
    "clang",
    "go",
    "gopls",
    "typescript-language-server",
    "prettier",
    "rustup",

    // CLI の道具
    "ripgrep",
    "tree",
    // dig
    "bind",
    "unzip",
    "translate-shell",
    "figlet",
  ],

  symlinks: {
    "~/.config/nvim": repoFile("config/nvim"),
    "~/.config/git": repoFile("config/git"),
  },
});
