#!/usr/bin/env bash
# dot の統合テスト。Arch Linux のコンテナで実際に decman を動かす。
#
# plan.md の Phase 2 / 3 / 4 の完了条件を満たすためのもの。開発マシンは
# Arch ではない（pacman も decman も無い）ので、ここだけコンテナを使う。
#
# 使い方:
#   tests/container/run-integration.sh            # 実行して後片付けする
#   KEEP=1 tests/container/run-integration.sh     # コンテナを残して調査する
#   DECMAN_SRC=<path> ...                         # decman のソースを使い回す
#
# 同じディレクトリの付属物:
# - `pty-expect.py` — 確認プロンプトに 1 行ずつ答える pty ドライバ。コンテナへ
#   docker cp して使う。理由はそのファイルの冒頭と下の apply_* 関数を参照。
# - `fixture/` — systemd ステップ検証用の config / module（`.ts.in`）。
#
# 前提:
# - docker が sudo なしで使える
# - archlinux:latest が pull 済み（無ければ pull する）
# - ディスクの空きが 5GB 以上
#
# **systemd を PID 1 で起動する必要がある。** 素のコンテナでは
# `systemctl daemon-reload` が失敗し、decman の systemd プラグインが
# apply 全体を失敗させる（docs/decman-notes.md §検証環境）。
#
# コンテナ固有の都合（実装の都合ではない）:
# - **snapper を入れない。** Phase 3 の完了条件が「snapper が無い環境では
#   スナップショットを飛ばして警告を出す」なので、無い状態を作る必要がある。
# - **apply は `--only files` / `--only systemd` に絞る。** pacman ステップを
#   回すとコンテナ内の宣言外パッケージ（python や decman 自身を含む）が全部
#   削除される。この絞りは外さないこと。
# - **`/etc/resolv.conf` の bind mount を外してから apply する。** docker は
#   `/etc/resolv.conf` を bind mount するので、decman の `os.unlink` が EBUSY で
#   失敗して symlink を張れない。外した後は名前解決が死ぬので、ネットワークが
#   必要な処理は全部 apply より前に済ませる。
# - **リポジトリの units は、コンテナに入っていないパッケージのもの**
#   （NetworkManager.service など）。decman の `systemctl enable` は check=True
#   なので存在しないユニットで apply が落ちる。systemd ステップの検証は
#   `tests/container/fixture/` の構成をコンテナ内のコピーに置いて行う。
set -euo pipefail

CONTAINER="${CONTAINER:-dot-integration}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
FIXTURE_DIR="$HERE/fixture"
DECMAN_SRC="${DECMAN_SRC:-}"

