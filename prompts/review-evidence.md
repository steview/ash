# Show your evidence

You approved the change, but your review has {{missing}}, so Ash can't accept the approval as it stands.

Look again at the change. For each behaviour it adds or alters, and for each acceptance criterion in `/ash/in/ticket.md`, find the code (as `path/to/file:42`) and the test that covers it. Run `{{check}}` if you haven't.{{rules_note}}

Then rewrite `/ash/out/{{output}}` in full, in the shape you were given: the `VERDICT:` line, `## Findings`, `## Evidence` and any other section it asked for. If looking again shows something is missing, untested or against a rule, change your verdict to `VERDICT: changes` and say what.

Do not change, commit or delete anything else.
