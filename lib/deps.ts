/**
 * `PlanDeps` の実装（本物のファイルシステムを見る版）。
 *
 * lib/plan.ts は純粋関数なので、副作用はここに閉じる（NF-7）。
 * テストでは PlanDeps を手で組むので、このファイルはテスト対象ではない。
 */
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { PlanDeps } from "./types.ts";

/** ENOENT / EACCES を区別したいので、エラーコードを取り出す。 */
function errCode(e: unknown): string | undefined {
  return (e as { code?: string } | undefined)?.code;
}

/** ディレクトリを再帰的にたどってファイルの相対パスを集める。 */
function walk(root: string): string[] | null {
  const out: string[] = [];

  const visit = (dir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      const code = errCode(e);
      if (code === "ENOENT") return true; // 無いだけ。空として扱う
      return false; // EACCES など。読めない
    }

    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // シンボリックリンクのディレクトリはたどらない（ループを避ける）。
        if (!visit(full)) return false;
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        out.push(relative(root, full));
      }
    }
    return true;
  };

  if (!visit(root)) return null;
  out.sort();
  return out;
}

export const fsDeps: PlanDeps = {
  readSrc(absPath: string): Uint8Array | null {
    try {
      return new Uint8Array(readFileSync(absPath));
    } catch {
      return null;
    }
  },

  readTarget(absPath: string) {
    try {
      return { kind: "ok" as const, bytes: new Uint8Array(readFileSync(absPath)) };
    } catch (e) {
      const code = errCode(e);
      if (code === "ENOENT") return { kind: "missing" as const };
      // EACCES / EISDIR / EPERM など。読めないので「不明」として扱い、
      // plan では「要 sudo」と表示する。
      return { kind: "unreadable" as const };
    }
  },

  listSrcFiles(absDir: string): string[] {
    // src は必ずリポジトリ内なので読めるはず。読めなければ空扱い
    // （src が無いこと自体は V-5 が build 時に落としている）。
    return walk(absDir) ?? [];
  },

  listTargetFiles(absDir: string): string[] | null {
    try {
      // ディレクトリでないものが置かれている場合は列挙できない。
      const st = statSync(absDir);
      if (!st.isDirectory()) return null;
    } catch (e) {
      if (errCode(e) === "ENOENT") return [];
      return null;
    }
    return walk(absDir);
  },

  readLink(absPath: string): string | null {
    try {
      return readlinkSync(absPath);
    } catch {
      return null;
    }
  },
};
