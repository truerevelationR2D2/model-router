# model-router

Routes each turn of a Claude Code session, and each generic or workflow subagent that names no model or arrives set to Opus, to the model the work needs. Simple replies go to Haiku, general work to Sonnet, code to Opus, and architecture or security-critical design to Fable. Fable is used only on plans that include it in their limits (Max, Ultra, premium Team or Enterprise seats), and only under usage ceilings you set.

## How it decides

1. **Plan.** At session start it checks whether the session bills to an API, then reads the plan fields (and only those) from `~/.claude.json`. API billing wins over any subscription record, because an old Max record can outlive a switch to a key. It counts as API billing if any of these is set:
   - An API key or auth token in the environment.
   - A third-party provider (Bedrock, Vertex or Foundry) switched on (`1`, `true`, `yes` or `on`; `false` or `0` leaves it off).
   - `apiKeyHelper` in your settings.
   - An API key or provider variable in the settings `env` block.

   If it can't tell, it treats the plan as one without Fable. The `plan` option overrides detection of the subscription, but never API billing.
2. **Tier.** A local, rule-based classifier reads each prompt you send. Nothing leaves the machine. Rules are checked in this order:
   - **Critical:** threat models, ADRs, key management, security reviews, `packages/security`. Architecture, crypto, compliance and system design also count, but only with design intent ("propose", "compare", "should we"…). The topic's own words don't count as intent, so "fix the typo in the design doc" isn't critical. File paths are ignored too, so a typo fix in `docs/architecture.md` isn't critical either. A short question that only names a topic ("what is zero trust?") goes to Opus. So does a surface edit to critical material, even in a threat model, an ADR or `packages/security`, but only when the prompt asks for the edit ("fix the typo", "correct the wording"). A surface word that is only part of the subject ("the threat model for the log formatting service") never lowers the tier. Security work, key material (private, SSH, API or signing keys, certificates, `.env` files) included, never goes below Opus.
   - **Code:** code changes, source files, failures such as deadlocks and crashes, critical topics without design intent or named only in a path, and anything naming authentication, authorization, secrets, credentials, permissions or security tokens. Words that only look similar, such as "author" or "how many tokens", don't count.
   - **Quick:** a whole-prompt acknowledgement ("thanks"), or a short lookup with no "why", error or follow-on clause.
   - **Standard:** everything else.
   - **Approvals and follow-ups** ("yes, go ahead", "ok, now do the same for X") keep the current tier.
3. **Hysteresis.** A move to a stronger model happens at once. A move to a cheaper one waits for two lower-tier prompts in a row, so the prompt cache isn't thrown away for one "thanks". Critical is the exception: Fable is never held. The prompt after a critical one, even "yes" to the design, drops to Opus at once. The classifier reads the whole prompt. It skips only runs of 200 or more characters with no space (minified code, base64, pasted blobs), so a huge paste can't slow it down.
4. **One model per turn.** The decision is made when you send a prompt and is taken when the next turn starts. It holds for every step of that turn. A prompt typed mid-turn applies from the next turn. A turn the router didn't decide (notifications, scheduled tasks, slash commands) runs on the session's own model, held to `maxTier` and `minTier` when they are set. If Claude Code falls back to another model mid-turn, the rest of that turn stays on the fallback, and the next turn is routed again.
5. **Fable gate.** Fable is used only when all of these hold. Otherwise critical work runs on Opus.
   - The plan includes Fable.
   - A weekly usage reading exists. There is none before the session's first response, so the first turn never uses Fable.
   - Weekly usage is under `fableWeeklyCeiling` (default 50%).
   - 5-hour usage is under `fableFiveHourCeiling` (default 70%), when the account reports a 5-hour window. Some accounts report only the weekly one; then the weekly ceiling and the turn limit decide.
   - The session has used fewer than `fableTurnLimit` (default 6) Fable turns and subagents. A use is counted in the same step as the check, so subagents started together can't overshoot it. The one exception is a fork taken from a Fable turn: it always runs on its parent's model, so the router can't refuse it. It is counted, and it can take the count past the limit (see Limits).
6. **Haiku guard.** A turn stays off Haiku when the context passes 150,000 tokens, or when its size isn't known yet. A queued prompt is checked again when its turn starts, and a Haiku turn whose conversation grows past the limit mid-turn moves to Sonnet for the rest of it.

