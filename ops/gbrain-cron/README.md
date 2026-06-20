# GBrain cron scripts (Agentee)

Personal launchd-driven orchestration around the gbrain engine. The active copies run
from `~/bin/` via `~/Library/LaunchAgents/io.agentee.gbrain.*.plist`.

- `gbrain-sync.sh`         hourly — import changed Obsidian sessions + Notion mirror, embed stale.
- `gbrain-nightly-sync.sh` 02:00 — import Close/Linear/Gmail/Slack/LangSmith/Calendar/Codex, embed stale.
- `dream-cycle.sh`         03:00 — extract entities from recent sessions into the brain (compiled
                           truth + timeline), refresh summaries for entities with new timeline
                           entries, pg_dump backup, git export, Slack report.

Secrets are injected at runtime via the launchd env (being moved to 1Password) — never inline here.
