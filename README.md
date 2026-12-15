# model-router marketplace

One plugin: `model-router`, which routes each Claude Code turn and each generic or workflow subagent to the model the work needs (Haiku, Sonnet, Opus, and Fable where your plan includes it).

## Install on any machine

```
claude plugin marketplace add truerevelationR2D2/model-router
claude plugin install model-router@rcarter-local --scope user
```

User scope turns it on for every project and every Claude Code session on that machine. Restart Claude Code afterwards, then run `/router status`.

## Update

```
claude plugin marketplace update rcarter-local
claude plugin update model-router@rcarter-local
```

See `model-router/README.md` for options, the decision log and limits.
