import { describe, expect, it } from "vitest";
import {
  criticalPath,
  deriveStatus,
  maxParallel,
  remaining,
  rounds,
  summarise,
  TreeError,
  validate,
  type Status,
  type Tree,
} from "../src/tree/graph.js";
import {
  renderEpicSection,
  renderMermaid,
  renderText,
  SECTION_END,
  SECTION_START,
  withEpicSection,
} from "../src/tree/render.js";

function tree(spec: Record<string, string[]>, status: Record<string, Status> = {}): Tree {
  return {
    epic: { key: "#1", title: "Epic" },
    tickets: Object.entries(spec).map(([key, blockedBy]) => ({
      key,
      title: `Ticket ${key}`,
      blockedBy,
      status: status[key] ?? "ready",
    })),
  };
}

// a -> b -> d, a -> c -> d, a -> e   (e is independent of b, c, d)
const diamond = tree({ a: [], b: ["a"], c: ["a"], d: ["b", "c"], e: ["a"] });

describe("validate", () => {
  it("accepts a well-formed tree", () => {
    expect(() => {
      validate(diamond);
    }).not.toThrow();
  });

  it("rejects an unknown blocker", () => {
    expect(() => {
      validate(tree({ a: ["zz"] }));
    }).toThrow(/unknown ticket zz/);
  });

  it("rejects a repeated key", () => {
    const t: Tree = {
      epic: diamond.epic,
      tickets: [...diamond.tickets, ...diamond.tickets.slice(0, 1)],
    };
    expect(() => {
      validate(t);
    }).toThrow(/appears twice/);
  });

  it("rejects a ticket blocked by itself", () => {
    expect(() => {
      validate(tree({ a: ["a"] }));
    }).toThrow(/blocked by itself/);
  });

  it("names the tickets in a cycle", () => {
    expect(() => {
      validate(tree({ a: ["c"], b: ["a"], c: ["b"] }));
    }).toThrow(TreeError);
    expect(() => {
      validate(tree({ a: ["c"], b: ["a"], c: ["b"] }));
    }).toThrow(/cycle: .*a.*b.*c|cycle: .*c.*a.*b|cycle: .*b.*c.*a/);
  });
});

describe("rounds", () => {
  it("puts each ticket one round after its latest blocker", () => {
    const keys = rounds(diamond).map((r) => r.map((t) => t.key));
    expect(keys).toEqual([["a"], ["b", "c", "e"], ["d"]]);
  });

  it("handles an empty tree", () => {
    expect(rounds(tree({}))).toEqual([]);
  });
});

describe("criticalPath", () => {
  it("finds the longest chain", () => {
    expect(criticalPath(diamond).map((t) => t.key)).toEqual(["a", "b", "d"]);
  });

  it("is empty for an empty tree", () => {
    expect(criticalPath(tree({}))).toEqual([]);
  });
});

describe("maxParallel", () => {
  it("is zero for an empty tree", () => {
    expect(maxParallel(tree({}))).toBe(0);
  });

  it("counts fully independent tickets", () => {
    expect(maxParallel(tree({ a: [], b: [], c: [] }))).toBe(3);
  });

  it("is one for a straight chain", () => {
    expect(maxParallel(tree({ a: [], b: ["a"], c: ["b"] }))).toBe(1);
  });

  it("finds the widest independent set in a diamond", () => {
    // b, c and e can all run together.
    expect(maxParallel(diamond)).toBe(3);
  });

  it("sees independence across rounds, not just within one", () => {
    // a -> b -> c, y after a, x on its own. Rounds are {a, x}, {b, y}, {c},
    // so no round holds more than 2, but c, y and x can all run together.
    const t = tree({ a: [], b: ["a"], c: ["b"], y: ["a"], x: [] });
    expect(Math.max(...rounds(t).map((r) => r.length))).toBe(2);
    expect(maxParallel(t)).toBe(3);
  });
});

describe("remaining", () => {
  it("drops done tickets and their edges", () => {
    const t = remaining(tree({ a: [], b: ["a"], c: ["b"] }, { a: "done" }));
    expect(t.tickets.map((x) => [x.key, x.blockedBy])).toEqual([
      ["b", []],
      ["c", ["b"]],
    ]);
  });
});

describe("summarise", () => {
  it("counts statuses and parallelism for the whole tree and what is left", () => {
    const s = summarise(
      tree({ a: [], b: ["a"], c: ["a"], d: ["b", "c"], e: ["a"] }, { a: "done", b: "running" }),
    );
    expect(s.total).toBe(5);
    expect(s.byStatus).toEqual({ done: 1, review: 0, running: 1, ready: 3, blocked: 0 });
    expect(s.maxParallel).toBe(3);
    expect(s.maxParallelRemaining).toBe(3);
    expect(s.roundsRemaining).toBe(2);
  });
});

describe("deriveStatus", () => {
  const base = { closed: false, running: false, inReview: false, openBlockers: 0 };
  it.each([
    [{ ...base, closed: true, running: true }, "done"],
    [{ ...base, inReview: true, running: true }, "review"],
    [{ ...base, running: true, openBlockers: 2 }, "running"],
    [{ ...base, openBlockers: 1 }, "blocked"],
    [base, "ready"],
  ] as const)("%o is %s", (facts, expected) => {
    expect(deriveStatus(facts)).toBe(expected);
  });
});

describe("renderText", () => {
  it("lists rounds with status symbols and blockers", () => {
    const text = renderText(tree({ a: [], b: ["a"] }, { a: "done" }));
    expect(text).toContain("Round 1\n  ✓ a Ticket a");
    expect(text).toContain("Round 2\n  ○ b Ticket b  (after a)");
    expect(text).toContain("1 of 2 done");
  });
});

describe("renderMermaid", () => {
  it("draws nodes, edges, status classes and links", () => {
    const t: Tree = {
      epic: { key: "#1", title: "Epic" },
      tickets: [
        { key: "#2", title: 'Say "hi" <b>', blockedBy: [], status: "done", url: "https://x/2" },
        { key: "#3", title: "Next", blockedBy: ["#2"], status: "blocked" },
      ],
    };
    const m = renderMermaid(t);
    expect(m).toContain('t1["#2 Say #quot;hi#quot; #lt;b#gt;"]:::done');
    expect(m).toContain('t2["#3 Next"]:::blocked');
    expect(m).toContain("t1 --> t2");
    expect(m).toContain('click t1 "https://x/2"');
    expect(m).toContain("linkStyle 0 stroke-width:3px");
  });
});

describe("withEpicSection", () => {
  const section = renderEpicSection(diamond);
  it("can be text, for a tracker that doesn't draw diagrams", () => {
    const text = renderEpicSection(diamond, false);
    expect(text).toContain("Round 1\n");
    expect(text).not.toContain("mermaid");
    expect([text.startsWith(SECTION_START), text.endsWith(SECTION_END)]).toEqual([true, true]);
  });

  it("appends the section when there is none", () => {
    const body = withEpicSection("Intro text\n", section);
    expect(body.startsWith("Intro text\n\n" + SECTION_START)).toBe(true);
    expect(body.trimEnd().endsWith(SECTION_END)).toBe(true);
  });

  it("replaces an existing section and keeps the text around it", () => {
    const old = `Intro\n\n${SECTION_START}\nold\n${SECTION_END}\n\nOutro`;
    const updated = withEpicSection(old, section);
    expect(updated).toContain("Outro");
    expect(updated).not.toContain("\nold\n");
    expect(updated.split(SECTION_START)).toHaveLength(2);
  });
});
