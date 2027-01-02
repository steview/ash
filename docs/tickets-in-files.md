# Tickets in Markdown files

Ash can take its tickets from Markdown files in a folder on your machine, with no tracker, account or token for them. The code still lives on a code host, where Ash opens its pull requests: any that Ash supports.

```sh
ash serve --repo acme/shop-web@files:plans/online-orders
```

After `@files:` comes the folder that holds the `backlog` folder. `@files` alone means the folder you are in. To work on one ticket by hand, name its file:

```sh
ash run "plans/online-orders/backlog/tasks/task-2 - Show out of stock.md" --repo acme/shop-web
```

`acme/shop-web@files:plans/online-orders#2` means the same ticket.

## The files

The format is that of [Backlog.md](https://github.com/MrLesk/Backlog.md), an open source tool. You don't need it, but with it you get a board and commands to edit tickets. There are three ways to start:

- **From a plan.** [`ash plan`](planning-a-feature.md) writes its tickets this way, so a plan can be built as it is. Use this instead of `ash plan apply`, not as well.
- **From a project that uses Backlog.md already.** Ash reads the tickets in `backlog/tasks`, and uses the statuses in `backlog/config.yml`.
- **By hand.** Put files in `backlog/tasks`, named `task-1 - Fix the till.md` and so on. A file can be only text: Ash adds the rest when it first changes it.

| Field          | What Ash does with it                                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `labels`       | Ash's labels, such as `ash:go`, and your own                                                                                       |
| `status`       | Shows where the ticket is. The last status in the list means done                                                                  |
| `dependencies` | The tickets that must be done first                                                                                                |
| `repo`         | The project the ticket's code is in, when the folder has tickets for [several](#several-repositories)                              |
| `assignee`     | Set if you use [`assign`](configuration.md)                                                                                        |
| `ticket`       | The ticket's address in a tracker, which `ash plan apply` writes. Ash leaves such a file alone, because the ticket lives there now |

Ash only works on tickets with whole numbers, so it leaves out Backlog.md's subtasks, such as `task-1.2`, and its drafts.

## Moving a ticket on

It works as it does in a tracker, but in the file:

1. **Start it.** Add `ash:go` to its labels and save. Ash writes its plan in the file's Comments section, and changes the label to `ash:plan-review`.
2. **Answer.** Type your reply below the plan, or below a question Ash asks, at the end of the file. Nothing around it is needed: Ash puts it in Backlog.md's format when it next writes there.
3. **Approve.** Put `ash:go` back. Ash builds the ticket and opens the pull request.
4. **Merge.** `ash serve` sees the merge, sets the ticket's status to done, and starts what was waiting for it.

With Backlog.md, step 1 is `backlog task edit 1 2 3 --add-label ash:go`, which also shows that you can release a whole plan at once: each ticket starts when the ones it depends on are done. To go from files to pull requests without stopping for plans, add `ash:no-plan` too, or set `plan_review: false` in `.ash/config.yml`.

Without `ash serve` running, nothing notices a merge, so set the status to done yourself.

Save your editor's changes before you add `ash:go`, and reload the file when it says that it changed on disk: Ash writes to it while it works.

## Where to keep the folder

Ash changes the files where they are, on your machine. Its work on the code happens in clones of its own, so its changes to the files are never in a ticket's branch or pull request. Pull requests name the ticket, such as `TASK-2`, but never the file or its folder. What agents write there can still describe what the ticket says.

- **Outside the repository** is simplest.
- **In the repository** works too. Ash's changes then show up as changes you haven't committed: commit them, or ignore the folder. Keep to one checkout that stays on one branch, because the tickets go when you switch to a branch without them.

Ash names branches after the folder, such as `ash/online_orders-2-show-out-of-stock`, because every plan numbers its tickets from 1. So don't rename the folder while its pull requests are open, and don't give two plans for one project folders of the same name.

If Ash runs [in a container](development.md#releasing), mount the folder there.

## Who can start work

Anyone who can change the files can release a ticket, and Ash trusts everything in them. There is no account to check, so the folder's permissions are what protects it. Be careful with a folder inside a repository: a branch or pull request from someone else can bring in a ticket that is labelled `ash:go` already. Don't check such a branch out in the folder that `ash serve` watches. [Who Ash listens to](who-ash-listens-to.md) has the rules for trackers and pull requests.

## Several repositories

One folder can hold tickets for several repositories, as plans often do. Each ticket's `repo` says which it is for. Watch them together:

```sh
ash serve --repo acme/shop-api@files:plans/online-orders acme/shop-web@files:plans/online-orders
```

A ticket for a repository that Ash isn't watching doesn't start, and the log says so. `ash serve` watches one folder for each repository at a time.

Agents read a plan's shared design with every ticket, and Ash keeps the [dependency tree](dependency-trees.md) in it up to date.

## What it can't do

- [Project boards](project-boards.md) only hold GitHub issues. `backlog board` shows the files.
- Ash can't read or change tickets that are only in the repository on the code host.
- Links in the description to tickets [in a tracker](dependency-trees.md#tickets-in-several-repositories) work, if Ash can sign in there. Tickets in a tracker can't link to files.
