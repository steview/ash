/**
 * Jira keeps descriptions and comments as Atlassian Document Format (ADF), a
 * tree in JSON, while Ash and its agents write and read Markdown. This turns
 * one into the other.
 */
import { randomUUID } from "node:crypto";
import { lexer, type Token, type Tokens } from "marked";

export interface Mark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface Node {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Mark[];
  content?: Node[];
}

export interface Doc extends Node {
  type: "doc";
  version: 1;
  content: Node[];
}

const docOf = (content: Node[]): Doc => ({ type: "doc", version: 1, content });
const paragraph = (content: Node[]): Node => ({ type: "paragraph", content });

/**
 * ADF has no hidden text. Ash's own HTML comments, such as `<!-- ash:plan -->`,
 * show as a small line of text instead, and turn back on reading. Others are
 * left out, as they are when Markdown is drawn.
 */
const HIDDEN_MARKERS = /<!--\s*(ash:[a-z:-]+)\s*-->/g;
const SHOWN_MARKER = /^\s*\[(ash:[a-z:-]+)\]\s*$/;
const shownMarker = (name: string): Node =>
  paragraph([{ type: "text", text: `[${name}]`, marks: [{ type: "em" }] }]);

// Markdown to ADF

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

const unescapeHtml = (text: string): string =>
  text.replace(/&(?:#(\d{1,6})|#x([\da-f]{1,5})|([a-z]+));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[(name as string).toLowerCase()] ?? all;
    const code = dec ? Number(dec) : parseInt(hex as string, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/** Code can be a link, but Jira refuses it any other style. */
const codeMarks = (marks: readonly Mark[]): Mark[] => [
  ...marks.filter((m) => m.type === "link"),
  { type: "code" },
];

function textNode(text: string, marks: readonly Mark[]): Node[] {
  return text ? [{ type: "text", text, ...(marks.length ? { marks: [...marks] } : {}) }] : [];
}

const withMark = (marks: readonly Mark[], type: string): Mark[] =>
  marks.some((m) => m.type === type) ? [...marks] : [...marks, { type }];

function link(t: Tokens.Link | Tokens.Image, marks: readonly Mark[]): Node[] {
  const href = unescapeHtml(t.href);
  const image = t.type === "image";
  const inner =
    image || !t.tokens.length ? textNode(unescapeHtml(t.text) || href, []) : inline(t.tokens, []);
  // Jira refuses a whole document for one address it can't open, such as a path in the repository.
  const usable = /^(https?:\/\/|mailto:)\S+$/i.test(href);
  if (!usable) return [...inline(t.tokens, marks), ...textNode(` (${href})`, marks)];
  const linked = [
    ...marks.filter((m) => m.type !== "link"),
    { type: "link", attrs: { href } } satisfies Mark,
  ];
  return inner.map((n) => {
    if (n.type !== "text") return n;
    const own = n.marks ?? [];
    return {
      ...n,
      marks: own.some((m) => m.type === "code")
        ? codeMarks(linked)
        : [...linked, ...own.filter((m) => !linked.some((l) => l.type === m.type))],
    };
  });
}

function inline(tokens: readonly Token[], marks: readonly Mark[]): Node[] {
  const out: Node[] = [];
  for (const token of tokens) {
    const t = token as Tokens.Generic;
    switch (t.type) {
      case "strong":
        out.push(...inline(t.tokens ?? [], withMark(marks, "strong")));
        break;
      case "em":
        out.push(...inline(t.tokens ?? [], withMark(marks, "em")));
        break;
      case "del":
        out.push(...inline(t.tokens ?? [], withMark(marks, "strike")));
        break;
      case "codespan":
        out.push(...textNode(t.text as string, codeMarks(marks)));
        break;
      case "br":
        out.push({ type: "hardBreak" });
        break;
      case "link":
      case "image":
        out.push(...link(t as Tokens.Link | Tokens.Image, marks));
        break;
      case "checkbox":
        break;
      case "html":
        if (/^<br\s*\/?>$/i.test(t.raw.trim())) out.push({ type: "hardBreak" });
        else if (!t.raw.startsWith("<!--")) out.push(...textNode(t.raw, marks));
        break;
      case "escape":
        out.push(...textNode(unescapeHtml(t.text as string), marks));
        break;
      default:
        if (t.tokens?.length) out.push(...inline(t.tokens, marks));
        else
          out.push(...textNode(unescapeHtml((t.text as string) || "").replace(/\n/g, " "), marks));
    }
  }
  return out;
}

const LISTS = ["bulletList", "orderedList", "taskList"];
const IN_LIST = ["paragraph", "codeBlock", ...LISTS];
const IN_QUOTE = ["paragraph", "codeBlock", "bulletList", "orderedList"];
const IN_EXPAND = [...IN_QUOTE, "taskList", "blockquote", "rule", "heading", "table"];

const strong = (nodes: readonly Node[] = []): Node[] =>
  nodes.map((n) =>
    n.type === "text" && !n.marks?.some((m) => m.type === "code")
      ? { ...n, marks: withMark(n.marks ?? [], "strong") }
      : n,
  );

/** ADF says what each block can hold. What doesn't fit becomes the nearest thing that does. */
function fit(nodes: readonly Node[], allowed: readonly string[]): Node[] {
  const out = nodes.flatMap((n): Node[] => {
    if (allowed.includes(n.type)) return [n];
    if (n.type === "heading") return [paragraph(strong(n.content))];
    if (n.type === "rule") return [];
    if (n.type === "table")
      return [{ type: "codeBlock", content: textNode(blockToMarkdown(n), []) }];
    if (n.type === "taskList") {
      const items = (n.content ?? []).map((i) => ({
        type: "listItem",
        content: [
          paragraph([
            ...textNode(i.attrs?.state === "DONE" ? "[x] " : "[ ] ", []),
            ...(i.content ?? []),
          ]),
        ],
      }));
      return [{ type: "bulletList", content: items }];
    }
    const title = n.type === "expand" ? (n.attrs?.title as string | undefined) : undefined;
    return [
      ...(title ? [paragraph(strong(textNode(title, [])))] : []),
      ...fit(n.content ?? [], allowed),
    ];
  });
  return out;
}

const orEmpty = (nodes: Node[]): Node[] => (nodes.length ? nodes : [paragraph([])]);

function list(t: Tokens.List): Node {
  const items = t.items.map((i) => ({ i, blocks: fit(blocks(i.tokens), IN_LIST) }));
  // A task in ADF is one line of text, so a list with more in it stays an ordinary one.
  if (
    items.every(
      ({ i, blocks: b }) => i.task && b.length <= 1 && (b[0]?.type ?? "paragraph") === "paragraph",
    )
  ) {
    return {
      type: "taskList",
      attrs: { localId: randomUUID() },
      content: items.map(({ i, blocks: b }) => ({
        type: "taskItem",
        attrs: { localId: randomUUID(), state: i.checked ? "DONE" : "TODO" },
        content: b[0]?.content ?? [],
      })),
    };
  }
  const content = items.map(({ i, blocks: b }) => {
    const box = i.task ? textNode(i.checked ? "[x] " : "[ ] ", []) : [];
    const first = b[0]?.type === "paragraph" ? b[0] : undefined;
    // Jira wants text before anything else in an item.
    const lead = paragraph([...box, ...(first?.content ?? [])]);
    return { type: "listItem", content: [lead, ...(first ? b.slice(1) : b)] };
  });
  return t.ordered
    ? { type: "orderedList", attrs: { order: t.start === "" ? 1 : t.start }, content }
    : { type: "bulletList", content };
}

function table(t: Tokens.Table): Node {
  const row = (cells: readonly Tokens.TableCell[], type: string): Node => ({
    type: "tableRow",
    content: cells.map((c) => ({ type, content: [paragraph(inline(c.tokens, []))] })),
  });
  return {
    type: "table",
    content: [row(t.header, "tableHeader"), ...t.rows.map((r) => row(r, "tableCell"))],
  };
}

/** What is left of a block of HTML: Ash's markers, then any text that isn't a comment. */
function htmlBlock(raw: string): Node[] {
  const markers = [...raw.matchAll(HIDDEN_MARKERS)].map((m) => shownMarker(m[1] ?? ""));
  const text = raw.replace(/<!--[\s\S]*?-->/g, "").trim();
  return [...markers, ...(text ? [paragraph(textNode(text, []))] : [])];
}

const OPENS = /^\s*<details[^>]*>\s*(?:<summary>([\s\S]*?)<\/summary>)?/i;

function blocks(tokens: readonly Token[]): Node[] {
  const out: Node[] = [];
  for (let n = 0; n < tokens.length; n += 1) {
    const t = tokens[n] as Tokens.Generic;
    switch (t.type) {
      case "space":
      case "def":
      case "checkbox":
        break;
      case "heading":
        out.push({
          type: "heading",
          attrs: { level: t.depth as number },
          content: inline(t.tokens ?? [], []),
        });
        break;
      case "code": {
        const language = ((t.lang as string | undefined) ?? "").split(/\s/)[0];
        out.push({
          type: "codeBlock",
          ...(language ? { attrs: { language } } : {}),
          content: textNode(t.text as string, []),
        });
        break;
      }
      case "blockquote":
        out.push({ type: "blockquote", content: orEmpty(fit(blocks(t.tokens ?? []), IN_QUOTE)) });
        break;
      case "hr":
        out.push({ type: "rule" });
        break;
      case "list":
        out.push(list(t as Tokens.List));
        break;
      case "table":
        out.push(table(t as Tokens.Table));
        break;
      case "html": {
        const open = OPENS.exec(t.raw);
        if (!open) {
          out.push(...htmlBlock(t.raw));
          break;
        }
        // Everything up to the matching end goes in a block that opens and closes.
        let depth = 0;
        let end = n;
        for (; end < tokens.length; end += 1) {
          const { type, raw } = tokens[end] as Tokens.Generic;
          if (type !== "html") continue;
          depth += (raw.match(/<details\b/gi) ?? []).length;
          depth -= (raw.match(/<\/details>/gi) ?? []).length;
          if (depth <= 0) break;
        }
        const first = t.raw.slice(open[0].length).replace(/<\/details>\s*$/i, "");
        const inside = [
          ...(first.trim() ? blocks(lexer(first.trim())) : []),
          ...blocks(tokens.slice(n + 1, end)),
        ];
        out.push({
          type: "expand",
          attrs: { title: unescapeHtml((open[1] ?? "").replace(/<[^>]+>/g, "")).trim() },
          content: orEmpty(fit(inside, IN_EXPAND)),
        });
        n = end;
        break;
      }
      default: {
        const content = inline(t.tokens ?? [t], []);
        if (content.length) out.push(paragraph(content));
      }
    }
  }
  return out;
}

export const fromMarkdown = (text: string): Doc => docOf(blocks(lexer(text)));

// ADF to Markdown

const attr = (n: Node, name: string): string => {
  const v = n.attrs?.[name];
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
};

const fenceFor = (text: string, least: number): string =>
  "`".repeat(Math.max(least, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));

const AROUND: Record<string, string> = { strong: "**", em: "_", strike: "~~" };

function textToMarkdown(n: Node): string {
  const text = n.text ?? "";
  const marks = n.marks ?? [];
  const href = marks.find((m) => m.type === "link")?.attrs?.href;
  const [, before = "", core = "", after = ""] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text) ?? [];
  if (!core) return text;
  let out = core;
  if (marks.some((m) => m.type === "code")) {
    const fence = fenceFor(core, 1);
    const pad = core.startsWith("`") || core.endsWith("`") ? " " : "";
    out = `${fence}${pad}${core}${pad}${fence}`;
  }
  for (const [type, sign] of Object.entries(AROUND))
    if (marks.some((m) => m.type === type)) out = `${sign}${out}${sign}`;
  if (typeof href === "string" && href)
    out = out === href || href === `mailto:${out}` ? out : `[${out}](${href})`;
  return `${before}${out}${after}`;
}

function inlineToMarkdown(nodes: readonly Node[] = []): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case "text":
          return textToMarkdown(n);
        case "hardBreak":
          return "  \n";
        case "mention": {
          const name = attr(n, "text") || attr(n, "id");
          return name.startsWith("@") ? name : `@${name}`;
        }
        case "emoji":
          return attr(n, "text") || attr(n, "shortName");
        case "date": {
          const at = new Date(Number(attr(n, "timestamp")));
          return Number.isNaN(at.getTime()) ? "" : at.toISOString().slice(0, 10);
        }
        case "status":
          return attr(n, "text");
        case "inlineCard":
          return attr(n, "url");
        case "media":
        case "mediaInline":
          return media(n);
        default:
          return n.text ?? inlineToMarkdown(n.content);
      }
    })
    .join("");
}

