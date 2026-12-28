# Learning from reviews

**Partly proven.** Claude has written a sensible rule from a test review of a finished pull request. Ash hasn't yet opened a proposal on a real project.

When people merge or close one of Ash's pull requests, `ash serve` reads what they said on it, what they said on the ticket while it was open, and any commits they pushed to it themselves. If something was corrected or turned down for a clear reason, and it would come up again on other tickets, an agent writes it as a short rule. Ash proposes the rule as a pull request that edits `.ash/rules.md`, with a link to the review behind it and why it was written. **Nothing changes until you merge it.** Edit the file on the branch first if the wording is wrong, or close the pull request to turn it down.

- **One proposal at a time.** While one is open, Ash adds what it learns next to it, on the branch `ash/rules`, and keeps your edits.
- **Once merged, every role follows the rules.** The planner, builder and reviewers get the file as it is on the base branch, so a change can't alter the rules it is judged by. Where a rule and the ticket differ, the ticket wins.
- **Reviewers must show they checked them.** An approval without a **Rules** section is sent back once, as one without evidence is. If it still has none, the pull request says so.
- **Most pull requests cost nothing.** Without a person's comment or commit, no agent runs. Comments from Ash, other apps and people who can't write to the project don't count.
- **It waits ten minutes** after a pull request closes, so you have time to say why, and looks at each one once. Pull requests that closed before Ash first watched the project are left alone: `ash learn owner/name 71` learns from any finished one, and `--no-pr` shows the result without proposing it. Commits you pushed are only noticed on pull requests opened by this version of Ash or later.

You can also write rules in `.ash/rules.md` yourself, one bullet each. `roles.learn` picks the agent and model, and `learn: false` in `.ash/config.yml` stops Ash proposing rules; it still follows the ones there.
