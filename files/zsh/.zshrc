# zsh の設定 (旧 home/shell.nix を Arch 向けに書き起こしたもの)
# 必要なパッケージ: zsh-autosuggestions zsh-syntax-highlighting starship zoxide direnv mise (pacman), zsh-abbr (AUR)

# ---------- 履歴 ----------
HISTFILE="$HOME/.zsh_history"
HISTSIZE=50000
SAVEHIST=50000
setopt share_history hist_ignore_all_dups hist_ignore_space extended_history

# ---------- 補完 ----------
autoload -Uz compinit && compinit

# ---------- プラグイン ----------
source /usr/share/zsh/plugins/zsh-abbr/zsh-abbr.zsh
source /usr/share/zsh/plugins/zsh-autosuggestions/zsh-autosuggestions.zsh

# ---------- ツールの初期化 ----------
eval "$(starship init zsh)"
eval "$(zoxide init zsh)"
export DIRENV_LOG_FORMAT=""
eval "$(direnv hook zsh)"
eval "$(mise activate zsh)"

# ---------- 挙動 ----------
setopt interactive_comments
WORDCHARS=${WORDCHARS//[\/.]}
setopt hist_reduce_blanks

# ---------- 関数 ----------
mdcd() { mkdir -p "$1" && cd "$1"; }

# ---------- キーバインド(Vi風) ----------
bindkey -v
autoload -Uz up-line-or-beginning-search down-line-or-beginning-search
zle -N up-line-or-beginning-search
zle -N down-line-or-beginning-search
bindkey '^[[A' up-line-or-beginning-search
bindkey '^[[B' down-line-or-beginning-search
bindkey '^[[3~' delete-char
bindkey '^[[1;5C' forward-word
bindkey '^[[1;5D' backward-word

# puffer-fish相当: ... -> ../..
__expand_dot() {
  if [[ $LBUFFER =~ '(^|[[:space:]]|/)(\.\./)*\.\.$' ]]; then
    LBUFFER+='/..'
  else
    LBUFFER+='.'
  fi
}
zle -N __expand_dot
bindkey '.' __expand_dot

# ---------- autosuggestions ----------
ZSH_AUTOSUGGEST_HIGHLIGHT_STYLE='fg=#FFC473'

# ---------- syntax highlighting (最後に読み込む) ----------
source /usr/share/zsh/plugins/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh
typeset -A ZSH_HIGHLIGHT_STYLES
ZSH_HIGHLIGHT_STYLES[command]='fg=#FF9400'
ZSH_HIGHLIGHT_STYLES[builtin]='fg=#FF9400'
ZSH_HIGHLIGHT_STYLES[function]='fg=#FF9400'
ZSH_HIGHLIGHT_STYLES[alias]='fg=#FF9400'
ZSH_HIGHLIGHT_STYLES[precommand]='fg=#FF9400'
ZSH_HIGHLIGHT_STYLES[comment]='fg=#A63100'
ZSH_HIGHLIGHT_STYLES[unknown-token]='fg=#FFDD73'
ZSH_HIGHLIGHT_STYLES[default]='fg=#FFC000'
ZSH_HIGHLIGHT_STYLES[single-quoted-argument]='fg=#BF9C30'
ZSH_HIGHLIGHT_STYLES[double-quoted-argument]='fg=#BF9C30'
ZSH_HIGHLIGHT_STYLES[redirection]='fg=#BF5B30'
ZSH_HIGHLIGHT_STYLES[commandseparator]='fg=#FF4C00'
ZSH_HIGHLIGHT_STYLES[back-double-quoted-argument]='fg=#00a6b2'
ZSH_HIGHLIGHT_STYLES[path]='fg=#FFC000,underline'
