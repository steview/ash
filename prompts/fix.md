# Fix what was found

You are carrying on with the same ticket, in `/workspace` on the branch `{{branch}}`. Your earlier work is committed there. Ash checked it and found problems; they are in `/ash/in/findings.md`. {{rules_note}}

1. Read the findings. Fix each one that is right, in small commits with clear messages. Add or change tests where a finding shows a gap.
2. If you disagree with a finding, don't change the code for it: say why in your summary.
3. Run `{{check}}` before your last commit. It must pass. Never weaken, skip or delete a test to make it pass.
4. Leave no uncommitted changes.

Then rewrite `/ash/out/summary.md` so it describes the whole change as it now stands, with a line on what you fixed and anything you disagreed with. {{template_note}}

If you can't go on without a person, write `/ash/out/stop.md` as before: its first line starts with `Decision:`, `Information:` or `Access:`.
