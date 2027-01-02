# Project boards

`ash serve` can keep a project board up to date, so that it always shows where each ticket really is. It is off until a project names its board. Ash works with GitHub Projects today, for tickets that are GitHub issues.

## Set it up

1. Give the board's address in `.ash/config.yml`:

   ```yaml
   board:
     url: https://github.com/users/you/projects/3
   ```

2. Let Ash's sign-in change the board. Access to the repository isn't enough:

   | Whose board       | What works                                                                                                                                                             |
   | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | A person's        | A classic token with the `project` scope. With the GitHub CLI's login, run `gh auth refresh -s project`. GitHub Apps and fine-grained tokens can't reach these boards. |
   | An organisation's | The same, or a GitHub App or fine-grained token with read and write access to the organisation's Projects.                                                             |

   To use a different token just for the board, such as when Ash signs in as a GitHub App, export it as `ASH_BOARD_TOKEN`. It needs the `repo` scope too if the repositories are private.

3. See what Ash would do, without changing anything:

   ```sh
   ash board owner/name --check --config .ash/config.yml
   ```

4. Get the config onto the default branch, which is where `ash serve` reads it. It notices within five minutes, without a restart.

`ash board owner/name` without `--check` updates the board once. `ash doctor --repo owner/name` checks that Ash can change it. Several projects can name the same board, for example in a [shared config](configuration.md#sharing-settings-between-projects).

## What it does

- **Every ticket and epic is added**, open or closed, except those closed as not planned or as a duplicate. To leave out others, list labels under `exclude`.
- **Each goes in the column for its real state.** Tickets that Ash isn't working on count too: one is under review when an open pull request in its repository says `Closes #12`, and done when it is closed.
- **An epic** (a ticket labelled `ash:epic`) is in progress once any of its tickets has started, and done when all of them are, in every repository. Closing the epic makes it done as well.
- **Changes show within about 30 seconds.** Every five minutes Ash also reads everything again, which catches what was missed and puts back cards that were moved by hand to a column that doesn't match.
- **Nothing is ever removed.** Archived cards stay archived. A ticket that is excluded or closed as not planned after it was added stays where it is.

If something is wrong, such as a missing permission or a column that isn't there, `ash serve` logs it and shows it on the [status page](control-plane.md#status-page), and tickets carry on as usual. It tries again five minutes later.

GitHub Projects have automations of their own, under **Workflows** in the board's menu, and new boards start with some of them on. Two are worth knowing about:

- **Auto-close issue** closes a ticket when its card moves to Done. That includes an epic that Ash moves there because all its tickets are done, and any card a person moves there by hand.
- **Pull request linked to issue** moves a ticket to In progress when a pull request is linked to it, even an old one that was closed. Where that isn't the ticket's real state, Ash puts it back within five minutes. Turn the rule off to avoid the flicker.

GitHub issues also have a status of their own, which Ash [sets without a board](configuration.md#ticket-statuses). A board can follow it: turn on **status sync** in the project's workflows, if the same account or organisation owns both.

## Choose the columns

Ash finds columns with the usual names, such as Todo or Backlog, In progress, In review and Done. If yours differ, or you want more detail, say which column is for which state:

```yaml
board:
  url: https://github.com/orgs/acme/projects/3
  exclude: [internal]
  columns:
    not_started: [Backlog, Ready]
    in_progress: Doing
    waiting: Needs a person
    done: Shipped
```

The states are `not_started`, `planning`, `building`, `waiting` (for a person to read a plan or answer), `review` (a pull request is open) and `done`. Those in the middle go in the `in_progress` column unless you give them their own, so a board with three columns works. With a list, Ash puts tickets in the first column and leaves alone those already in any of the others: here, people can move a ticket from Backlog to Ready.

A GitHub Project's columns are the options of its **Status** field.

To have tickets assigned to someone as they start, see [who tickets are assigned to](configuration.md#who-tickets-are-assigned-to). That works without a board.
