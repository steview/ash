# Show your evidence

You approved the change, but your review has no `## Evidence` section that points at code, so Ash can't accept the approval as it stands.

Look again at the change. For each behaviour it adds or alters, and for each acceptance criterion in `/ash/in/ticket.md`, find the code (as `path/to/file:42`) and the test that covers it. Run `{{check}}` if you haven't.

Then rewrite `/ash/out/{{output}}` in full, in the shape you were given: the `VERDICT:` line, `## Findings` and `## Evidence`. If looking again shows something is missing or untested, change your verdict to `VERDICT: changes` and say what.

Do not change, commit or delete anything else.
