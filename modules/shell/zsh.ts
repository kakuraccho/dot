import { defineModule } from "../../lib/types.ts";
import { repoFile } from "../../lib/paths.ts";

/** zsh とプロンプト・補助ツール。設定は dotfiles の config/{zsh,zsh-abbr,starship,mise}。 */
export default defineModule({
  name: "shell/zsh",
  description: "zsh、starship、zoxide、direnv、mise",

  pacman: [
    "zsh",
    "zsh-autosuggestions",
    "zsh-syntax-highlighting",
    "starship",
    "zoxide",
    "direnv",
    "mise",
    "eza",
  ],

  aur: ["zsh-abbr"],

  symlinks: {
    "~/.zshrc": repoFile("config/zsh/.zshrc"),
    "~/.zshenv": repoFile("config/zsh/.zshenv"),
    "~/.config/zsh-abbr": repoFile("config/zsh-abbr"),
    "~/.config/starship.toml": repoFile("config/starship/starship.toml"),
    "~/.config/mise": repoFile("config/mise"),
  },
});