## Agents

| Agent | Model | Job | First line of its report |
|---|---|---|---|
| `model-router:architect` | Fable (Opus when the gate is closed) | Recommends designs; no edits | `RECOMMENDATION:` |
| `model-router:coder` | Opus | One scoped, verified change | `RESULT:` |
| `model-router:scout` | Haiku | Read-only lookups | `FOUND:` / `NOT FOUND:` / `ESCALATE:` |
| `model-router:reviewer` | Opus | Review gate: no Edit or Write tools; Bash only to run verification, enforced by its instructions, not by permissions | `VERDICT:` |

Generic subagents (`general-purpose`, `claude`) and workflow agents (`workflow-subagent`) get a model picked by the same rules when they name none. They do too when they arrive set to Opus, because most generic and workflow spawns reach the router already on Opus even though nobody asked for it. A spawn set to Opus is only ever moved down, never up to Fable, and one that stays on Opus keeps the exact model id it asked for. Turn the `rerouteOpusSubagents` option off, or pin the session with `/router pin`, to leave such spawns on Opus. A spawn set to Sonnet or Haiku is left as asked. Every other agent type keeps its own model. A Fable request that the gate refuses is moved to Opus.

## Effort and cache

**Effort.** Alongside the model, the router moves how hard a turn thinks (`routeEffort`, on by default). Quick turns are capped at low and standard turns at medium, so a session set to high or max doesn't spend that on a one-line answer. Critical turns are raised to at least high, even from a lower level you set. Code turns keep your session's level. The caps never raise a level, a prompt that says "ultrathink" or "think harder" skips the caps (a critical turn still gets at least high), and a model with no effort setting is left alone. Subagents are not touched, only the main session.

**Cache.** A prompt cache belongs to one model, so moving a long conversation to a cheaper model makes the next request write the whole conversation again at the cache-write price, which can cost more than the cheaper model saves. Before it moves a turn down, the router prices that rewrite against the saving over the next three turns, counting every request of a recent turn (each reads the whole conversation) and the model the move would really land on after `maxTier`, `minTier` and the Haiku guard. If the rewrite costs more it stays on the current model, notes why in the decision reason, and moves once the cache has gone cold, when the rewrite would happen anyway. Moves up, conversations under 20,000 tokens and a pinned session are never held back.

Effort changes do not break the cache. Measured on 2026-12-15 with a 138K-token conversation, a turn that changed only the effort read 137,950 tokens from cache and wrote 16, on Opus and on Sonnet. A model switch read nothing and wrote all 138,056. Claude Code writes one-hour cache entries, priced at twice the input rate, so the guard uses that rate. A model the session used earlier keeps its own cache for that hour: moving back to it read 137,982 tokens and wrote 159. The guard counts that, and prices a move back at the new part only. `/router report` still compares cache written on effort-only turns with steady turns, so this can be rechecked.

**Cache misses.** A cache miss heals on the next request, so a reading taken now never shows one. The router checks each main-session request instead: one that writes at least 20,000 tokens while reading under a tenth of that wrote the conversation again. A session's first request writes the prompt with nothing to read, so it isn't counted. It records the request with the causes Claude Code names (`model_changed`, `ttl_expired_1h`, `messages_rewritten`, `effort_changed` and others). `/router report` totals them by cause (a request with several causes is shared between them) and splits the router's own model moves from everything else. A switch is the router's only when it moved the turn off the session's model, or moved the turn before and this one returns; a `/model` switch of your own is not.

## Model limits

`maxTier` sets the strongest model a turn or new subagent may use, and `minTier` the weakest. Each is `none` by default. A model outside them is moved to the limit and the decision says so. That holds for turns the router didn't decide too. A `maxTier` below `fable` keeps Fable off altogether. `maxTier` set to `haiku` gives way, like the Haiku guard, when the conversation is too large for Haiku (over 150,000 tokens, or of unknown size): that turn runs on Sonnet, since a request too large for Haiku fails outright. `minTier` stops at `opus`. If `maxTier` is below `minTier`, `maxTier` wins. Forks and resumed subagents keep their model, because Claude Code ignores a change to it. A subagent is held by the model it would run on: its own definition's for the router's agents (the scout stays on Haiku under `minTier` too, unless the floor is above Haiku), its parent's for `general-purpose`, `claude` and `workflow-subagent`. Other agent types that name no model are left as defined, because a spawn can't see the model their definition sets; the decision file says so. With routing off (`/router off`) the limits are off too.

