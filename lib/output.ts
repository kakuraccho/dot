/** 端末出力のヘルパー。色は TTY でないときと NO_COLOR のときに外す。 */

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const red = (s: string) => paint("31", s);
export const green = (s: string) => paint("32", s);
export const yellow = (s: string) => paint("33", s);
export const cyan = (s: string) => paint("36", s);
export const dim = (s: string) => paint("2", s);
export const bold = (s: string) => paint("1", s);

export function die(msg: string): never {
  console.error(`${red("エラー")}: ${msg}`);
  process.exit(1);
}

export function warn(msg: string): void {
  console.error(`${yellow("警告")}: ${msg}`);
}

/**
 * y/N の確認。既定は No（NF-1）。
 *
 * `--yes` のようなフラグは v1 では作らない。削除を伴う apply は必ず
 * 人間が目で見て答える。
 */
export async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    warn("対話的な端末ではないため確認を取れません。中止します。");
    return false;
  }

  process.stdout.write(`${bold(question)} [y/N]: `);

  for await (const chunk of Bun.stdin.stream()) {
    const answer = new TextDecoder().decode(chunk).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  }
  return false;
}
