# 環境変数 (旧 home/default.nix の sessionPath / sessionVariables)
typeset -U path
path=("$HOME/.local/bin" "$HOME/go/bin" "$HOME/.cargo/bin" $path)

export ZLE_RPROMPT_INDENT=0
export ABBR_QUIETER=1
export ABBR_FORCE=1
export EDITOR=nvim
