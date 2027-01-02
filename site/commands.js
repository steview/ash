/** What each choice on the page means to Ash. test/site.test.ts checks these against Ash itself. */
export const PARTS = {
  tickets: { github: "GitHub Issues", gitlab: "GitLab issues", linear: "Linear", jira: "Jira" },
  code: { github: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket" },
  agent: { "claude-code": "Claude Code", opencode: "OpenCode" },
  sandbox: {
    docker: "Docker",
    podman: "Podman",
    daytona: "Daytona",
    "claude-cloud": "Claude cloud sessions",
  },
};

const CODE = {
  github: "owner/name",
  gitlab: "gitlab:group/name",
  bitbucket: "bitbucket:workspace/name",
};

/** Whether an option can go with the other choices. */
export function fits(part, option, chosen) {
  if (part === "tickets" && (option === "github" || option === "gitlab"))
    return option === chosen.code;
  if (part === "agent" && option === "opencode") return chosen.sandbox !== "claude-cloud";
  if (part === "sandbox" && option === "claude-cloud") return chosen.code === "github";
  return true;
}

/** The same choices, with any that no longer go together changed to one that does. */
export function settle(chosen) {
  const next = { ...chosen };
  if (!fits("sandbox", next.sandbox, next)) next.sandbox = "docker";
  if (!fits("agent", next.agent, next)) next.agent = "claude-code";
  if (!fits("tickets", next.tickets, next))
    next.tickets = next.code === "bitbucket" ? "jira" : next.code;
  return next;
}

export function project({ tickets, code }) {
  return CODE[code] + (tickets === code ? "" : `@${tickets}:ASH`);
}

export function commands(chosen) {
  const repo = project(chosen);
  const init = ["ash init", `--repo ${repo}`];
  if (chosen.sandbox !== "docker") init.push(`--sandbox ${chosen.sandbox}`);
  if (chosen.agent !== "claude-code") init.push(`--agent ${chosen.agent}`);
  const run =
    chosen.tickets === chosen.code
      ? `ash run ${repo}#12`
      : `ash run ${chosen.tickets}:ASH-12 --repo ${repo}`;
  return { init: init.join(" "), run };
}
