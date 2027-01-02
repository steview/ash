/**
 * A ticket's file: front matter, its text, and a Comments section where Ash and
 * people talk. The section is in the format of Backlog.md, which shows it too:
 *
 *     ## Comments
 *
 *     <!-- COMMENTS:BEGIN -->
 *     author: Ash
 *     created: 2027-01-02T09:30:00Z
 *
 *     ---
 *
 *     What they said
 *
 *     ---
 *     <!-- COMMENTS:END -->
 *
 * People also type a reply wherever it seems to fit, without an author or a
 * time, so those count as comments too.
 */
import { isMap, parseDocument } from "yaml";

export interface FileComment {
  author?: string;
  /** When it was written, as an ISO time. Unset when it was typed by hand. */
  created?: string;
  body: string;
}

export interface TicketFile {
  fields: Record<string, unknown>;
  /** Everything but the front matter and the comments, as it is in the file. */
  text: string;
  comments: FileComment[];
}

const FRONT = /^\uFEFF?---[^\S\n]*\n(?:([\s\S]*?)\n)?---[^\S\n]*(?:\n|$)/;
const BEGIN = "<!-- COMMENTS:BEGIN -->";
const END = "<!-- COMMENTS:END -->";
const HEADING = /^##[^\S\n]+Comments[^\S\n]*$/im;
/** Ends what Ash wrote, so that a reply typed straight below it isn't taken for Ash's words. */
const ASH_END = "<!-- ash:end -->";

const unix = (text: string): string => text.replace(/\r\n?/g, "\n");
const isRule = (line: string): boolean => line.trim() === "---";

/** Backlog.md ends a comment at `---`, even in code. Markdown draws `- - -` the same. */
const withoutRules = (body: string): string =>
  body
    .split("\n")
    .map((l) => (isRule(l) ? "- - -" : l))
    .join("\n");
const withRules = (body: string): string =>
  body
    .split("\n")
    .map((l) => (l === "- - -" ? "---" : l))
    .join("\n");

/** Agents write parts of Ash's comments, which mustn't end early and go on as someone else's. */
const harmless = (body: string): string =>
  body.replace(
    /<!--(\s*)(ash:end|COMMENTS:)/gi,
    (_m, space: string, what: string) => `<!--${space}quoted ${what}`,
  );

/** Reads what is between the section's markers. */
function readComments(section: string): FileComment[] {
  const chunks: string[] = [""];
  for (const line of section.split("\n")) {
    if (isRule(line)) chunks.push("");
    else chunks.push(`${chunks.pop() ?? ""}${line}\n`);
  }
  const comments: FileComment[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = (chunks[i] ?? "").trim();
    if (!chunk) continue;
    const next = chunks[i + 1];
    const lines = chunk.split("\n").map((l) => /^(author|created):\s*(.*)$/.exec(l));
    const field = (name: string): string | undefined =>
      lines.find((m) => m?.[1] === name)?.[2]?.trim();
    const created = Date.parse(field("created") ?? "");
    if (next !== undefined && lines.every(Boolean) && !Number.isNaN(created)) {
      i += 1;
      const author = field("author");
      comments.push(
        ...splitReply({
          ...(author ? { author } : {}),
          created: new Date(created).toISOString(),
          body: withRules(next.trim()),
        }),
      );
    } else comments.push(...splitReply({ body: withRules(chunk) }));
  }
  return comments;
}

/** A comment of Ash's, and what someone typed below it. */
function splitReply(c: FileComment): FileComment[] {
  const at = c.body.indexOf(ASH_END);
  if (at < 0) return c.body ? [c] : [];
  const reply = c.body.slice(at + ASH_END.length).trim();
  return [{ ...c, body: c.body.slice(0, at).trim() }, ...(reply ? [{ body: reply }] : [])];
}

/** Takes the comments out of a ticket's text. */
export function splitComments(body: string): { text: string; comments: FileComment[] } {
  const begin = body.indexOf(BEGIN);
  if (begin >= 0) {
    const last = body.lastIndexOf(END);
    const end = last > begin ? last : body.length;
    const after = body.slice(end + END.length);
    // Typed at the end of the file, below the section.
    const more = /^#{1,2}[^\S\n]/m.exec(after)?.index ?? after.length;
    const reply = after.slice(0, more).trim();
    return {
      text: body.slice(0, begin).replace(/##[^\S\n]+Comments\s*$/i, "") + after.slice(more),
      comments: [
        ...readComments(body.slice(begin + BEGIN.length, end)),
        ...(reply ? [{ body: withRules(reply) }] : []),
      ],
    };
  }
  // Without the markers, only the last section counts: a ticket can be about comments.
  const at = HEADING.exec(body);
  const section = at ? body.slice(at.index + at[0].length) : "";
  if (!at || /^#{1,2}[^\S\n]/m.test(section)) return { text: body, comments: [] };
  return { text: body.slice(0, at.index), comments: readComments(section) };
}

/** Puts comments after a ticket's text, each with a time. */
export function joinComments(text: string, comments: readonly FileComment[], now: string): string {
  if (!comments.length) return text;
  const blocks = comments.map((c) =>
    [
      ...(c.author ? [`author: ${c.author.replace(/\s+/g, " ").trim()}`] : []),
      `created: ${(c.created ?? now).replace(/\.\d+Z$/, "Z")}`,
      "",
      "---",
      "",
      withoutRules(unix(harmless(c.body)).trim()),
      ...(/^<!-- ash:/.test(c.body) ? [ASH_END] : []),
      "",
      "---",
      "",
    ].join("\n"),
  );
  return `${text.trimEnd()}\n\n## Comments\n\n${BEGIN}\n${blocks.join("\n").trimEnd()}\n${END}\n`;
}

/** Reads a ticket's file. Throws if its front matter can't be read. */
export function readTicketFile(source: string): TicketFile {
  const all = unix(source);
  const front = FRONT.exec(all);
  const doc = parseDocument(front?.[1] ?? "");
  if (doc.errors[0]) throw new Error(doc.errors[0].message.split("\n")[0]);
  const fields: unknown = isMap(doc.contents) ? doc.toJS() : {};
  return {
    fields: fields as Record<string, unknown>,
    ...splitComments(front ? all.slice(front[0].length) : all),
  };
}

export interface TicketEdit {
  /** Fields to set. The others stay as people wrote them. */
  fields?: Readonly<Record<string, unknown>>;
  text?: string;
  /** Comments to add, after any that are there. */
  add?: readonly FileComment[];
}

/** Changes a ticket's file, and leaves the rest of it as it is. */
export function editTicketFile(source: string, edit: TicketEdit, now: Date): string {
  const all = unix(source);
  const front = FRONT.exec(all);
  let body = front ? all.slice(front[0].length) : all;
  if (edit.text !== undefined || edit.add?.length) {
    const before = splitComments(body);
    body = joinComments(
      edit.text ?? before.text,
      [...before.comments, ...(edit.add ?? [])],
      now.toISOString(),
    );
  }
  let head = front?.[0] ?? "";
  if (edit.fields) {
    const doc = parseDocument(front?.[1] ?? "");
    if (doc.errors[0]) throw new Error(doc.errors[0].message.split("\n")[0]);
    if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as never;
    for (const [name, value] of Object.entries(edit.fields)) doc.set(name, doc.createNode(value));
    head = `---\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n---\n${front ? "" : "\n"}`;
  }
  const text = head + body;
  return source.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;
}
