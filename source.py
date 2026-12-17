"""decman に渡すシム。**このファイルは触らない。**

ロジックは隣の dot_loader.py にある。なぜ 2 つに分けているか
（docs/decman-notes.md §B で実験確認済み）:

decman は source を `exec(content)` で、しかも関数のローカルスコープで読む。
そのため、

1. **`__file__` が decman の app.py を指す。** このファイルの場所を取れないので、
   `source.py` の中で `__file__` を使ってはいけない。state.json の場所は
   普通に import される dot_loader.py 側の `__file__` から解決する。
2. このファイルのトップレベルで定義した名前（変数・import）が、同じファイル内の
   関数本体・クラス本体から見えない（`name '...' is not defined` になる）。

decman は exec の直前に source のあるディレクトリへ chdir し `sys.path` に "."
を足すので、素の `import` だけは問題なく通る。つまりシム 1 枚を挟めば上の罠を
全部回避でき、dot_loader.py 側では普通の Python が書ける（単体テストもできる）。
"""

import dot_loader

dot_loader.main()
