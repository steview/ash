/**
 * Bitbucket shows HTML as plain text, so what Ash writes for a code host is
 * put in Markdown that Bitbucket can show, and Ash's own hidden lines are
 * turned back when they are read.
 */

/** Ash's hidden lines: a link that nothing uses doesn't show. */
const HIDDEN = /^\[(ash:[^[\]\n]+)\]: #[ \t]*$/gm;

/** Splits text into what is in code fences, which stays as it is, and what isn't. */
function byFence(text: string): { code: boolean; text: string }[] {
  const parts: { code: boolean; lines: string[] }[] = [{ code: false, lines: [] }];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    const run = mark?.[1] ?? "";
    if (fence === undefined && run) {
      fence = run;
      parts.push({ code: true, lines: [line] });
      continue;
    }
    parts.at(-1)?.lines.push(line);
    if (fence !== undefined && run.startsWith(fence) && !mark?.[2]?.trim()) {
      fence = undefined;
      parts.push({ code: false, lines: [] });
    }
  }
  return parts
    .filter((p) => p.lines.length)
    .map((p) => ({ code: p.code, text: p.lines.join("\n") }));
}

const plain = (text: string): string =>
  text
    // Other hidden text, such as a template's advice. Code in a line stays as it is.
    .replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)|<!--[\s\S]*?-->/g, (all, ticks?: string) =>
      ticks === undefined ? "" : all,
    )
    .replace(
      /^[ \t]*<details>[ \t]*(?:<summary>(.*?)<\/summary>)?[ \t]*$/gm,
      (_all, name?: string) => (name ? `**${name}**` : ""),
    )
    .replace(/^[ \t]*<\/details>[ \t]*$/gm, "");

/** Markdown with the HTML that Ash uses, as Bitbucket can show it. */
export function toBitbucket(body: string): string {
  const text = body
    // Only Ash's own hidden lines may look like Ash's, and agents wrote parts of this.
    .replace(/\[(ash:[^\]]*)\]:/gi, "[$1] :")
    // Wherever they are, or a code fence that an agent left open would hide one from Ash.
    .replace(/^<!-- (ash:[^[\]\n]+?) ?-->[ \t]*$/gm, "\n[$1]: #\n");
  return byFence(text)
    .map((p) => (p.code ? p.text : plain(p.text)))
    .join("\n")
    .trim();
}

/** What Bitbucket holds, with Ash's hidden lines as other code hosts have them. */
export const fromBitbucket = (raw: string): string =>
  raw.replace(/\r\n/g, "\n").replace(HIDDEN, "<!-- $1 -->");
