#!/bin/bash
# Dream Cycle — nightly brain enrichment
#
# Runs every night at 3am via launchd.
# Uses `claude -p` on subscription (no API cost, no balance-left errors).
#
# What it does:
#   1. Scan Claude Code sessions from the last 24 hours
#   2. Extract people, companies, concepts, ideas, goals mentioned
#   3. Update brain pages via gbrain MCP (compiled truth + timeline)
#   4. pg_dump Postgres backup to ~/.gbrain/backups/ (7-day retention)
#   5. Export brain markdown to git repo for disaster recovery
#   6. Report summary to Daniel's Slack DM
#
# Usage: ~/bin/dream-cycle.sh
# Manual run: DREAM_CYCLE_MANUAL=1 ~/bin/dream-cycle.sh

set -u  # unset vars are errors, but don't exit on command failure
set -o pipefail

# Unset vars that might route claude -p to API and hit "no balance" errors
unset ANTHROPIC_API_KEY
unset ANTHROPIC_AUTH_TOKEN
unset ANTHROPIC_BASE_URL

# Paths
BRAIN_EXPORT_REPO="$HOME/code/gbrain-export"
LOG_DIR="$HOME/.gbrain/logs"
TODAY=$(date +%Y-%m-%d)
RUN_TIMESTAMP=$(date +%Y-%m-%d_%H-%M-%S)
LOG_FILE="$LOG_DIR/dream-cycle-$RUN_TIMESTAMP.log"

mkdir -p "$LOG_DIR"

