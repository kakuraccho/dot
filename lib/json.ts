/**
 * 決定的な JSON 出力（NF-4）。
 *
 * JS のオブジェクトはキーの挿入順を保つので、そのまま JSON.stringify すると
 * 宣言の順番で出力が変わってしまう。キーを再帰的にソートして正規化する。
 */

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function sortKeys(value: unknown): Json {
  if (value === null || typeof value !== "object") {
    return value as Json;
  }

  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }

  const out: { [k: string]: Json } = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    // undefined のキーは落とす。「未指定」はキーを省くことで表す。
    if (v === undefined) continue;
    out[key] = sortKeys(v);
  }
  return out;
}

/** キーをソートし、末尾に改行を付けて返す。同じ入力なら必ず同じバイト列になる。 */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value), null, 2) + "\n";
}
