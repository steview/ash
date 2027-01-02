# Trackers and code hosts

Tickets live in a tracker and code in a forge. GitHub, GitLab and Azure DevOps are both. Linear and Jira are trackers, paired with a project on a code host. Bitbucket is a code host, paired with Linear or Jira for the tickets. Tickets can also be [Markdown files](tickets-in-files.md) on your machine, with the code on any of the code hosts. Name a project on the command line as:

| Project                                 | Code                           | Tickets                        | Sign-in                                                                                        |
| --------------------------------------- | ------------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `owner/name`                            | GitHub                         | GitHub issues                  | a GitHub token, found as below                                                                 |
| `gitlab:group/name`                     | GitLab (subgroups allowed)     | GitLab issues                  | `GITLAB_TOKEN`, an access token with the `api` scope; `GITLAB_URL` for a self-managed instance |
| `owner/name@linear:ASH`                 | GitHub                         | Linear team `ASH`              | `LINEAR_API_KEY`, a personal API key, as well as the forge's                                   |
| `gitlab:group/name@linear:ASH`          | GitLab                         | Linear team `ASH`              | both                                                                                           |
| `owner/name@jira:ASH`                   | GitHub                         | Jira Cloud project `ASH`       | `JIRA_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN`, [as below](#jira), as well as the forge's       |
| `gitlab:group/name@jira:ASH`            | GitLab                         | Jira Cloud project `ASH`       | both                                                                                           |
| `bitbucket:workspace/name@jira:ASH`     | Bitbucket Cloud                | Jira Cloud project `ASH`       | `BITBUCKET_TOKEN`, [as below](#bitbucket), as well as Jira's                                   |
| `bitbucket:workspace/name@linear:ASH`   | Bitbucket Cloud                | Linear team `ASH`              | `BITBUCKET_TOKEN` and `LINEAR_API_KEY`                                                         |
| `azure:organisation/project/name`       | Azure Repos                    | Azure Boards, the same project | `AZURE_DEVOPS_TOKEN`, [as below](#azure-devops)                                                |
| `owner/name@azure:organisation/project` | GitHub                         | Azure Boards                   | `AZURE_DEVOPS_TOKEN`, as well as the forge's                                                   |
| `owner/name@files:folder`               | GitHub, or any other code host | Markdown files in `folder`     | only the code host's                                                                           |

Any code host goes with any tracker, so `azure:organisation/project/name@jira:ASH` works too.

Ash finds a GitHub token in `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`.

A ticket adds its number: `owner/name#12`, `gitlab:group/name#12`, `azure:organisation/project/name#12`. A ticket in Linear or Jira can also be named as they name it, with the code's project in `--repo`: `ash run linear:ASH-12 --repo owner/name`, or `jira:ASH-12`. Everything else works the same way: the same labels (created in the tracker on first use), the same markers on Ash's comments, and merge requests stand in for pull requests on GitLab. A few things differ:

- **GitLab.** A draft is marked by its title (`Draft: …`). Comments on lines of the diff reach the builder; GitLab's approvals have no text, so there are no review summaries. Blocking links need GitLab Premium; on the free tier, and for an epic's tickets, Ash reads [links written in the description](dependency-trees.md#tickets-in-several-repositories).
- **Linear.** Ash's hidden comment markers show as a small `[ash:plan]` line, because Linear's editor doesn't keep HTML. Blocking comes from Linear's "blocks" relations and epics from sub-issues, both across teams too. Several repositories can share a team under one `ash serve`: label each ticket with its repository, such as `acme/shop-api`, or it doesn't start. Linear can also move a ticket to In Progress when its pull request opens. Ash looks again for half a minute, and puts the ticket back in review once. The pull request says `Closes ASH-12`, which Linear's GitHub and GitLab integrations use to link it and close the ticket on merge. Without an integration the ticket stays open after the merge, and the control plane takes its "PR open" label off.
- **Jira, Bitbucket and Azure DevOps.** See below.

## Ticket statuses

Ash shows where a ticket is with the tracker's [own statuses](configuration.md#ticket-statuses), as well as its labels:

| Tracker      | What Ash changes                                               | What it needs                                                                                                                                                      |
| ------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub       | The issue's status, which is in public preview                 | The triage role or above, or a GitHub App that can write issues. Repositories without issue statuses can use a [project board](project-boards.md) instead          |
| GitLab       | The issue's status                                             | GitLab Premium or Ultimate, 18.2 or later. The free tier has no statuses, so tickets there have only the labels                                                    |
| Linear       | The issue's status                                             | Nothing more                                                                                                                                                       |
| Jira         | The issue's status, by the moves the project's workflow allows | The **Transition issues** permission. Ash makes one move at a time, so if your workflow has steps between To Do and work in progress, the ticket stays where it is |
| Azure Boards | The work item's state, by what each state counts as            | Nothing more. For review it uses a state called that, such as In Review, if the process has one                                                                    |
| Files        | `status` in the ticket's file                                  | Nothing more                                                                                                                                                       |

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
- **Closing a ticket.** A ticket is closed when its status is in Jira's "Done" category. Ash [moves tickets](#ticket-statuses) as far as review but never to Done, and `Closes ASH-12` in a pull request doesn't either. To have a merge close the ticket, connect Jira to your code host and add an automation rule that moves it to Done when its pull request is merged. Without one, move it by hand, or the tickets it blocks keep waiting.
- **The dependency tree** in an epic is text, because Jira doesn't draw Mermaid.

Several repositories can share a project under one `ash serve`: label each ticket with its repository, as with Linear.

## Bitbucket

Ash works with Bitbucket Cloud, not Bitbucket Data Center. Bitbucket's own issues ended in August 2026, so its projects always name a tracker: `bitbucket:workspace/name@jira:ASH`, `@linear:ASH` or `@files:folder`.

`BITBUCKET_TOKEN` is an [API token](https://id.atlassian.com/manage-profile/security/api-tokens) of the account Ash uses. Make it with **Create API token with scopes**, choose Bitbucket, and give it:

- `read:repository:bitbucket` and `write:repository:bitbucket`
- `read:pullrequest:bitbucket` and `write:pullrequest:bitbucket`
- `read:pipeline:bitbucket`, for the builder to read the logs when [Bitbucket Pipelines fails](pull-requests.md#when-the-projects-ci-fails)
- `read:workspace:bitbucket` and `admin:repository:bitbucket`, only if [planning](repository-list.md#repositories-that-dont-exist-yet) should offer to create repositories. Bitbucket puts them in the workspace's oldest project, so a new workspace needs a project first

It is a different token from Jira's, which has no scopes. The account needs the **Admin** permission on the repository, because Bitbucket tells only administrators who else can push, and Ash [listens only to them](who-ash-listens-to.md). `ash doctor --repo bitbucket:workspace/name@jira:ASH` checks this.

What to expect:

- **Descriptions and comments.** Bitbucket shows HTML as plain text, so the parts that fold away elsewhere, such as what the reviewers wrote, are open under a heading. Ash's hidden lines look like `[ash:ticket ash-12]: #` when you edit a description. Leave them there: Ash finds its pull requests by them.
- **No labels.** Bitbucket's pull requests have none. One that Ash couldn't verify says so in its description, and in its title if it was opened that way.
- **Reviews.** Comments, and comments on lines and files, reach the builder. Approving or asking for changes has no text, so write what you want changed in a comment.
- **Closing a ticket.** As with [Jira](#jira) and Linear on any code host, a merge closes the ticket only if the tracker is connected to Bitbucket and set to do that.
- **Merged branches.** Ash's pull requests ask Bitbucket to delete their branch when they are merged.
- **Request limits.** Bitbucket limits how many requests an account makes in an hour. If `ash serve` watches several Bitbucket projects and the log says it was asked to wait, poll less often with `--interval`.

## Azure DevOps

Ash works with Azure DevOps Services, at dev.azure.com, not Azure DevOps Server. Name a repository as `azure:organisation/project/name`. The last part can be left out when the repository has the project's name, as its first one does. For a name with spaces, put quotes around it.

`AZURE_DEVOPS_TOKEN` is a [personal access token](https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate) of the account Ash uses. Make it in Azure DevOps under **User settings**, **Personal access tokens**, for your one organisation, with these scopes:

- **Work Items**: Read & write
- **Code**: Read & write, if the code is there
- **Build**: Read, if the code is there, to follow [the project's pipelines](pull-requests.md#when-the-projects-ci-fails)
- **Identity**: Read, which Ash needs to tell [who can write](who-ash-listens-to.md)

Only if [planning](repository-list.md#repositories-that-dont-exist-yet) should offer to create repositories, make that **Code**: Read, write & manage, and add **Project and Team**: Read.

The account needs the **Contribute** and **Contribute to pull requests** permissions on the repository, and **Edit work items in this node** on the project's top area. The project's Contributors have them all. `ash doctor --repo azure:organisation/project/name` checks this.

What to expect of Azure Boards:

- **Numbers.** Work items are numbered across the organisation. Ash works only on those of the project you name. With the code in Azure Repos a ticket is `#12`, and anywhere else `AB#12`, which is how the Azure Boards app for GitHub links them.
- **Labels** are tags. Azure DevOps makes them as they are used, so they have no colours or descriptions.
- **Text.** Ash reads a work item's description, repro steps and acceptance criteria. It writes Markdown, so a description written in the older editor becomes Markdown when Ash changes it, as it does to an epic's.
- **New tickets.** `ash plan apply` creates the types your process plans with: an Epic, and a User Story, Product Backlog Item, Issue or Requirement. It can't fill in other fields that your process requires.
- **Closing a ticket.** When the code is in Azure Repos, Ash links the pull request to its work item and asks Azure DevOps to complete the work item with it. Whoever completes the pull request can change that. From another host, `Fixes AB#12` does the same where Azure Boards is connected to it.
- **The dependency tree** in an epic is text.

What to expect of Azure Repos:

- **Long descriptions.** A pull request's description holds 4,000 characters. Ash puts the rest in a comment, and changes both together. Leave that comment there.
- **Comments.** Ash's have no status to resolve, so they don't hold up a merge where every comment must be resolved. Comments on files and lines reach the builder. A vote has no text, so write what you want changed in a comment.
- **Merged branches.** Ash's pull requests ask Azure DevOps to delete their branch when they are completed.

Several repositories in one project share its work items. To watch them under one `ash serve`, label each ticket with its repository's path, such as `organisation/project/name`, or it doesn't start.

## Git and webhooks

Git signs in to GitLab, Bitbucket and Azure Repos with the token through an extra header in its environment, never in a remote URL. Webhooks are GitHub's only: watch other projects by polling.
