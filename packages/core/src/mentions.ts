const MENTION = /(^|[^\w@])@([a-z0-9][a-z0-9_-]{0,31})/gi;

/** Removes fenced and inline code so `@x` inside code is not a mention. */
function stripCode(body: string): string {
  return body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

/** Returns the lower-cased names mentioned in a message, first mention first, no repeats. */
export function parseMentions(body: string): string[] {
  const seen = new Set<string>();
  for (const match of stripCode(body).matchAll(MENTION)) {
    const name = match[2]?.toLowerCase();
    if (name) seen.add(name);
  }
  return [...seen];
}
