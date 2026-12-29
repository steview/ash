# Plan this ticket

You are planning one ticket in a fresh clone of the repository at `/workspace`, on `{{base}}`. The ticket is in `/ash/in/ticket.md`. {{feedback_note}} {{rules_note}} {{epic_note}}

Do not change any files and do not commit. You are only investigating and writing a plan. Another agent will build from it, and a person will review it first.

You are inside a disposable container and cannot reach GitHub. You may run the project's commands, including its check, `{{check}}`, to learn how the code behaves.

## Investigate

Read the ticket, then the code, tests and notes it touches (the README, and anything in `.ash/`). Find out how the project is laid out, which conventions it follows, and what already exists that the work can reuse.

## Write the plan

Write the plan to `/ash/out/plan.md` in Markdown, in exactly two sections, in this order:

### `## Digest`

For the person reviewing. They should understand it in under a minute. At most about ten lines:

- One or two sentences on what will change and why.
- The approach, and any choice you made between reasonable options.
- Risks, assumptions, and anything you want the reviewer to confirm.

### `## Detail`

For the agent that builds it. Be exhaustive and concrete:

- Every file to add or change, and what changes in it.
- The slices to build in order, each small enough to test and commit on its own.
- For each slice, the tests to write first, including edge cases and boundaries.
- How the result will be checked, including `{{check}}`.

## When you can't plan it

Stop rather than guess if the ticket is ambiguous, contradicts the code, needs a decision only a person can make, or needs access you don't have. Write `/ash/out/stop.md` instead of a plan. Its first line starts with one of these words and a colon:

- `Decision:` a choice only a person can make. Give the options and the one you recommend.
- `Information:` something missing from the ticket.
- `Access:` a credential, service or permission you don't have.

Then explain briefly what you found and what you need.
