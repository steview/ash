# Branches and pull requests

Everything Ash opens shows which ticket it is for. For ticket 12, "Add serving sizes":

|             | GitHub or GitLab issues, or Azure DevOps with its code | Linear or Jira                 |
| ----------- | ------------------------------------------------------ | ------------------------------ |
| Branch      | `ash/12-add-serving-sizes`                             | `ash/ash-12-add-serving-sizes` |
| Title       | `(#12) Add serving sizes`                              | `(ASH-12) Add serving sizes`   |
| Description | starts with a line that closes the ticket on merge     | the same                       |

A work item in Azure Boards for code on another host is `AB#12`, and its branch `ash/ab-12-add-serving-sizes`.

To follow your project's own rules, set any of these under `pulls` in `.ash/config.yml`, on the branch Ash works from. `ash init` asks about the first two, and `ash doctor` shows an example of each.

```yaml
pulls:
  branch: "{type}/{ticket}-{slug}" # feat/12-add-serving-sizes
  title: "{type}: {title} ({ticket})" # feat: Add serving sizes (#12)
```

Put quotes around a template: YAML gives braces, colons and `#` meanings of their own.

## What you can use

| Placeholder     | Is replaced by                                                                | Branch | Title | Description |
| --------------- | ----------------------------------------------------------------------------- | ------ | ----- | ----------- |
| `{ticket}`      | The ticket as people name it: `#12` or `ASH-12`. In a branch, without the `#` | yes    | yes   | yes         |
| `{key}`         | The ticket in lower case: `12` or `ash-12`                                    | yes    | yes   |             |
| `{slug}`        | Its title, shortened, with only letters a to z, digits and dashes             | yes    |       |             |
| `{title}`       | Its title, on one line, cut if it is too long for the forge                   |        | yes   |             |
| `{type}`        | A word for the kind of change, from the ticket's labels                       | yes    | yes   |             |
| `{closes}`      | A line that closes the ticket when the pull request is merged                 |        |       | yes         |
| `{url}`         | The ticket's address                                                          |        |       | yes         |
| `{summary}`     | What the builder says it changed, or your template, filled in                 |        |       | yes         |
| `{screenshots}` | The images that differ, if the project takes them                             |        |       | yes         |
| `{report}`      | Ash's gate results, the plan and both reviews                                 |        |       | yes         |

A branch needs `{ticket}` or `{key}`, and a title needs `{title}`. A description needs `{summary}`, `{report}` and one of `{closes}`, `{ticket}` and `{url}`. Ash refuses a config with a template that breaks these rules, and says why.

**Types.** `{type}` is `fix` for a ticket labelled `bug`, `docs` for `documentation`, and `feat` for any other. Add your own labels, or change the word for the rest:

```yaml
pulls:
  types:
    security: fix
    refactor: refactor
    default: chore
```

If a ticket has several of the labels, the first one listed wins.

## Your pull request template

If the project has its own pull request template, the builder fills it in as its summary. It keeps your headings, and ticks a box only if it made sure the statement is true. Ash finds the template where the forge does:

- **GitHub:** `pull_request_template.md` (or `.txt`) in `.github/`, the root or `docs/`.
- **GitLab:** `.gitlab/merge_request_templates/Default.md`.
- **Bitbucket:** `.bitbucket/pull_request_template.md`.
- **Azure Repos:** `pull_request_template.md` (or `.txt`) in `.azuredevops/`, `.vsts/`, `docs/` or the root. Ash doesn't read templates for one branch, or the additional ones people can pick.

Name another file with `template`, or turn this off with `template: false`. Ash reads the template from the base branch, so a change can't rewrite the form it is described by.

To change what goes around it, set `body`. This is the default:

```yaml
pulls:
  template: .github/PULL_REQUEST_TEMPLATE/feature.md
  body: |
    {closes}

    {summary}

    {screenshots}

    ---

    {report}
```

## Good to know

- **Ash's drafts say more in the title.** A draft that Ash couldn't verify starts with `[unverified]`, and GitLab's drafts start with `Draft:`. A rule that checks titles may turn these down until the draft is ready.
- **Keep the hidden first line of the description.** `<!-- ash:ticket 12 -->` is how Ash finds its pull request again on a branch that doesn't start with `ash/`. It also means you can change `branch` while pull requests are open.
- **Ash doesn't overwrite your branches.** If the name it wants is taken, it adds `-2`, `-3` and so on. Only a branch named `ash/<ticket>-…` is Ash's to replace, when it builds a ticket again.
- **Ash's proposals of new rules aren't for a ticket**, so they keep the branch `ash/rules` and their own title.
