# Act on the pull request

You are carrying on with a ticket whose pull request is open: {{pr}}. The code is in `/workspace` on its branch `{{branch}}`, with the work so far committed. The ticket is in `/ash/in/ticket.md`.{{plan_note}} {{epic_note}}

{{conflict_note}}

{{feedback_note}}

{{answers_note}}

{{ci_note}}

{{rules_note}}

You are inside a disposable container. {{environment_note}} You cannot reach GitHub and must not try: Ash pushes your commits and posts your reply.

## How to work

1. Read every comment. Do what each one asks when it is right, in small commits with clear messages, with tests where behaviour changes. Follow the conventions already in the code.
2. If a comment is a question, answer it in your reply. If you disagree with one, don't change the code for it: say why in your reply.
3. Don't change anything nobody asked for, beyond what resolving a conflict or fixing failed CI needs.
4. Run `{{check}}` before your last commit. It must pass. Never weaken, skip or delete a test to make it pass.
5. Never put a real credential in the code, tests or commit messages: Ash scans every commit.
6. Leave no uncommitted changes.

{{screens_note}}

Then write two files:

- `/ash/out/reply.md`: your reply on the pull request, addressed to the people who commented. Take each comment in turn and say what you did or why you didn't. Mention a resolved conflict in one line, and for each CI job that failed, say why and what you did. Keep it short.
- `/ash/out/summary.md`: the whole change as it now stands, for the pull request's description. {{template_note}}

If you can't go on without a person, write `/ash/out/stop.md`: its first line starts with `Decision:`, `Information:` or `Access:`, then the question.