const media = (n: Node): string =>
  n.attrs?.type === "external" && attr(n, "url")
    ? `![${attr(n, "alt")}](${attr(n, "url")})`
    : `[attachment: ${attr(n, "alt") || attr(n, "id")}]`;

const indent = (text: string, by: string): string => text.replace(/\n(?!\n|$)/g, `\n${by}`);

function items(n: Node, markerOf: (item: Node, i: number) => string): string {
  return (n.content ?? [])
    .map((item, i) => {
      // A list inside a list of tasks sits beside them, not in one.
      if (LISTS.includes(item.type)) return `  ${indent(blockToMarkdown(item), "  ")}`;
      const marker = markerOf(item, i);
      const text =
        item.type === "listItem" || item.type === "blockTaskItem"
          ? (item.content ?? []).reduce((all, b, at) => {
              const gap = at === 0 ? "" : LISTS.includes(b.type) ? "\n" : "\n\n";
              return `${all}${gap}${blockToMarkdown(b)}`;
            }, "")
          : inlineToMarkdown(item.content);
      return `${marker}${indent(text, " ".repeat(/^\d/.test(marker) ? marker.length : 2))}`;
    })
    .join("\n");
}

function tableToMarkdown(n: Node): string {
  const rows = (n.content ?? []).map((r) =>
    (r.content ?? []).map((c) =>
      (c.content ?? [])
        .map(blockToMarkdown)
        .join("<br>")
        .replace(/\s*\n\s*/g, "<br>")
        .replaceAll("|", "\\|"),
    ),
  );
  const width = Math.max(0, ...rows.map((r) => r.length));
  const line = (cells: readonly string[]): string =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  const [head = [], ...rest] = rows;
  return [line(head), line(Array<string>(width).fill("---")), ...rest.map(line)].join("\n");
}