**Subagent model variables.** `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` do not override the router. In a test on Claude Code 2.1.345 a model set by the router at spawn time won over both, so they only set subagents the router leaves alone. `/router doctor` and `/router status` show any that are set.

## Commands

`/router` shows the plan, mode, Fable status, usage, the decision file's path and recent decisions. If the file couldn't be opened it says why. If writes have failed, it shows how many this session, the last error and any lines still waiting. A failed write's line is kept and written with the next one, including after a plugin reload. It also takes these arguments:
- `/router auto`: turns routing on.
- `/router off`: turns routing off.
- `/router pin <quick|standard|code|critical>`: holds every turn on one tier, and leaves subagents set to Opus on Opus. Subagents that name no model are still routed by their task.
- `/router plan`: detects the plan again.
- `/router doctor`: checks the router's own setup and says how to fix each problem: the plan reading, mode, usage and cache readings, the decision file, agent registration, whether the hooks are being reached and whether requests carry an effort level. Run it first when something seems off.
- `/router report [all]`: estimated cost of this session's turns (or the last 60 sessions with `all`) against the same tokens on the model each turn started on. `all` takes the 60 most recently changed files. It counts the cache rewrites that model switches caused (what the missed request wrote, not the turn's new tool output), shows the effort sent, and lists the subagents that were moved, generic ones that named no model counted against their parent's. Prices are list-price estimates in `hooks/prices.ts`, main-session tokens only.

Choosing a model yourself turns the router off until `/router auto`. That covers `/model <name>`, the model picker, the `/config` Model row and the SDK. A pin applies from the next turn. The mode, the pin and the session's Fable count survive a plugin reload. With the router off, a subagent asking for Fable still goes through the Fable gate.

## Data

Each session's decisions are logged in that session's own state, held by Claude Code. Turns and subagents are both logged: model, tier and reason only, never prompt text. Separate sessions never write to one shared log. The plan file and settings are read locally, and no network calls are made.

Every decision is also written to a file that outlives the session: `~/.claude/model-router/decisions/<date>-<id>.jsonl`, one file per session, one JSON line per decision. That includes the spawns the router leaves alone (tier `kept`), forks and resumed agents (`kind: "fork"` or `"resume"`). A fork of a Fable turn uses one of the session's Fable turns, so it is also recorded in the session log. For a subagent, the line also records its agent type, the model it asked for (`asked`), the parent's model and the workflow run id. Every finished main-session turn also adds one usage line (`kind: "usage"`) with its tokens, tier `unrouted` when the router didn't decide it, even with the router off. Use this file to check where a model choice came from. It never holds prompt text, and each file keeps its newest 5,000 lines.

## Limits

- **The saving figure is an estimate.** It prices the same tokens on another model. It doesn't credit effort cuts, which show up as fewer output tokens, and it leaves out subagent tokens.

- **Undocumented plan fields:** plan detection relies on fields in `~/.claude.json` that may change. If detection breaks, set the `plan` option by hand.
- **Fable ceiling uses all-model usage:** the weekly reading covers every model, not just Fable.
- **Inherited Fable not counted:** an agent type other than `general-purpose`, `claude` or `workflow-subagent` that inherits its parent's model isn't routed or counted. A spawn can't see the model an agent's definition sets.
- **Forks can pass the Fable limit:** a fork of a Fable turn runs on Fable whatever the limit says, and still counts as a use. `/router status` can then read, for example, `7/6 uses`. Once the limit is reached no further turn or subagent is routed to Fable.
- **Not tried in a live session yet:** fallback handling relies on Claude Code reporting the switch as automatic. That and the rest of the routing are tested against the test kit's engine, not yet against a live fallback.
- **Approximate classifier:** it matches keywords, so expect the occasional misroute. `/router pin` holds the turns' tier and keeps Opus subagents on Opus when that happens.
