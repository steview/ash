const MAX = 160;

/** Text on one line, cut to a readable length. */
export function short(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > MAX ? `${one.slice(0, MAX - 1)}…` : one;
}
