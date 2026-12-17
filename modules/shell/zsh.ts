import { defineModule } from "../../lib/types.ts";
import { repoFile } from "../../lib/paths.ts";

/** zsh とプロンプト・補助ツール。設定は files/zsh と files/config/{zsh-abbr,starship,mise}。 */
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
    "~/.zshrc": repoFile("zsh/.zshrc"),
    "~/.zshenv": repoFile("zsh/.zshenv"),
    "~/.config/zsh-abbr": repoFile("config/zsh-abbr"),
    "~/.config/starship.toml": repoFile("config/starship/starship.toml"),
    "~/.config/mise": repoFile("config/mise"),
  },
});