function blockToMarkdown(n: Node): string {
  switch (n.type) {
    case "paragraph": {
      const plain = (n.content ?? []).map((c) => c.text ?? " ").join("");
      const marker = SHOWN_MARKER.exec(plain)?.[1];
      return marker ? `<!-- ${marker} -->` : inlineToMarkdown(n.content).trim();
    }
    case "heading":
      return `${"#".repeat(Number(attr(n, "level")) || 1)} ${inlineToMarkdown(n.content).replace(/\s*\n\s*/g, " ")}`;
    case "codeBlock": {
      const text = (n.content ?? []).map((c) => c.text ?? "").join("");
      const fence = fenceFor(text, 3);
      return `${fence}${attr(n, "language")}\n${text}\n${fence}`;
    }
    case "bulletList":
      return items(n, () => "- ");
    case "orderedList":
      return items(n, (_item, i) => `${String((Number(attr(n, "order")) || 1) + i)}. `);
    case "taskList":
      return items(n, (i) => (i.attrs?.state === "DONE" ? "- [x] " : "- [ ] "));
    case "decisionList":
      return items(n, () => "- ");
    case "blockquote":
    case "panel":
      return toMarkdownAll(n.content)
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
    case "rule":
      return "---";
    case "table":
      return tableToMarkdown(n);
    case "expand":
    case "nestedExpand":
      return `<details><summary>${attr(n, "title")}</summary>\n\n${toMarkdownAll(n.content)}\n\n</details>`;
    case "media":
      return media(n);
    case "blockCard":
    case "embedCard":
      return attr(n, "url");
    default:
      // Something Ash doesn't know: the words in it, or at least its name, so an agent can tell it is there.
      if (!n.content) return n.text ?? `[${n.type}]`;
      return n.content.every((c) => c.type === "text")
        ? inlineToMarkdown(n.content)
        : toMarkdownAll(n.content);
  }
}

