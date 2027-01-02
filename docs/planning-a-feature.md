# Planning a feature

`ash plan` turns a brief into small tickets, across as many repositories as the work needs. The result is a folder of files that you can read, edit and share. Nothing is created in a tracker until you run `ash plan apply`. Or leave the tracker out, and [build from the files](tickets-in-files.md).

```sh
ash plan --repo acme/shop-web brief.md              # one repository
ash plan --suite catalog-info.yaml brief.md         # several
ash plan apply plans/online-orders                  # create the epic and tickets
```

The brief is Markdown or plain text, and can be more than one file. For several repositories, [`ash suite`](repository-list.md) makes the list; one called `catalog-info.yaml` in the folder you're in needs no `--suite`.

## What happens

1. **The planner reads every repository**, checked out side by side in one container. It can reach its own model and nothing else, so it never sees the tickets you already have.
2. **It asks you what only you can decide**, in the terminal, with a recommended answer to each question. Press Ctrl-C to stop, and run the same command to carry on. `--yes` takes the recommended answers, and the digest lists them.
3. **It writes the plan.** Ash checks that every ticket has one of your repositories and acceptance criteria, that nothing waits for itself in a loop, and that a repository with no code yet starts with one ticket that sets it up. A plan that fails goes back to the planner.
4. **A second agent compares the plan with the brief.** It looks for gaps, and for acceptance criteria that are too vague to test. The planner puts them right, for as many rounds as [`review.max_fix_rounds`](configuration.md) allows. Anything left is listed in the digest, and never stops you.
5. **You decide.** Ask for changes there and then, edit the files, or run `ash plan change <folder>` later: it starts from your edits.

## The plan folder

```text
plans/online-orders/
  digest.md                                      read this first
  brief.md                                       what you asked for
  catalog-info.yaml                              the repositories
  backlog/
    config.yml
    docs/doc-1 - Shared design.md                what the tickets must agree on
    tasks/task-1 - Return stock levels.md
    tasks/task-2 - Show out of stock on the website.md
```

Ticket files are in the format of [Backlog.md](https://github.com/MrLesk/Backlog.md), an open source tool. You don't need it installed, but with it you get a board, and can export the plan as a website. `repo` is Ash's one addition:

```markdown
---
id: TASK-2
title: Show out of stock on the website
status: To Do
assignee: []
created_date: 2026-12-29 16:00
labels: []
dependencies:
  - TASK-1
repo: acme/shop-web
---

## Description

Customers find out that an item has run out only when their order fails.

## Acceptance Criteria

<!-- AC:BEGIN -->

- [ ] #1 Given "Blue mug" has 0 in stock, when a customer opens its page, then it says "Out of stock" and has no Order button

<!-- AC:END -->
```

`doc-1` is the epic's text. It says what the work is for, records the shared design, such as an API that two repositories must agree on, and holds acceptance criteria that only show when several repositories work together. You check those yourself once the tickets are done, because Ash builds and tests one repository at a time.

To review a plan as a team, commit the folder and discuss it in a pull request, or send it to someone.

## Building from the files

The tickets don't have to go in a tracker. `ash serve --repo acme/shop-web@files:plans/online-orders` works from the plan's own files: see [tickets in Markdown files](tickets-in-files.md). Once work has started that way, `ash plan change` and `ash plan apply` refuse the folder, so that nothing is lost or built twice.

## Creating the tickets

`ash plan apply <folder>` creates the epic and its tickets in your trackers. The folder can be one that you, or someone else, edited or wrote from scratch: it needs `backlog/config.yml` with a `project_name`, and tickets with a `repo`, a description and acceptance criteria.

1. **Every repository must exist.** Ash lists any that don't, and [offers to create them](repository-list.md) if it can. Until they all exist it creates no tickets.
2. **It compares the plan with the tickets you have**, for the first time, and asks about each that looks like one already open: use that one, or create another. With `--yes`, it uses one with the same title and creates the rest.
3. **It shows what it will create, and asks.** Where there is no terminal to ask in, such as in a script, it creates nothing unless you add `--yes`. Then it creates the epic, and the tickets with what blocks them first. The epic goes in the repository that the list names, or in `--epics <project>`.
4. **It adds the links**: [each tracker's own](dependency-trees.md#tickets-in-several-repositories) where it has them, and in the description where it doesn't. The tree goes in the epic's description.

Each ticket's address is written into its file as soon as it exists. If something goes wrong part of the way, run the same command again: it carries on, and creates nothing twice.

From then on the tracker is in charge. Change tickets there: Ash doesn't copy changes back to the files, and `ash plan change` refuses. Nothing starts until you add `ash:go` to a ticket. You can add it to all of them at once: `ash serve` starts each when what blocks it is done. Give it every repository the plan uses.

The planner and builder of each ticket, and its reviewers, also read the epic, so that they keep to the shared design. If you change the design, change it in the epic.

## Acceptance criteria

The planner writes criteria that someone could turn straight into end-to-end tests. Nobody has to: a project that prefers unit or integration tests uses the same ones. They describe what a person or another system does and sees, use real values, stand alone, and cover failures and limits. A ticket that changes nothing visible, such as a refactor, says how to tell it is done in whatever way fits.

If you want end-to-end tests, say so in the project's [rules](learning-from-reviews.md), `.ash/rules.md`, which every builder and reviewer follows.

## Planning from an earlier point

`--at` plans as if a repository were still at an earlier commit, branch or tag. The planner sees none of what came later, not even in the history. This helps when you want to compare Ash's tickets with ones you wrote yourself:

```sh
ash plan --repo acme/shop-web --at v1.2.0 brief.md
ash plan --at acme/shop-web=v1.2.0 --at acme/shop-api=4f2c9e1 brief.md
```

## The agents

The planner uses the `roles.plan` settings, and the second agent those of `roles.correctness_review`, from the first repository that has a [`.ash/config.yml`](configuration.md). `--agent`, `--model` and `--sandbox` override them. Both run on your machine with Docker or Podman: planning doesn't work in Daytona or Claude cloud sessions yet.
