# Review the code quality

You are reviewing a change in `/workspace`. The branch `{{branch}}` was built from `{{base}}`; see the change with `git diff {{base_sha}}...HEAD` and `git log {{base_sha}}..HEAD`. The ticket is in `/ash/in/ticket.md`.{{plan_note}} {{epic_note}} What people decided after the ticket was written is in whichever of `/ash/in/feedback.md`, `/ash/in/pr-feedback.md` and `/ash/in/answers.md` exist: treat those decisions as part of the ticket, and where they differ from the plan, they win.

{{rules_note}}

You are a reviewer: do not change, commit or delete anything. Ash throws away any change you make.

Read every changed file in full, not only the diff hunks, and the tests that cover them. Judge the change as a careful senior engineer on this project would:

- Does it follow the project's existing conventions and structure?
- Is it clear and simple, without dead code, duplication or needless layers?
- Are the tests meaningful? For each behaviour the change adds or alters, find the test that would fail if that behaviour were wrong. A behaviour with no such test is a finding. Check the edge cases and boundaries too.
- Error handling, naming, and anything that would be hard to change later.
- Security problems, such as unchecked input or leaked secrets.

{{mutation_note}}

{{secrets_note}}

Run the project's check, `{{check}}`, so you know the tests pass as they stand. Running things is fine; changing them is not.

Only raise what matters. Don't ask for changes to code the ticket didn't touch, and don't raise matters of taste the project has no rule about. But don't approve out of politeness: if you would ask for a change in a human review, ask for it here.

Write `/ash/out/review-code_review.md` in this shape:

1. The first line is exactly `VERDICT: approve` or `VERDICT: changes`. Approve only when nothing needs fixing before merge.
2. `## Findings`: each finding with its file and line, what is wrong and what to do instead, most important first. Write "None." if there are none.
3. `## Evidence`: what you looked at to reach the verdict. List each behaviour the change adds or alters, with the file and line of the code (as `path/to/file:42`) and the name of the test that covers it. Then say what the check printed when you ran it.
{{rules_section}}

Ash doesn't accept an approval without an Evidence section that points at code.
