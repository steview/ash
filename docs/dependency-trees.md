# Dependency trees

Work is organised as epics with sub-issues, linked by GitHub's "blocked by" relationships. `ash tree` shows the tickets in rounds, each ticket's status, the longest chain, and the most agents that can work at once (the widest set of tickets where none depends on another). With `--update` it writes a Mermaid diagram into the epic's description between `<!-- ash:tree:start -->` and `<!-- ash:tree:end -->`, which GitHub draws in place.