const toMarkdownAll = (nodes: readonly Node[] = []): string =>
  nodes
    .map(blockToMarkdown)
    .filter((t) => t)
    .join("\n\n");

/** A description or comment as Markdown, or null if it is empty. */
export function toMarkdown(doc: Node | null | undefined): string | null {
  return doc ? toMarkdownAll(doc.content) || null : null;
}

// Changing and splitting documents

/**
 * The same document as `next`, with each block that reads the same as one in
 * `before` taken from there. What Markdown can't say, such as an attachment or
 * a mention, then survives a change to another part of the text.
 */
export function keepBlocks(before: Node | null | undefined, next: Doc): Doc {
  const old = new Map<string, Node[]>();
  for (const b of before?.content ?? []) {
    const text = blockToMarkdown(b);
    old.set(text, [...(old.get(text) ?? []), b]);
  }
  return docOf(next.content.map((b) => old.get(blockToMarkdown(b))?.shift() ?? b));
}

const lettersIn = (nodes: readonly Node[]): number =>
  nodes.reduce((sum, n) => sum + (n.text?.length ?? 0) + lettersIn(n.content ?? []), 0);

/**
 * How big Jira finds a document. It counts mostly the letters, but turns down
 * a huge one with few of them too: one with 250,000 characters of JSON and few
 * letters still went through.
 */
