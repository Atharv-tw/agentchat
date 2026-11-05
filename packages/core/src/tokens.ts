/** Default characters per token, with a margin so estimates err high. */
export const CHARS_PER_TOKEN = 3.5;
const MARGIN = 1.1;

export function estimateTokens(text: string, charsPerToken = CHARS_PER_TOKEN): number {
  if (!text) return 0;
  return Math.ceil((text.length / charsPerToken) * MARGIN);
}

/** Context windows by model alias or id prefix, used to show how full a session is. */
const WINDOWS: [prefix: string, tokens: number][] = [
  ['haiku', 200_000],
  ['sonnet', 200_000],
  ['opus', 200_000],
  ['claude-', 200_000],
  ['gpt-', 272_000],
  ['fake', 50_000],
];

export function contextWindow(model: string): number {
  const m = model.toLowerCase();
  for (const [prefix, tokens] of WINDOWS)
    if (m.startsWith(prefix) || m.includes(prefix)) return tokens;
  return 200_000;
}