# コンテナ内に置く pty ドライバのパス（下で docker cp する）。
PTYX=/usr/local/bin/pty-expect.py

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[32m  ✓ %s\033[0m\n' "$*"; }
note() { printf '\033[2m    %s\033[0m\n' "$*"; }
fail() { printf '\033[31m  ✗ %s\033[0m\n' "$*" >&2; exit 1; }

# 出力に文字列があることを要求する。$1=探す文字列 $2=出力 $3=失敗時のメッセージ
need() {
  if ! printf '%s\n' "$2" | grep -qF -- "$1"; then
    printf '%s\n' "$2" | tail -40 >&2
    fail "$3（期待した文字列: $1）"
  fi
}

# 出力に文字列が無いことを要求する。
deny() {
  if printf '%s\n' "$2" | grep -qF -- "$1"; then
    printf '%s\n' "$2" | tail -40 >&2
    fail "$3（出てはいけない文字列: $1）"
  fi
}

cleanup() {
  if [ "${KEEP:-0}" != "1" ]; then
    log "後片付け"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  else
    printf '\nコンテナ %s を残しました。調査後に docker rm -f %s してください。\n' \
      "$CONTAINER" "$CONTAINER"
  fi
}
trap cleanup EXIT

dex() { docker exec "$CONTAINER" bash -lc "$*"; }

# pty を割り当てて `dot apply` を走らせる。
#
# **答えをまとめて流し込んではいけない。** `dot apply` では複数のプロセスが
# 同じ端末から 1 行ずつ読む（dot 自身の確認 → decman の Proceed? →
# Remember this choice?）。`printf 'y\ny\ny\n' | script -qec ...` だと最初の
# 読み手が 3 行まとめて受け取り、`"y\ny\ny"` を「y ではない」と判定して
# 中止する（実測。tests/container/pty-expect.py の冒頭に記録した）。
# pty-expect.py はプロンプトが出てから 1 行ずつ答える。
#
# $1 = 作業ディレクトリ、$2 以降 = dot apply に渡す引数
#
# 初回の apply。decman の 2 つのプロンプトにも答える。
apply_with_decman_prompts() {
  local dir="$1"; shift
  dex "cd $dir && python3 $PTYX '[y/N]:=y\\n' 'Proceed?=y\\n' \
       'Remember this choice?=y\\n' -- ./bin/dot apply $* 2>&1"
}

# 2 回目以降の apply。decman のプロンプトは出ない想定なので答えを用意しない。
# もし出てしまったら pty-expect が無応答のまま待ち、タイムアウトで落ちる
# （検査が緩まないように、わざと黙って通さない）。
apply_quiet() {
  local dir="$1"; shift
  dex "cd $dir && python3 $PTYX '[y/N]:=y\\n' -- ./bin/dot apply $* 2>&1"
}

# ---------------------------------------------------------------------------
log "decman のソースを用意する"
# ---------------------------------------------------------------------------
if [ -z "$DECMAN_SRC" ]; then
  DECMAN_SRC="$(mktemp -d)/decman"
  git clone --depth 1 --branch 1.2.2 https://github.com/kiviktnm/decman.git "$DECMAN_SRC" 2>&1 | tail -1
fi
[ -f "$DECMAN_SRC/pyproject.toml" ] || fail "decman のソースが見つかりません: $DECMAN_SRC"
ok "decman: $DECMAN_SRC"

# ---------------------------------------------------------------------------
log "systemd 入りの Arch コンテナを起動する"
# ---------------------------------------------------------------------------
docker image inspect archlinux:latest >/dev/null 2>&1 || docker pull archlinux:latest
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$CONTAINER" --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock \
  archlinux:latest /usr/lib/systemd/systemd >/dev/null

for _ in $(seq 1 30); do
  if docker exec "$CONTAINER" systemctl is-system-running 2>/dev/null | \
     grep -qE 'running|degraded'; then
    break
  fi
  sleep 1
done
dex 'systemctl daemon-reload' || fail "daemon-reload が通らない。systemd が PID 1 で動いていない"
ok "systemd が動作（daemon-reload が成功）"

# ---------------------------------------------------------------------------
log "依存パッケージと bun を入れる"
# ---------------------------------------------------------------------------
# ミラーに到達できるかを先に確かめる。ここで固まると原因が分かりにくいので
# 短いタイムアウトで切り分ける。
if ! dex 'timeout 90 pacman -Sy >/tmp/sy.log 2>&1'; then
  dex 'tail -10 /tmp/sy.log' || true
  fail "pacman -Sy が 90 秒で完了しません。Arch のミラーに到達できていない可能性があります（環境側の問題）。ネットワークが復帰してから再実行してください。"
fi
ok "同期データベースを取得"

# 1 行で書くこと。この文字列は `bash -lc "... $PKGS ..."` に埋め込まれるので、
# 改行を入れると 2 行目が別のコマンドとして実行される（`pyalpm: command not found`）。
#
# snapper は**入れない**（Phase 3 の「snapper が無い環境」の検証のため）。
# sudo は dot が decman を起動するのに使う（V-7 の必須パッケージでもある）。
PKGS='python python-build python-installer python-wheel python-setuptools pyalpm python-requests devtools git less bun sudo'

# 失敗時に原因が見えるよう、出力を捨てずにログへ残す。一時的な
# ミラー障害に備えて 2 回まで再試行する。
installed=0
for attempt in 1 2; do
  if dex "timeout 600 pacman -S --noconfirm --needed $PKGS >/tmp/pm.log 2>&1"; then
    installed=1
    break
  fi
  printf '  (%d 回目のインストールが失敗。ログの末尾:)\n' "$attempt"
  dex 'tail -15 /tmp/pm.log' || true
  [ "$attempt" = "1" ] && printf '  再試行します...\n'
done
[ "$installed" = "1" ] || fail "pacman でのインストールに失敗（上のログを参照）"
dex 'command -v snapper >/dev/null' && fail "snapper が入っている（Phase 3 の検証条件を満たせない）"
ok "依存パッケージを導入（snapper は入れていない）"

# Phase 4 用の orphan を作っておく。依存として入れるので
# 「依存で入っているが何からも必要とされていない」= orphan になる。
# **ネットワークが必要なので apply より前に行う**（apply で /etc/resolv.conf を
# 置き換えると名前解決が死ぬ）。
#
# 2 種類を用意する:
#   (a) tree        — 単独の orphan。`pacman -Qqdtt` にそのまま出る
#   (b) fortune-mod — 依存で入れた orphan。その依存の recode は fortune-mod から
#                     だけ必要とされているので **再帰的な orphan** になる。
#                     `pacman -Qqdtt` は recode を取り逃がす（再帰が 1 段しか
#                     効かない。docs/system-queries.md §2.2）。
#
# (b) が無いと Phase 4 の「plan の候補を消していけば 0 件に収束する」が
# 「`-Qqdtt` を 1 回使うのでも通る」程度の検証になってしまう。plan が decman と
# 同じ再帰計算をしていることを確かめるために入れている。
dex 'pacman -S --asdeps --noconfirm tree fortune-mod >/dev/null 2>&1' \
  || fail "orphan 用のパッケージ（tree / fortune-mod）の導入に失敗"
dex 'pacman -Qq recode >/dev/null 2>&1' \
  || fail "fortune-mod の依存 recode が入っていない（再帰 orphan の前提が崩れた）"
dex 'pacman -Qqdtt | grep -qx tree' || fail "tree が orphan として見えていない"
dex 'pacman -Qqdtt | grep -qx fortune-mod' || fail "fortune-mod が orphan として見えていない"
# これは実装の検査ではなく**前提の固定**。`-Qqdtt` が recode まで拾うように
# pacman が変わったら、下の Phase 4 が「再帰を辿れているか」を検証できなく
# なるので、黙って検証力が落ちないように落とす。
dex 'pacman -Qqdtt | grep -qx recode' \
  && fail "pacman -Qqdtt が recode を拾っている（docs/system-queries.md §2.2 の前提が変わった）"
ok "orphan を用意（tree と、recode を伴う再帰 orphan の fortune-mod）"

# ---------------------------------------------------------------------------
log "decman 1.2.2 を入れる（PKGBUILD と同じ手順。makepkg は経由しない）"
# ---------------------------------------------------------------------------
docker cp "$DECMAN_SRC" "$CONTAINER:/decman-src" >/dev/null
dex 'cd /decman-src && for p in . plugins/decman-pacman plugins/decman-systemd plugins/decman-flatpak; do
       python -m build --wheel --no-isolation "$p" >/dev/null 2>&1 || exit 1
     done && python -m installer dist/*.whl plugins/*/dist/*.whl' \
  || fail "decman のビルド/インストールに失敗"

dex 'decman --help >/dev/null' || fail "decman が起動しない"
PLUGINS="$(dex 'python -c "import decman; print(\" \".join(sorted(decman.plugins.keys())))"')"
ok "decman 導入。検出されたプラグイン: $PLUGINS"
for p in pacman aur systemd; do
  case " $PLUGINS " in
    *" $p "*) ;;
    *) fail "$p プラグインが検出されていない" ;;
  esac
done
ok "pacman / aur / systemd プラグインがすべて有効"

# ---------------------------------------------------------------------------
log "リポジトリを持ち込んで dot build / dot check を走らせる"
# ---------------------------------------------------------------------------
# .state/ と state.json は持ち込まない（移行先では空から始まる。NF-8）。
TARBALL="$(mktemp /tmp/dot-repo-XXXXXX.tar)"
tar -cf "$TARBALL" -C "$REPO_ROOT" \
  --exclude='./.git' --exclude='./node_modules' --exclude='./.state' \
  --exclude='./state.json' .
docker exec -i "$CONTAINER" bash -lc 'mkdir -p /dot && tar -xf - -C /dot' < "$TARBALL"
rm -f "$TARBALL"

# プロンプトに 1 行ずつ答えるための pty ドライバ。/dot の外に置く
# （/dot-sys のコピーからも同じパスで使えるようにするため）。
docker cp "$HERE/pty-expect.py" "$CONTAINER:$PTYX" >/dev/null
# 空のパターンリストで `true` を動かして、pty が割り当てられることを確かめる。
dex "chmod +x $PTYX && python3 $PTYX -- true" \
  || fail "pty-expect.py が動かない（pty を割り当てられていない）"

# コンテナ内のユーザーを config.ts に合わせる。
dex 'id kakuraccho >/dev/null 2>&1 || useradd -m kakuraccho'
dex 'cd /dot && bun install' >/dev/null 2>&1 || fail "bun install に失敗"
dex 'cd /dot && ./bin/dot build' || fail "dot build に失敗"
ok "dot build が成功"

# dot check（tsc --noEmit + validate）。ここで通しておくと bunx のキャッシュも
# 温まるので、名前解決を落とした後でも Phase 4 の tsc が動く。
dex 'cd /dot && ./bin/dot check' || fail "dot check に失敗"
ok "dot check が成功"

# ---------------------------------------------------------------------------
log "Phase 2: version 不一致で明確なエラーになるか"
# ---------------------------------------------------------------------------
dex 'cd /dot && python - <<EOF
import json
s = json.load(open("state.json")); s["version"] = 99
json.dump(s, open("/tmp/bad-state.json", "w"))
EOF
mkdir -p /tmp/badsrc && cp source.py dot_loader.py /tmp/badsrc/ \
  && cp /tmp/bad-state.json /tmp/badsrc/state.json'

# 判定は decman 自身が出す英語のマーカーで行う。ローダーのメッセージは
# 日本語なので、文面に依存させない（当初 grep "version" で誤判定した）。
BAD_OUT="$(dex 'printf "y\nn\n" | decman --source /tmp/badsrc/source.py --only files --no-color 2>&1; echo "RC=$?"')"
BAD_RC="$(printf '%s\n' "$BAD_OUT" | sed -n 's/^RC=//p' | tail -1)"

need "Error raised manually in the source" "$BAD_OUT" "SourceError が送出されていない"
need "99" "$BAD_OUT" "エラーに実際の version 値が含まれていない"
[ "$BAD_RC" = "1" ] || fail "version 不一致なのに exit コードが 1 でない（実際: $BAD_RC）"
ok "version 不一致が SourceError + exit 1 で止まる"

# 不正な state では何も配置されないこと（version チェックが流し込みより前にある）
dex 'test ! -e /home/kakuraccho/.config/hypr' \
  || fail "version 不一致なのにファイルが配置されている"
ok "不正な state では何も配置されない"

# ---------------------------------------------------------------------------
log "Phase 2: プラグインが無いとき SourceError になるか（decman.aur is None を実際に再現）"
# ---------------------------------------------------------------------------
# aur プラグインの available() は pacman / git / mkarchroot の 3 つを見る。
# mkarchroot（devtools）を PATH から隠すと decman.aur が実際に None になる。
# スタブを渡すのではなく、**本物の decman で再現する**（Phase 2 の完了条件）。
dex 'test -x /usr/bin/mkarchroot' || fail "mkarchroot が無い（devtools が入っていない）"
dex 'mv /usr/bin/mkarchroot /usr/bin/mkarchroot.hidden'
NOAUR_OUT="$(dex 'printf "y\nn\n" | decman --source /dot/source.py --only files --no-color 2>&1; echo "RC=$?"')"
NOAUR_RC="$(printf '%s\n' "$NOAUR_OUT" | sed -n 's/^RC=//p' | tail -1)"
dex 'mv /usr/bin/mkarchroot.hidden /usr/bin/mkarchroot'

need "Error raised manually in the source" "$NOAUR_OUT" "プラグイン None が SourceError になっていない"
need "decman.aur is None" "$NOAUR_OUT" "どのプラグインが None なのかを名指ししていない"
need "mkarchroot" "$NOAUR_OUT" "足りないコマンド名がエラーに出ていない"
need "devtools" "$NOAUR_OUT" "足りないコマンドを提供するパッケージ名がエラーに出ていない"
[ "$NOAUR_RC" = "1" ] || fail "プラグイン None なのに exit コードが 1 でない（実際: $NOAUR_RC）"
ok "decman.aur is None を実機で再現し、コマンド名付き SourceError + exit 1 で止まる"
dex 'test ! -e /home/kakuraccho/.config/hypr' \
  || fail "プラグイン不足で止まるべきところでファイルが配置されている"

# mkarchroot を戻したので aur プラグインが復活していること
dex 'python -c "import decman, sys; sys.exit(0 if decman.aur is not None else 1)"' \
  || fail "mkarchroot を戻しても decman.aur が None のまま"
ok "mkarchroot を戻すと decman.aur が復活する"

# ---------------------------------------------------------------------------
log "Phase 3: dot plan が動くか（pacman 問い合わせを含む）"
# ---------------------------------------------------------------------------
PLAN_OUT="$(dex 'cd /dot && ./bin/dot plan 2>&1')" || { printf '%s\n' "$PLAN_OUT"; fail "dot plan に失敗"; }
printf '%s\n' "$PLAN_OUT" | tail -15

need "pacman -Syu" "$PLAN_OUT" "plan が 'pacman -Syu を実行する' 旨を表示していない"
need "まとめ" "$PLAN_OUT" "plan のまとめが出ていない"
ok "dot plan が動作し、pacman -Syu の注意を表示する"

# 初回なので applied.json が無い旨が出ること
need "applied.json" "$PLAN_OUT" "初回であることの表示が出ていない"
ok "初回（applied state なし）として表示される"

# orphan が削除候補に出ていること。plan が orphan を拾えているかの確認。
need "削除候補" "$PLAN_OUT" "削除候補の件数が表示されていない"
for p in tree fortune-mod recode; do
  printf '%s\n' "$PLAN_OUT" | grep -qE "^  - $p 削除\$" || {
    printf '%s\n' "$PLAN_OUT" | grep -E '削除' | head -20
    fail "orphan の $p が削除候補に出ていない"
  }
done
# recode は `pacman -Qqdtt` には出ない（上で確認済み）。plan がそれを拾えて
# いるということは、decman と同じ再帰的な orphan 計算が実機で動いている。
ok "orphan が削除候補として出る（再帰 orphan の recode も。-Qqdtt では届かない）"

# ---------------------------------------------------------------------------
log "Phase 3: 確認で N なら何も変更されない（NF-1）"
# ---------------------------------------------------------------------------
# tty を割り当てない = 対話的に確認が取れない → 安全側に倒れて中止するはず。
ABORT_OUT="$(dex 'cd /dot && ./bin/dot apply --only files --no-snapshot 2>&1')"
need "中止" "$ABORT_OUT" "非対話時に中止していない"
dex 'test ! -e /dot/.state/applied.json' || fail "中止したのに applied.json が作られている"
dex 'test ! -e /home/kakuraccho/.config/hypr' || fail "中止したのにファイルが配置されている"
# decman を起動していないこと。store.json の有無では判定できない（Phase 2 の
# 検証で decman を走らせているので既にある）。apply が decman を起動するときに
# 必ず出す実行コマンドの表示が無いことで見る。
deny "実行:" "$ABORT_OUT" "中止したのに decman を起動している"
dex 'test ! -e /dot/.state/source-path.json' || fail "中止したのに source の記録が作られている"
ok "非対話時は中止し、decman を起動しない"

# 上は「端末が無い」経路。Phase 3 の完了条件は「**確認で N と答えたら**何も
# 変更されない」なので、pty を割り当てて実際に n と答える場合も見る。
NO_OUT="$(dex "cd /dot && python3 $PTYX '[y/N]:=n\\n' -- ./bin/dot apply --only files 2>&1")"
need "中止" "$NO_OUT" "N と答えたのに中止していない"
deny "実行:" "$NO_OUT" "N と答えたのに decman を起動している"
dex 'test ! -e /dot/.state/applied.json' || fail "N と答えたのに applied.json が作られている"
dex 'test ! -e /dot/.state/source-path.json' || fail "N と答えたのに source の記録が作られている"
dex 'test ! -e /home/kakuraccho/.config/hypr' || fail "N と答えたのにファイルが配置されている"
dex 'test ! -e /etc/docker/daemon.json' || fail "N と答えたのにファイルが配置されている"
ok "確認で N と答えると何も変更されない"

# ---------------------------------------------------------------------------
log "Phase 3: /etc/resolv.conf の bind mount を外す（コンテナ固有の準備）"
# ---------------------------------------------------------------------------
# docker は /etc/resolv.conf を bind mount するので decman の os.unlink が
# EBUSY で失敗する。--privileged なので umount できる。
# **これ以降は名前解決が効かない**（symlink 先の /run/systemd/resolve/... は
# systemd-resolved が動いていないと作られない）。
dex 'findmnt -n /etc/resolv.conf >/dev/null && umount /etc/resolv.conf || true'
dex 'findmnt -n /etc/resolv.conf >/dev/null' && fail "/etc/resolv.conf の bind mount が外れていない"
# リンク先（/run/systemd/resolve/stub-resolv.conf）が在るかどうかは、コンテナで
# systemd-resolved が動いているかで変わる。**decman はリンク先の存在を見ない**ので
# どちらでも symlink は張られる。どちらだったかは記録だけしておく。
if dex 'test -e /run/systemd/resolve/stub-resolv.conf'; then
  note "リンク先は存在する（このコンテナでは systemd-resolved が動いている）"
else
  note "リンク先は存在しない（存在しないリンク先でも張れることの確認になる）"
fi
ok "bind mount を外した（以降ネットワークは使わない）"

# ---------------------------------------------------------------------------
log "Phase 3: dot apply（files のみ）が通るか"
# ---------------------------------------------------------------------------
# リポジトリの units はコンテナに無いパッケージのものなので systemd ステップは
# 回せない（decman の systemctl enable は check=True）。systemd ステップは
# 後段の fixture で検証する。
# 確認プロンプトに答えるため pty を割り当てる。答えるのは 3 つ:
# dot の確認 / decman の Proceed? / decman の Remember this choice?
APPLY_OUT="$(apply_with_decman_prompts /dot --only files)" \
  || { printf '%s\n' "$APPLY_OUT" | tail -40; fail "dot apply が 0 以外で終了した"; }
printf '%s\n' "$APPLY_OUT" | tail -15

dex 'test -f /dot/.state/applied.json' \
  || { printf '%s\n' "$APPLY_OUT" | tail -40; fail ".state/applied.json が作られていない"; }
ok ".state/applied.json が更新された"

need "初回なので --source を渡します" "$APPLY_OUT" "初回に --source を渡す判断が出ていない"
need "Proceed?" "$APPLY_OUT" "decman の確認プロンプトが出ていない（--source が渡っていない）"
ok "初回は --source を渡し、decman が 2 回確認する"

# snapper が無い環境でスナップショットを飛ばして警告を出すこと（Phase 3 完了条件）
need "snapper が見つかりません" "$APPLY_OUT" "snapper 不在の警告が出ていない"
ok "snapper が無い環境では警告を出してスナップショットを飛ばす"

dex 'test -f /home/kakuraccho/.config/hypr/hyprland.conf' || fail "dirs のファイルが配置されていない"
dex 'test -f /home/kakuraccho/.config/hypr/binds.conf' || fail "dirs のツリーが再現されていない"
dex 'stat -c "%U" /home/kakuraccho/.config/hypr/hyprland.conf | grep -q kakuraccho' \
  || fail "home 配下の owner が kakuraccho になっていない"
dex 'stat -c "%U" /home/kakuraccho/.config | grep -q kakuraccho' \
  || fail "自動で作られた親ディレクトリの owner が kakuraccho になっていない"
ok "dirs のファイルが owner 付きで配置された"

dex 'test -f /home/kakuraccho/.config/waybar/config.jsonc' || fail "files のファイルが配置されていない"
dex 'grep -q "wifi.backend=iwd" /etc/NetworkManager/conf.d/wifi-backend.conf' \
  || fail "content 指定のファイルが配置されていない"
ok "files（src / content の両方）が配置された"

MODE640="$(dex 'stat -c "%a" /etc/snapper/configs/root')"
[ "$MODE640" = "640" ] || fail "mode 0640 の指定が効いていない（実際: $MODE640）"
ok "mode の指定が配置先に反映される（0640）"

dex 'test -L /etc/resolv.conf' || fail "symlink が作られていない"
dex 'readlink /etc/resolv.conf | grep -qx "/run/systemd/resolve/stub-resolv.conf"' \
  || fail "symlink のリンク先が宣言と違う"
ok "symlink が宣言どおり作られた（リンク先の存在は見ない）"

# umask 022 が効いて、作られたディレクトリが world-writable になっていないこと
HYPRMODE="$(dex 'stat -c "%a" /home/kakuraccho/.config')"
[ "$HYPRMODE" = "755" ] \
  || fail "~/.config の mode が 755 でない（umask 022 が効いていない。実際: $HYPRMODE）"
ok "作られたディレクトリが umask 022 どおり（mode=$HYPRMODE）"

# ---------------------------------------------------------------------------
log "Phase 3: decman の store と applied.json のずれを警告するか"
# ---------------------------------------------------------------------------
# `--only files` で走らせたので systemd ステップは動いておらず、decman の store に
# systemd_units が無い。一方 applied.json には宣言したユニットが入っている。
# これは「apply が途中で失敗した」状態と同じなので plan が警告するはず。
DIVERGE="$(dex 'cd /dot && ./bin/dot plan 2>&1')"
need "decman が記録していないユニット" "$DIVERGE" "store と applied.json のずれを警告していない"
ok "store と applied.json のずれを plan で警告する"

# dir 配下のファイルは applied.json に個別に出てこないが、store の all_files には
# 入っている。これを「ずれ」と誤判定していないこと。
deny "宣言から辿れないファイル" "$DIVERGE" "dir 配下のファイルをずれと誤判定している"
ok "dir 配下のファイルをずれと誤判定しない"

# ---------------------------------------------------------------------------
log "Phase 3: apply 後の plan に files / units の差分が残らない（冪等性）"
# ---------------------------------------------------------------------------
# pacman / aur ステップを飛ばしているのでパッケージの差分は残る。
# ここで確認するのは files / dirs / symlinks と units が収束していること。
deny "ファイル・ディレクトリ・リンク" "$DIVERGE" \
  "apply 後の plan に files/dirs/symlinks の差分が残っている"
deny "systemd ユニット" "$DIVERGE" "apply 後の plan にユニットの差分が残っている"
deny "ユーザーユニット" "$DIVERGE" "apply 後の plan にユーザーユニットの差分が残っている"
ok "apply 後の plan に files / units の差分が無い（パッケージ差分だけが残る）"

# ---------------------------------------------------------------------------
log "Phase 3: 2 回目の apply は --source なしで、プロンプトも出ない"
# ---------------------------------------------------------------------------
APPLY2="$(apply_quiet /dot --only files --no-snapshot)" \
  || { printf '%s\n' "$APPLY2" | tail -40; fail "2 回目の dot apply が 0 以外で終了した"; }
need "前回と同じ source" "$APPLY2" "2 回目に --source を省く判断が出ていない"
deny "Proceed?" "$APPLY2" "2 回目なのに decman が確認プロンプトを出している"
need "--no-snapshot が指定されました" "$APPLY2" "--no-snapshot の表示が出ていない"
ok "2 回目以降は --source を渡さず、プロンプトも出ない"

# ---------------------------------------------------------------------------
log "Phase 4: dot import が modules/imported.ts を生成するか"
# ---------------------------------------------------------------------------
dex 'cd /dot && test ! -e modules/imported.ts' || fail "imported.ts が既にある（前提が崩れている）"
dex 'cd /dot && ./bin/dot import' || fail "dot import に失敗"
ok "dot import が modules/imported.ts を生成"

# 生成物が有効な TS であること（FR-8: dot check を通る）
dex 'cd /dot && bunx tsc --noEmit' || fail "生成された imported.ts が型チェックを通らない"
ok "生成物が tsc を通る"

# 2 回目は上書きせずエラーになること
if dex 'cd /dot && ./bin/dot import' >/dev/null 2>&1; then
  fail "既存の imported.ts を上書きしてしまった"
fi
ok "既存ファイルがあるときは上書きせずエラーにする"

# orphan が配列ではなくコメントとして出ていること
dex 'cd /dot && grep -qF "//     \"tree\"," modules/imported.ts' \
  || fail "orphan（tree）がコメントとして記録されていない"
if dex 'cd /dot && grep -qE "^    \"tree\",$" modules/imported.ts'; then
  fail "orphan（tree）が pacman 配列に入ってしまっている"
fi
ok "orphan がコメントとして記録され、配列には入らない"

# 明示インストールのパッケージは配列に入っていること
dex 'cd /dot && grep -qE "^    \"bun\",$" modules/imported.ts' \
  || fail "明示インストールのパッケージが配列に入っていない"
ok "明示インストールのパッケージは配列に入る"

# ---------------------------------------------------------------------------
log "Phase 4: imported を足すと、残るのは orphan だけになる"
# ---------------------------------------------------------------------------
dex 'cd /dot && python - <<EOF
import pathlib
p = pathlib.Path("config.ts")
s = p.read_text()
s = s.replace(
    "import base from \"./modules/system/base.ts\";",
    "import base from \"./modules/system/base.ts\";\nimport imported from \"./modules/imported.ts\";",
)
s = s.replace("    base,", "    base,\n    imported,")
p.write_text(s)
EOF'
dex 'cd /dot && ./bin/dot build' || fail "imported を足した build に失敗"

PLAN3="$(dex 'cd /dot && ./bin/dot plan 2>&1')"

# plan の出力から削除候補のパッケージ名を取り出す（render.ts の
# `  - <名前> 削除` という行）。
candidates() { printf '%s\n' "$1" | sed -n 's/^  - \([a-z0-9@._+-]\{1,\}\) 削除$/\1/p' | sort -u; }

CANDS3="$(candidates "$PLAN3")"
# orphan を掃除していないので削除候補が残るのが正しい挙動（FR-8 / Phase 4）。
need "削除候補" "$PLAN3" "orphan が残っているのに削除候補が 0 件になっている"
[ -n "$CANDS3" ] || fail "削除候補の件数は出ているのに、削除される行が 1 つも無い"
for p in tree fortune-mod recode; do
  printf '%s\n' "$CANDS3" | grep -qx "$p" \
    || { printf '%s\n' "$CANDS3"; fail "用意した orphan（$p）が削除候補に入っていない"; }
done
note "残っている削除候補: $(printf '%s ' $CANDS3)"

# **残っている候補が全部 orphan（= 明示インストールではない）であること。**
# ここが explicit を含むなら import の取りこぼしで、掃除してはいけない。
printf '%s\n' "$CANDS3" | docker exec -i "$CONTAINER" bash -lc 'sort -u > /tmp/cands.txt'
if dex 'pacman -Qqe | sort -u > /tmp/explicit.txt; comm -12 /tmp/cands.txt /tmp/explicit.txt | grep -q .'; then
  dex 'comm -12 /tmp/cands.txt /tmp/explicit.txt'
  fail "明示インストールのパッケージが削除候補に残っている（import が取りこぼしている）"
fi
ok "import 後に残る削除候補は orphan だけ（掃除しなければ 0 件にならない。FR-8）"

# ---------------------------------------------------------------------------
log "Phase 4: orphan を掃除すると削除候補が 0 件になる"
# ---------------------------------------------------------------------------
# 掃除は **dot plan が出す削除候補** を使う。`pacman -Qqdtt` 1 回では再帰的な
# orphan を取り逃がす（docs/system-queries.md §2.2 で実測済み）。
# plan の候補は decman の orphan の定義と一致しているので、これを消していけば
# 0 件に収束するはず。収束しなければ実装の不整合なので落とす。
converged=0
for pass in 1 2 3 4 5; do
  PLAN_LOOP="$(dex 'cd /dot && ./bin/dot plan 2>&1')"
  LOOP_CANDS="$(candidates "$PLAN_LOOP")"
  if [ -z "$LOOP_CANDS" ]; then converged=1; break; fi

  # 消す前に、候補が明示インストールでないことを毎回確かめる。
  printf '%s\n' "$LOOP_CANDS" | docker exec -i "$CONTAINER" bash -lc 'sort -u > /tmp/cands.txt'
  if dex 'pacman -Qqe | sort -u > /tmp/explicit.txt; comm -12 /tmp/cands.txt /tmp/explicit.txt | grep -q .'; then
    dex 'comm -12 /tmp/cands.txt /tmp/explicit.txt'
    fail "明示インストールのパッケージを掃除しようとしている（$pass 回目）"
  fi

  note "$pass 回目の掃除: $(printf '%s ' $LOOP_CANDS)"
  dex "pacman -Rns --noconfirm $(printf '%s ' $LOOP_CANDS) >/dev/null 2>&1" \
    || fail "orphan の掃除（pacman -Rns）に失敗（$pass 回目）"
done

[ "$converged" = "1" ] \
  || fail "5 回掃除しても plan の削除候補が空にならなかった（orphan 計算が収束していない）"

# 用意した orphan が実際に消えていること（掃除が効いている確認）。
# recode は `pacman -Qqdtt` には出なかったもの。plan の候補経由でしか
# 消せないので、ここが消えていれば再帰計算が実機で効いている証拠になる。
for p in tree fortune-mod recode; do
  dex "pacman -Qq $p >/dev/null 2>&1" && fail "orphan の $p が消えていない"
done
ok "orphan を掃除した（recode も含め、plan の削除候補が空になるまで繰り返した）"

PLAN4="$(dex 'cd /dot && ./bin/dot plan 2>&1')"
printf '%s\n' "$PLAN4" | grep -A4 "まとめ" || true
deny "削除候補" "$PLAN4" "orphan を掃除したのに削除候補が残っている"
CANDS4="$(candidates "$PLAN4")"
[ -z "$CANDS4" ] || { printf '%s\n' "$CANDS4"; fail "削除候補の行が残っている"; }
# `pacman -Qqdtt` でも orphan が無いこと（README の手順と一致していること）
dex 'test -z "$(pacman -Qqdtt 2>/dev/null || true)"' \
  || { dex 'pacman -Qqdtt'; fail "plan は 0 件だが pacman -Qqdtt に orphan が残っている"; }
ok "orphan 掃除後の plan に削除候補が無い（Phase 4 完了条件）"

# ---------------------------------------------------------------------------
log "Phase 3（続き）: systemd ステップが通るか（fixture の構成で検証）"
# ---------------------------------------------------------------------------
# リポジトリ本体の units はコンテナに無いパッケージのものなので、ここだけ
# fixture の config に差し替えたコピー（/dot-sys）で検証する。
# **最後に実行する**: decman の store の source_file が /dot-sys/source.py に
# 変わるので、/dot 側の「2 回目は --source なし」の検証より後でなければならない。
[ -f "$FIXTURE_DIR/config.ts.in" ] || fail "fixture が無い: $FIXTURE_DIR"

dex 'mkdir -p /etc/systemd/system /etc/systemd/user
cat > /etc/systemd/system/dot-test.service <<EOF
[Unit]
Description=dot integration test unit
[Service]
Type=oneshot
ExecStart=/usr/bin/true
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/user/dot-test-user.service <<EOF
[Unit]
Description=dot integration test user unit
[Service]
Type=oneshot
ExecStart=/usr/bin/true
RemainAfterExit=yes
[Install]
WantedBy=default.target
EOF
systemctl daemon-reload'
dex 'systemctl is-enabled dot-test.service 2>&1 | grep -qx disabled' \
  || fail "テスト用ユニットが disabled で始まっていない"

# **`docker cp` の宛先に `/tmp` を使わないこと。** このコンテナは systemd を
# PID 1 で動かしているので `tmp.mount` が `/tmp` に tmpfs をかぶせている。
# `docker cp` はその下のディレクトリに書くため、コンテナ内からは見えない
# （実測: cp 直後に `ls /tmp/...` が No such file or directory）。
dex 'mkdir -p /fixture'
docker cp "$FIXTURE_DIR/config.ts.in" "$CONTAINER:/fixture/config.ts" >/dev/null
docker cp "$FIXTURE_DIR/units.ts.in" "$CONTAINER:/fixture/units.ts" >/dev/null
docker cp "$FIXTURE_DIR/units-empty.ts.in" "$CONTAINER:/fixture/units-empty.ts" >/dev/null
dex 'test -f /fixture/config.ts && test -f /fixture/units.ts && test -f /fixture/units-empty.ts' \
  || fail "fixture をコンテナに持ち込めていない"

dex 'rm -rf /dot-sys && cp -a /dot /dot-sys && rm -rf /dot-sys/.state \
     && cp /fixture/config.ts /dot-sys/config.ts \
     && cp /fixture/units.ts /dot-sys/modules/units.ts' \
  || fail "fixture の配置に失敗"

dex 'cd /dot-sys && ./bin/dot build' || fail "fixture の build に失敗"
SYS_APPLY="$(apply_with_decman_prompts /dot-sys --only systemd --no-snapshot)" \
  || { printf '%s\n' "$SYS_APPLY" | tail -40; fail "systemd ステップの apply が 0 以外で終了した"; }
printf '%s\n' "$SYS_APPLY" | tail -12

dex 'systemctl is-enabled dot-test.service | grep -qx enabled' \
  || fail "system ユニットが有効化されていない"
ok "system ユニットが有効化された"
dex 'systemctl --user -M kakuraccho@ is-enabled dot-test-user.service | grep -qx enabled' \
  || fail "user ユニットが有効化されていない（systemctl --user -M user@）"
ok "user ユニットが有効化された（linger なしで通る）"

# 宣言から外すと無効化されること（applied state 基準の disable）
dex 'cp /fixture/units-empty.ts /dot-sys/modules/units.ts && cd /dot-sys && ./bin/dot build' \
  || fail "fixture（空）の build に失敗"
SYS_PLAN="$(dex 'cd /dot-sys && ./bin/dot plan 2>&1')"
need "無効化" "$SYS_PLAN" "宣言から外したユニットが plan で無効化として出ていない"
SYS_APPLY2="$(apply_quiet /dot-sys --only systemd --no-snapshot)" \
  || { printf '%s\n' "$SYS_APPLY2" | tail -40; fail "無効化の apply が 0 以外で終了した"; }
dex 'systemctl is-enabled dot-test.service 2>&1 | grep -qx disabled' \
  || fail "宣言から外した system ユニットが無効化されていない"
dex 'systemctl --user -M kakuraccho@ is-enabled dot-test-user.service 2>&1 | grep -qx disabled' \
  || fail "宣言から外した user ユニットが無効化されていない"
ok "宣言から外したユニットが無効化される"

log "完了"
ok "すべての検査を通過しました"