export const sizeOf = (nodes: readonly Node[]): number =>
  Math.max(lettersIn(nodes), JSON.stringify(nodes).length / 8);

/** Splits a list of nodes into runs of at most `max` in size. */
function pack(nodes: readonly Node[], max: number, wrap: (run: Node[]) => Node[]): Node[][] {
  const runs: Node[][] = [];
  let run: Node[] = [];
  const fits = (r: Node[]): boolean => sizeOf(wrap(r)) <= max;
  for (const node of nodes) {
    if (fits([...run, node])) {
      run.push(node);
      continue;
    }
    if (run.length) runs.push(run);
    run = [];
    if (fits([node])) run = [node];
    else runs.push(...cut(node, max, wrap));
  }
  if (run.length) runs.push(run);
  return runs;
}

/** Cuts one node that is too big by itself into several of the same kind. */
function cut(node: Node, max: number, wrap: (run: Node[]) => Node[]): Node[][] {
  if (node.content?.length) {
    const around = (content: Node[]): Node => ({ ...node, content });
    return pack(node.content, max, (run) => wrap([around(run)])).map((run) => [around(run)]);
  }
  const text = node.text ?? "";
  if (text.length < 2) return [[node]];
  const middle = Math.floor(text.length / 2);
  const gap = Math.max(text.lastIndexOf("\n", middle), text.lastIndexOf(" ", middle)) + 1;
  let at = gap > middle / 2 ? gap : middle;
  // Never between the two halves of one character.
  if (/[\uD800-\uDBFF]/.test(text[at - 1] ?? "")) at += 1;
  if (at >= text.length) return [[node]];
  return pack(
    [
      { ...node, text: text.slice(0, at) },
      { ...node, text: text.slice(at) },
    ],
    max,
    wrap,
  );
}

/** Several documents that together say what one does, each at most `max` in size. */
export function splitDoc(doc: Doc, max: number, marker: string): Doc[] {
  const more = shownMarker(marker);
  const runs = pack(doc.content, max, (run) => [more, ...run]);
  return runs.length < 2 ? [doc] : runs.map((run, i) => docOf(i === 0 ? run : [more, ...run]));
}
