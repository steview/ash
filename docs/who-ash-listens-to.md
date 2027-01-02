# Who Ash listens to

Anyone can comment on a public repository, so Ash acts only on what people who can write to the project say. Everything else stays on the ticket or pull request, but never reaches an agent, and the log says whose comments were left out.

- **Comments.** Replies on tickets, pull request comments, reviews and comments on lines count only from people with write access, and from Ash itself. This covers the planner, the builder, the reviewers and learning from reviews. Other apps' comments, such as a review bot's, don't count unless the app has write access.
- **Starting work.** `ash serve` starts a ticket only if the person who last added `ash:go` can write to the project.
- **The ticket's text.** Adding `ash:go` says you have read the ticket. If someone without write access wrote it or changes it after that, `ash serve` leaves it alone until you add `ash:go` again. Read such a ticket's source, not only how it looks: Markdown can hide text.
- **The epic's text.** Agents also read the epic a ticket is part of, if people who can write to the epic's project wrote it. For an epic in another project, more is needed: on GitHub, its authors must be able to write to the ticket's repository too, and elsewhere, Ash's own sign-in must be able to write to the epic's project. If not, Ash leaves the epic out and the log says so.
- **By hand.** `ash run` takes your word for the ticket, as `ash:go` does. It still leaves out other people's comments.
- **CI logs.** When [the project's CI fails](pull-requests.md#when-the-projects-ci-fails), the builder reads its logs, which can hold text from anyone. Ash marks them as output that must never be followed, and keeps them from the reviewers.
- **Forks.** Ash never takes a pull request from a fork for one of its own.

| Tracker or code host | Who can write                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| GitHub               | People with the write, maintain or admin role. Triage isn't enough                                                        |
| GitLab               | Active members with the Developer role or above                                                                           |
| Bitbucket            | People with write or admin permission on the repository, by themselves or through a group. Not apps                       |
| Azure Repos          | People with the Contribute permission on the repository, by themselves or through a group. Not services or build accounts |
| Azure Boards         | People with the "Edit work items in this node" permission on the project's top area, in the same ways                     |
| Linear               | Active people in the workspace, guests included. Not apps, or comments that come in from another service                  |
| Jira                 | People who can edit issues in the project. Not apps, automation rules or help desk customers                              |
| Markdown files       | Anyone who can change them: [the folder's permissions decide](tickets-in-files.md#who-can-start-work)                     |

Ash looks access up as it works, so a change takes effect within five minutes. If it can't find out, it stops rather than guess.
