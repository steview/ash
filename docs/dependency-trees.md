# Dependency trees

Work is organised as epics with sub-issues, and with links that say what blocks what. `ash tree` shows the tickets in rounds, each ticket's status, the longest chain, and the most agents that can work at once (the widest set of tickets where none depends on another). With `--update` it writes a Mermaid diagram into the epic's description between `<!-- ash:tree:start -->` and `<!-- ash:tree:end -->`, which GitHub draws in place. Jira and Azure DevOps get the tree as text.

## Tickets in several repositories

An epic's tickets, and what blocks them, can be in other repositories and other trackers. In the tree each has its full name, such as `acme/shop-api#12`, `gitlab:acme/ops#4` or `OPS-7`. A ticket labelled `ash:go` waits until every blocker is closed, wherever it is.

Ash uses the tracker's own links wherever it has them:

| Tickets in                     | What blocks a ticket                                  | An epic's tickets                                                  |
| ------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------ |
| GitHub                         | "Blocked by", also across repositories                | Sub-issues, also from other repositories                           |
| Linear                         | "Blocks" relations, also across teams                 | Sub-issues, also from other teams                                  |
| Jira                           | "Blocks" links, also across projects                  | The epic's own, where the project allows it                        |
| GitLab on Premium and Ultimate | "Is blocked by" links, also across projects           | Written in the epic's description, as below                        |
| GitLab Free                    | Written in the ticket's description, as below         | Written in the epic's description, as below                        |
| Azure DevOps                   | Predecessors, also across the organisation's projects | The work items under it, also in the organisation's other projects |
| Markdown files                 | `dependencies` in the ticket's file                   | Every ticket in the plan's folder                                  |
| Two different trackers         | Written in the ticket's description, as below         | Written in the epic's description, as below                        |

`ash doctor --repo <project>` says which of these a project uses.

Where there is no link to use, write it. In a ticket:

```markdown
Part of acme/shop-web#3

## Blocked by

- acme/shop-api#12
- https://linear.app/acme/issue/OPS-7
```

And in an epic:

```markdown
## Tickets

- acme/shop-api#12
- #13
```

Each line starts with a ticket, written as `#12`, `owner/name#12`, `gitlab:group/name#12`, `azure:acme/ops#4`, `linear:OPS-7`, `jira:OPS-7` or its web address. On GitLab, `group/name#12` means GitLab, as GitLab itself reads it. Lines that start with anything else are ignored, so "None" is fine. Written links work in every tracker and add to its own.

Ash needs to be signed in to every tracker a ticket waits for: [see how](trackers-and-code-hosts.md). If it can't read a blocker, the ticket waits, and the log and the [status page](control-plane.md#status-page) say why.
