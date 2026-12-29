# Trackers and code hosts

Tickets live in a tracker and code in a forge. GitHub and GitLab are both; Linear is a tracker, paired with a GitHub or GitLab project for the code. Name a project on the command line as:

| Project                        | Code                       | Tickets           | Sign-in                                                                                        |
| ------------------------------ | -------------------------- | ----------------- | ---------------------------------------------------------------------------------------------- |
| `owner/name`                   | GitHub                     | GitHub issues     | a GitHub token, found as below                                                                 |
| `gitlab:group/name`            | GitLab (subgroups allowed) | GitLab issues     | `GITLAB_TOKEN`, an access token with the `api` scope; `GITLAB_URL` for a self-managed instance |
| `owner/name@linear:ASH`        | GitHub                     | Linear team `ASH` | `LINEAR_API_KEY`, a personal API key, as well as the forge's                                   |
| `gitlab:group/name@linear:ASH` | GitLab                     | Linear team `ASH` | both                                                                                           |

Ash finds a GitHub token in `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`.

A ticket adds its number: `owner/name#12`, `gitlab:group/name#12`. A Linear ticket can also be named as Linear names it, with the code's project in `--repo`: `ash run linear:ASH-12 --repo owner/name`. Everything else works the same way: the same labels (created in the tracker on first use), the same markers on Ash's comments, and merge requests stand in for pull requests on GitLab. A few things differ:

- **GitLab.** A draft is marked by its title (`Draft: …`). Comments on lines of the diff reach the builder; GitLab's approvals have no text, so there are no review summaries. Blocking links need GitLab Premium; on the free tier, and for an epic's tickets, Ash reads [links written in the description](dependency-trees.md#tickets-in-several-repositories).
- **Linear.** Ash's hidden comment markers show as a small `[ash:plan]` line, because Linear's editor doesn't keep HTML. Blocking comes from Linear's "blocks" relations and epics from sub-issues, both across teams too. Several repositories can share a team under one `ash serve`: label each ticket with its repository, such as `acme/shop-api`, or it doesn't start. The pull request says `Closes ASH-12`, which Linear's GitHub and GitLab integrations use to link it and close the ticket on merge. Without an integration the ticket stays open after the merge, and the control plane takes its "PR open" label off.

Git signs in to GitLab with the token through an extra header in its environment, never in a remote URL. Webhooks are GitHub's only: watch other projects by polling.
