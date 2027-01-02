/**
 * Text in Azure DevOps. A work item's text is Markdown or HTML, whichever its
 * author used, and Azure DevOps says which. Ash reads both and writes Markdown.
 * Pull requests are all Markdown, but their descriptions are short.
 */

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

const decode = (text: string): string =>
  text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, name: string) => {
    if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/**
 * Markdown as a work item takes it: Azure DevOps decodes it once as it saves,
 * and would take anything between < and > for a tag.
 */
export const toWorkItem = (markdown: string): string =>
  markdown.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A work item's text as Markdown. */
export function fromWorkItem(text: string | null | undefined, format: string | undefined): string {
  if (!text) return "";
  if (format?.toLowerCase() !== "markdown") return fromHtml(text);
  // Text that wasn't decoded as it was saved has no < or > of its own.
  return /[<>]/.test(text) ? text : decode(text);
}

const BLOCKS =
  /^(address|article|blockquote|div|dl|dd|dt|footer|header|main|p|section|table|ul|ol)$/;
const MARKS: Record<string, string> = {
  b: "**",
  strong: "**",
  i: "*",
  em: "*",
  s: "~~",
  del: "~~",
};

/** Turns the HTML that Azure DevOps' editor writes into Markdown. Leaves out what it hides. */
export function fromHtml(html: string): string {
  if (!/<[a-z!/]/i.test(html)) return decode(html).trim();
  let out = "";
  const lists: { ordered: boolean; n: number }[] = [];
  const links: string[] = [];
  let pre = 0;
  let cells = 0;
  let rows = 0;
  const line = (): void => {
    out = out.replace(/[ \t]+$/, "");
    if (out && !out.endsWith("\n")) out += "\n";
  };
  const block = (): void => {
    line();
    if (out && !out.endsWith("\n\n") && !lists.length) out += "\n";
  };
  const clean = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, "");
  for (const [, close, tag = "", attributes = "", text = ""] of clean.matchAll(
    /<(\/?)([a-z][a-z\d]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>|([^<]+|<)/gi,
  )) {
    if (text) {
      if (pre) out += decode(text);
      else {
        const words = decode(text.replace(/\s+/g, " "));
        out += /(^|\s)$/.test(out) ? words.replace(/^ /, "") : words;
      }
      continue;
    }
    const name = tag.toLowerCase();
    const end = close === "/";
    const attribute = (key: string): string => {
      const m = new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(
        attributes,
      );
      return decode(m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
    };
    const heading = /^h([1-6])$/.exec(name)?.[1];
    if (name === "br") out += "\n";
    else if (name === "hr") {
      block();
      out += "---\n\n";
    } else if (heading) {
      block();
      if (!end) out += `${"#".repeat(Number(heading))} `;
    } else if (name === "pre") {
      if (end && !pre) continue;
      pre += end ? -1 : 1;
      if (end) {
        line();
        out += "```\n\n";
      } else {
        block();
        out += "```\n";
      }
    } else if (name === "code" && !pre) out += "`";
    else if (MARKS[name] && !pre) out += MARKS[name];
    else if (name === "a" && !pre) {
      const to = end ? (links.pop() ?? "") : attribute("href");
      if (!end) links.push(to);
      if (/^https?:/i.test(to)) out += end ? `](${to})` : "[";
    } else if (name === "img") {
      const from = attribute("src");
      if (/^https?:/i.test(from)) out += `![${attribute("alt")}](${from})`;
    } else if (name === "li" && !end) {
      line();
      const list = lists.at(-1) ?? { ordered: false, n: 0 };
      list.n += 1;
      const mark = list.ordered ? `${String(list.n)}. ` : "- ";
      out += `${"   ".repeat(Math.max(lists.length - 1, 0))}${mark}`;
    } else if (name === "tr") {
      line();
      if (end && cells) {
        rows += 1;
        if (rows === 1) out += `|${" --- |".repeat(cells)}\n`;
      }
      cells = 0;
    } else if (name === "td" || name === "th") {
      if (!end) out += cells ? " " : "| ";
      else {
        out = `${out.trimEnd()} |`;
        cells += 1;
      }
    } else if (BLOCKS.test(name)) {
      if (name === "table") rows = 0;
      const list = name === "ul" || name === "ol";
      if (list && end) lists.pop();
      // A line of its own inside a list's item or a table's cell would end it.
      if (cells || /(^|\n) *(-|\d+\.|\|) $/.test(out)) continue;
      block();
      if (list && !end) lists.push({ ordered: name === "ol", n: 0 });
    }
  }
  return out
    .replace(/(\*\*|~~)\1|(?<!`)``(?!`)/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The most a pull request's description holds. */
export const DESCRIPTION_LIMIT = 4000;
/** Starts the comment that carries on a description, and ends the description it carries on. */
export const MORE = "<!-- ash:more -->";
const MORE_NOTE = `\n${MORE}\n\n_The rest is in Ash's first comment below._`;

/** Splits a description that is too long, between paragraphs if it can and never inside a code block. */
export function splitDescription(body: string): { description: string; rest?: string } {
  if (body.length <= DESCRIPTION_LIMIT) return { description: body };
  const room = DESCRIPTION_LIMIT - MORE_NOTE.length;
  let at = 0;
  let lastLine = 0;
  let offset = 0;
  let fence: string | undefined;
  let folded = 0;
  for (const text of body.split("\n")) {
    if (offset > room) break;
    if (offset) lastLine = offset;
    if (offset && !fence && !folded && !text.trim()) at = offset;
    const mark = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    if (mark && !fence) fence = mark;
    else if (fence && mark?.startsWith(fence)) fence = undefined;
    else if (!fence)
      folded +=
        (text.match(/<details\b/gi)?.length ?? 0) - (text.match(/<\/details>/gi)?.length ?? 0);
    offset += text.length + 1;
  }
  const cut = at || lastLine || room;
  return { description: `${body.slice(0, cut)}${MORE_NOTE}`, rest: body.slice(cut) };
}

/** A description with the comment that carries it on. */
export function joinDescription(description: string, comment: string | undefined): string {
  const at = description.indexOf(`\n${MORE}`);
  if (at === -1) return description;
  const rest = comment?.startsWith(MORE) ? comment.slice(MORE.length + 1) : "";
  return description.slice(0, at) + rest;
}
