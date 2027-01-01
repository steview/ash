# Trackers and code hosts

Tickets live in a tracker and code in a forge. GitHub and GitLab are both; Linear and Jira are trackers, paired with a GitHub or GitLab project for the code. Name a project on the command line as:

| Project                        | Code                       | Tickets                  | Sign-in                                                                                        |
| ------------------------------ | -------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------- |
| `owner/name`                   | GitHub                     | GitHub issues            | a GitHub token, found as below                                                                 |
| `gitlab:group/name`            | GitLab (subgroups allowed) | GitLab issues            | `GITLAB_TOKEN`, an access token with the `api` scope; `GITLAB_URL` for a self-managed instance |
| `owner/name@linear:ASH`        | GitHub                     | Linear team `ASH`        | `LINEAR_API_KEY`, a personal API key, as well as the forge's                                   |
| `gitlab:group/name@linear:ASH` | GitLab                     | Linear team `ASH`        | both                                                                                           |
| `owner/name@jira:ASH`          | GitHub                     | Jira Cloud project `ASH` | `JIRA_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN`, [as below](#jira), as well as the forge's       |
| `gitlab:group/name@jira:ASH`   | GitLab                     | Jira Cloud project `ASH` | both                                                                                           |

Ash finds a GitHub token in `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`.

A ticket adds its number: `owner/name#12`, `gitlab:group/name#12`. A ticket in Linear or Jira can also be named as they name it, with the code's project in `--repo`: `ash run linear:ASH-12 --repo owner/name`, or `jira:ASH-12`. Everything else works the same way: the same labels (created in the tracker on first use), the same markers on Ash's comments, and merge requests stand in for pull requests on GitLab. A few things differ:

- **GitLab.** A draft is marked by its title (`Draft: …`). Comments on lines of the diff reach the builder; GitLab's approvals have no text, so there are no review summaries. Blocking links need GitLab Premium; on the free tier, and for an epic's tickets, Ash reads [links written in the description](dependency-trees.md#tickets-in-several-repositories).
- **Linear.** Ash's hidden comment markers show as a small `[ash:plan]` line, because Linear's editor doesn't keep HTML. Blocking comes from Linear's "blocks" relations and epics from sub-issues, both across teams too. Several repositories can share a team under one `ash serve`: label each ticket with its repository, such as `acme/shop-api`, or it doesn't start. The pull request says `Closes ASH-12`, which Linear's GitHub and GitLab integrations use to link it and close the ticket on merge. Without an integration the ticket stays open after the merge, and the control plane takes its "PR open" label off.
- **Jira.** See below.

## Jira

Ash works with Jira Cloud, not Jira Data Center. It needs three settings:

- `JIRA_URL`: your site, such as `https://acme.atlassian.net`.
- `JIRA_EMAIL`: the email address of the Atlassian account Ash uses.
- `JIRA_API_TOKEN`: that account's [API token](https://id.atlassian.com/manage-profile/security/api-tokens), made with **Create API token**, not the one with scopes. Tokens last a year at most.

The account needs the **Administer projects** permission in the project, because Jira tells only administrators who else can edit tickets, and Ash [listens only to them](who-ash-listens-to.md). `ash doctor --repo owner/name@jira:ASH` checks this.

What to expect:

- **Ash's comments.** Jira can't hide text, so Ash's markers show as a small `[ash:plan]` line. Leave them there: Ash finds its comments by them. A comment too long for Jira goes in several, and the later ones start with `[ash:more]`.
- **Labels.** Jira makes them as they are used, so they have no colours or descriptions. Spaces in a label become dashes.
- **Links.** Blocking comes from Jira's "Blocks" links and epics from its own, both across projects where Jira allows it. Otherwise Ash writes [links in the description](dependency-trees.md#tickets-in-several-repositories).
- **New tickets.** `ash plan apply` creates epics as the project's Epic type and tickets as Task, or as its first ordinary type if it has no Task. It can't fill in other fields that a project requires.
- **Closing a ticket.** A ticket is closed when its status is in Jira's "Done" category. Ash doesn't move tickets between statuses, and `Closes ASH-12` in a pull request doesn't either. To have a merge close the ticket, connect Jira to your code host and add an automation rule that moves it to Done when its pull request is merged. Without one, move it by hand, or the tickets it blocks keep waiting.
- **The dependency tree** in an epic is text, because Jira doesn't draw Mermaid.

Several repositories can share a project under one `ash serve`: label each ticket with its repository, as with Linear.

## Git and webhooks

Git signs in to GitLab with the token through an extra header in its environment, never in a remote URL. Webhooks are GitHub's only: watch other projects by polling.