{
  echo "=== Dream Cycle started: $(date) ==="

  # 1. Scan recent sessions via qmd (still authoritative for sessions)
  # Last 24 hours = all sessions modified today
  # -mtime -2 (not -1): GDrive CloudStorage syncs the day's session exports with
  # a lag, so at 3am the last 24h often shows 0. A 2-day window catches late
  # syncs; the prompt dedups (search-before-write) so re-seen sessions are no-ops.
  RECENT_SESSIONS=$(find ~/Library/CloudStorage/GoogleDrive-ds@agentee.io/My\ Drive/obsidian-vault/Claude-Code-Sessions -name "*.md" -mtime -2 2>/dev/null | wc -l | tr -d ' ')
  echo "Recent sessions (last 24h): $RECENT_SESSIONS"

  # Entities whose timeline got NEW entries since the last run (e.g. via /jf-post
  # or direct MCP writes). Refresh their compiled-truth summary even if they did
  # NOT come up in a session. timeline_entries.created_at = when the entry was added.
  DREAM_DB_URL=$(python3 -c "import json,os; print(json.load(open(os.path.expanduser('~/.gbrain/config.json')))['database_url'])" 2>/dev/null)
  TIMELINE_SLUGS=$(psql "$DREAM_DB_URL" -tAc "select distinct p.slug from timeline_entries t join pages p on p.id=t.page_id where t.created_at >= now() - interval '2 days' order by 1 limit 60" 2>/dev/null | grep . | paste -sd, - || true)
  TIMELINE_COUNT=$(echo "$TIMELINE_SLUGS" | awk -F, '{print ($0==""?0:NF)}')
  echo "Pages with new timeline entries (last 2 days): $TIMELINE_COUNT"

  # Optional prompt section: refresh stale summaries for those entities
  TIMELINE_SECTION=""
  if [ "$TIMELINE_COUNT" -gt 0 ]; then
    TIMELINE_SECTION="

## ALSO: refresh stale summaries (entities with new timeline entries since last run)

The pages below received NEW timeline entries (e.g. from /jf-post or direct writes) and may NOT appear in today's sessions, so their compiled-truth summary (the synthesis above the line) is stale relative to their timeline. For EACH slug: read it with mcp__gbrain__get_page, then rewrite ONLY its compiled-truth summary to reflect the latest timeline (mcp__gbrain__put_page). Do NOT add new timeline entries for these — only refresh the synthesis.
$(echo "$TIMELINE_SLUGS" | tr ',' '\n' | sed 's/^/- /')
"
  fi

  if [ "$RECENT_SESSIONS" -eq 0 ] && [ "$TIMELINE_COUNT" -eq 0 ]; then
    echo "No new sessions and no new timeline entries. Exiting."
    SUMMARY="Dream cycle ran: nothing new to process."
  else
    # 2. Run claude -p with extraction prompt
    # The prompt tells claude to query gbrain, extract entities, and write back
    PROMPT="You are running the nightly dream cycle for Daniel's personal + company knowledge brain.

## Entity Types

Each page has a \`type\` in its YAML frontmatter. Use exactly these types:

### person
A human being. Contacts, colleagues, prospects, investors, anyone mentioned by name.
- Slug: \`people/<email-slug>\` (preferred) or \`people/<name-slug>\`
- Key fields: primary_email, title_role, works_at
- Example: a developer on the team, a prospect from a sales call, a conference speaker

### company
An organization. Clients, prospects, vendors, partners, competitors.
- Slug: \`companies/<name-slug>\`
- Key fields: status (prospect/client/partner/vendor), industry, website
- Example: a customer using Alea, a DATEV integration partner, a competitor

### product
An Agentee product or service offering. These are the named agentees/products that Agentee.io builds and sells.
- Slug: \`products/<name-slug>\`
- Key fields: status (active/pilot/planned), target_market
- Current products: Alea (AI accounting clerk), Claire (insurance claims agentee)
- A product is a top-level offering; features belong to products

### feature
A specific capability or function within a product. Features evolve over time — they get planned, built, tested, shipped, and adopted by clients.
- Slug: \`features/<product-slug>-<feature-slug>\` (e.g. features/alea-inbox-sorting)
- Key fields: product (which product this belongs to), status (planned/in-progress/shipped)
- Example: inbox sorting, formality check, pre-accounting, vendor communication, DLQ monitoring
- Track implementation progress and which clients use each feature in the timeline

### deal
A sales opportunity. Already imported from Close CRM — update existing pages, don't duplicate.
- Slug: \`deals/<name-slug>\`
- Key fields: company, status, value, confidence, owner

### meeting
A calendar event with attendees. Already imported from Google Calendar — update existing pages.
- Slug: \`meetings/<date>-<title-slug>\`

### concept
A technical concept, architecture pattern, or domain knowledge worth tracking.
- Slug: \`concepts/<name-slug>\`
- Example: compiled truth pattern, confidence scoring, HITL escalation, dream cycle

### idea
A potential initiative, business idea, or creative direction not yet committed to.
- Slug: \`ideas/<name-slug>\`

### goal
A stated objective with a timeframe or success criteria.
- Slug: \`goals/<name-slug>\`

### project
A bounded initiative with a start/end — a ticket epic, a sprint goal, a research project.
- Slug: \`projects/<name-slug>\`

## Typed Links

When creating links between entities, use these relationship types:

| Link type | From -> To | Meaning |
|-----------|-----------|---------|
| works_at | person -> company | Person is employed at or affiliated with company |
| deal_for | deal -> company | Deal is with this company |
| attended | person <-> meeting | Person attended this meeting |
| has_feature | product -> feature | Product contains this feature |
| uses_product | company -> product | Client company uses this product |
| uses_feature | company -> feature | Client company uses this specific feature |
| owns | person -> deal/project | Person is responsible for this |
| related_to | any -> any | General relationship when no specific type fits |
| builds | person -> feature/product | Person is building or built this |
| mentioned_in | any -> claude-session | Entity was discussed in this session |

## Your Job

1. Read Claude Code sessions from the last 24 hours in the Obsidian vault at:
   ~/Library/CloudStorage/GoogleDrive-ds@agentee.io/My\ Drive/obsidian-vault/Claude-Code-Sessions/
2. For each session, extract entities matching the types above
3. For each entity:
   a. Search GBrain first: mcp__gbrain__search or mcp__gbrain__get_page — strict dedup
   b. If exists: use mcp__gbrain__add_timeline_entry with today's date, source session path, and what was discussed
   c. If new: use mcp__gbrain__put_page with the correct type, slug convention, and compiled truth
4. Create typed links between co-mentioned entities (see link table above)
5. Pay special attention to:
   - Features being discussed, planned, or shipped — update their status in compiled truth
   - Client-feature relationships — which companies are using which features
   - Product evolution — new capabilities or changes to existing products

## Rules

- Always search before creating — never duplicate
- Never fabricate information not in the source session
- Every timeline entry and new page must cite the source session file path
- Skip internal/system entities (Claude, GBrain, git, docker, etc.)
- Skip generic concepts (email, meeting, code, bug, etc.) — only track domain-specific ones

Available MCP tools: mcp__gbrain__query, mcp__gbrain__search, mcp__gbrain__get_page, mcp__gbrain__put_page, mcp__gbrain__add_timeline_entry, mcp__gbrain__add_link, mcp__gbrain__list_pages

Report the summary at the end as a JSON block:
\\\`\\\`\\\`json
{\"new_entities\": N, \"updated_entities\": M, \"links_created\": K, \"top_updates\": [\"...\", \"...\", \"...\"]}
\\\`\\\`\\\`"

    # Append the summary-refresh task for entities whose timeline changed since
    # the last run (built above) — runs even if they weren't in a session.
    PROMPT="$PROMPT$TIMELINE_SECTION"

    echo "Running claude -p..."
    CLAUDE_OUTPUT=$(claude -p "$PROMPT" 2>&1 || echo "CLAUDE_FAILED")

    if echo "$CLAUDE_OUTPUT" | grep -q "CLAUDE_FAILED"; then
      echo "ERROR: claude -p failed"
      SUMMARY="Dream cycle FAILED: claude -p invocation error. Check $LOG_FILE"
    else
      echo "$CLAUDE_OUTPUT"
      # Extract the JSON summary block
      SUMMARY_JSON=$(echo "$CLAUDE_OUTPUT" | grep -A 20 '```json' | grep -B 20 '```' | sed '1d;$d' || echo "{}")
      SUMMARY="Dream cycle complete. $(echo "$SUMMARY_JSON" | tr -d '\n' | head -c 500)"
    fi
  fi

  # 3. Postgres backup (before git export so backup exists even if export fails)
  echo ""
  echo "=== Postgres backup ==="
  BACKUP_DIR="$HOME/.gbrain/backups"
  mkdir -p "$BACKUP_DIR"
  BACKUP_FILE="$BACKUP_DIR/gbrain-$TODAY.sql.gz"

  if command -v pg_dump &>/dev/null; then
    # Use the real connection string from config (DB is on :5432, not the
    # hardcoded :5433 which is a different container — dms-postgres)
    DB_URL=$(python3 -c "import json,os; print(json.load(open(os.path.expanduser('~/.gbrain/config.json')))['database_url'])" 2>/dev/null)
    pg_dump "$DB_URL" 2>&1 | gzip > "$BACKUP_FILE"
    PG_EXIT=${PIPESTATUS[0]}
  else
    # Fall back to docker exec if pg_dump not on host
    CONTAINER=$(docker ps --filter "publish=5433" --format '{{.Names}}' 2>/dev/null | head -1)
    if [ -n "$CONTAINER" ]; then
      docker exec -e PGPASSWORD=gbrain-local "$CONTAINER" pg_dump -U gbrain -d gbrain 2>&1 | gzip > "$BACKUP_FILE"
      PG_EXIT=${PIPESTATUS[0]}
    else
      echo "ERROR: pg_dump not found and no Docker container on port 5433"
      PG_EXIT=1
    fi
  fi

  if [ "$PG_EXIT" -eq 0 ] && [ -s "$BACKUP_FILE" ]; then
    BACKUP_SIZE=$(du -h "$BACKUP_FILE" | cut -f1)
    echo "Backup OK: $BACKUP_FILE ($BACKUP_SIZE)"
  else
    echo "ERROR: pg_dump failed (exit=$PG_EXIT)"
    rm -f "$BACKUP_FILE"
  fi

  # Prune backups older than 7 days
  find "$BACKUP_DIR" -name "gbrain-*.sql.gz" -mtime +7 -delete 2>/dev/null
  REMAINING=$(ls "$BACKUP_DIR"/gbrain-*.sql.gz 2>/dev/null | wc -l | tr -d ' ')
  echo "Backups retained: $REMAINING"

  # 4. Export brain to git repo
  echo ""
  echo "=== Git export ==="
  if [ ! -d "$BRAIN_EXPORT_REPO/.git" ]; then
    mkdir -p "$BRAIN_EXPORT_REPO"
    cd "$BRAIN_EXPORT_REPO"
    git init -q
    git config user.email "brain@agentee.io"
    git config user.name "GBrain Dream Cycle"
  fi

  cd "$BRAIN_EXPORT_REPO"
  bun /Users/danielstojanovic/code/gbrain/src/cli.ts export --dir "$BRAIN_EXPORT_REPO/brain" 2>&1 | tail -3
  git add -A 2>/dev/null
  if ! git diff --staged --quiet 2>/dev/null; then
    git commit -q -m "dream cycle: $TODAY" 2>/dev/null && echo "Committed changes to brain export repo"
  else
    echo "No changes to export"
  fi

  # 5. Post summary to Slack DM
  echo ""
  echo "=== Slack DM ==="
  SLACK_TOKEN="${SLACK_MOLTY_BOT_TOKEN:-${SLACK_BOT_TOKEN:-}}"
  SLACK_DM_CHANNEL="${SLACK_DANIEL_DM_CHANNEL:-D0A9SR5UEP2}"
  if [ -n "$SLACK_TOKEN" ]; then
    # Pass values via env so $SUMMARY (which may contain quotes/newlines) can't
    # break the Python source. Previously: SyntaxError + ${LOG_FILE_} unbound.
    SLACK_PAYLOAD=$(SLACK_DM_CHANNEL="$SLACK_DM_CHANNEL" DC_TODAY="$TODAY" DC_SUMMARY="$SUMMARY" DC_LOG="$LOG_FILE" python3 -c "
import json, os
print(json.dumps({
    'channel': os.environ['SLACK_DM_CHANNEL'],
    'text': f\"🧠 *Dream Cycle Report — {os.environ['DC_TODAY']}*\n\n{os.environ['DC_SUMMARY']}\n\n_Full log: {os.environ['DC_LOG']}_\"
}))
")
    curl -s -X POST https://slack.com/api/chat.postMessage \
      -H "Authorization: Bearer $SLACK_TOKEN" \
      -H "Content-Type: application/json" \
      -d "$SLACK_PAYLOAD" 2>&1 | head -3
  else
    echo "SLACK_BOT_TOKEN not set, skipping Slack DM"
    echo "Summary would have been: $SUMMARY"
  fi

  echo ""
  echo "=== Dream Cycle finished: $(date) ==="
} 2>&1 | tee "$LOG_FILE"
