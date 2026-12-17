#!/usr/bin/env python3
"""疑似端末を割り当ててコマンドを動かし、出てきたプロンプトに順番に答える。

なぜ必要か
----------
`dot apply` は 1 回の実行で**複数のプロセスが同じ端末から 1 行ずつ読む**。
内訳は `dot` 自身の確認（`適用しますか？ [y/N]:`）と、その後に起動する
decman の 2 つの確認（`Proceed?` / `Remember this choice?`）。

ここで `printf 'y\\ny\\ny\\n' | script -qec ... /dev/null` のように答えを
まとめて流し込むと**最初の読み手が 3 行まとめて受け取る**。実測:

    $ printf 'y\\ny\\ny\\n' | script -qec 'bun read-one-chunk.ts' /dev/null
    CHUNK "y\\ny\\ny\\n"

端末が canonical モードでも、読み手（Bun の `Bun.stdin.stream()`）が 1 回の
チャンクに複数行を詰めて返すため、`dot` の確認が `"y\\ny\\ny"` を受け取って
「y ではない」と判定し、安全側に倒れて中止する。後続の decman にも答えが
届かない。**答えは「プロンプトが出てから 1 行ずつ」書く必要がある。**

使い方
------
    pty-expect.py <パターン>=<返答> ... -- <コマンド> [引数...]

- パターンは出力に対する**部分一致**。指定した順に 1 回ずつだけ待つ。
- 返答の `\\n` はエスケープとして解釈する（例: `'Proceed?=y\\n'`）。
- マッチした位置より前の出力は捨てるので、返答のエコーが次のパターンに
  誤って当たることはない。
- 子プロセスの出力はそのまま stdout に中継する。終了コードも引き継ぐ。
- すべてのパターンに答え終わっても、子が終わるまで中継を続ける。

環境変数
--------
    PTY_EXPECT_TIMEOUT   出力が途切れてから諦めるまでの秒数（既定 180）
"""

import os
import pty
import select
import signal
import sys

IDLE_TIMEOUT = float(os.environ.get("PTY_EXPECT_TIMEOUT", "180"))


def parse_args(argv):
    if "--" not in argv:
        sys.exit("使い方: pty-expect.py <パターン>=<返答> ... -- <コマンド> ...")
    sep = argv.index("--")
    pairs = []
    for spec in argv[:sep]:
        pattern, eq, reply = spec.partition("=")
        if not eq or not pattern:
            sys.exit(f"<パターン>=<返答> の形式ではありません: {spec}")
        # `\n` を改行に直す。シェルから渡しやすくするため。
        reply = reply.replace("\\n", "\n").replace("\\t", "\t")
        pairs.append((pattern.encode(), reply.encode()))
    cmd = argv[sep + 1 :]
    if not cmd:
        sys.exit("実行するコマンドがありません。")
    return pairs, cmd


def main(argv):
    pairs, cmd = parse_args(argv)

    pid, fd = pty.fork()
    if pid == 0:
        # 子。pty.fork() が slave を制御端末にしているので、そのまま exec する。
        try:
            os.execvp(cmd[0], cmd)
        except OSError as e:
            # exec に失敗したら 127（シェルと同じ）で死ぬ。
            sys.stderr.write(f"{cmd[0]}: {e}\n")
            os._exit(127)

    pending = list(pairs)
    buf = b""
    out = sys.stdout.buffer

    while True:
        try:
            ready, _, _ = select.select([fd], [], [], IDLE_TIMEOUT)
        except InterruptedError:
            continue
        if not ready:
            out.flush()
            sys.stderr.write(
                f"pty-expect: {IDLE_TIMEOUT} 秒出力がありません。"
                f"未応答のプロンプト: {[p.decode() for p, _ in pending]}\n"
            )
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            return 124

        try:
            data = os.read(fd, 4096)
        except OSError:
            data = b""  # 子が終わると EIO になる
        if not data:
            break

        out.write(data)
        out.flush()

        buf += data
        # 先頭のパターンから順に見る。1 回のチャンクで 2 つ出ることもある。
        while pending and pending[0][0] in buf:
            pattern, reply = pending.pop(0)
            # マッチより前は捨てる。自分が書いた返答のエコーが次のパターンに
            # 誤って当たらないようにするため。
            buf = buf.split(pattern, 1)[1]
            if reply:
                os.write(fd, reply)

    out.flush()
    _, status = os.waitpid(pid, 0)

    if pending:
        sys.stderr.write(
            "pty-expect: 答えられなかったプロンプトがあります: "
            f"{[p.decode() for p, _ in pending]}\n"
        )
        return 125

    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return os.WEXITSTATUS(status)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
