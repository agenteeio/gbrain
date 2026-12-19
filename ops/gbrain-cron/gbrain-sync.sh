#!/bin/bash
# GBrain Sync — hourly import of new/changed files
#
# Runs every hour via launchd. Imports changed files from:
#   1. Claude Code sessions (Obsidian vault)
#   2. Notion mirror
#
# Lightweight — only imports files modified in the last 2 hours,
# then embeds any stale chunks. No entity extraction (that's the dream cycle).
#
# Usage: ~/bin/gbrain-sync.sh

set -u
set -o pipefail

GBRAIN="bun /Users/danielstojanovic/code/gbrain/src/cli.ts"
LOG_DIR="$HOME/.gbrain/logs"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/gbrain-sync-$(date +%Y-%m-%d_%H-%M-%S).log"

SESSIONS_DIR="$HOME/Library/CloudStorage/GoogleDrive-ds@agentee.io/My Drive/obsidian-vault/Claude-Code-Sessions"
NOTION_DIR="$HOME/.qmd-mirror/Notion"

{
  echo "=== GBrain sync: $(date) ==="

  # 1. Find recently modified session files (last 2h, overlap to avoid gaps)
  SESSION_TMP=$(mktemp -d)
  CHANGED=0
  while IFS= read -r -d '' f; do
    # Copy to temp dir preserving relative path
    REL="${f#$SESSIONS_DIR/}"
    mkdir -p "$SESSION_TMP/claude-sessions/$(dirname "$REL")"
    cp "$f" "$SESSION_TMP/claude-sessions/$REL"
    CHANGED=$((CHANGED + 1))
  done < <(find "$SESSIONS_DIR" -name "*.md" -mmin -120 -print0 2>/dev/null)

  if [ "$CHANGED" -gt 0 ]; then
    echo "Sessions: $CHANGED changed files"
    $GBRAIN import "$SESSION_TMP" --no-embed --workers 4 2>&1 | tail -3
  else
    echo "Sessions: no changes"
  fi
  rm -rf "$SESSION_TMP"

  # 2. Find recently modified Notion files
  NOTION_TMP=$(mktemp -d)
  CHANGED=0
  if [ -d "$NOTION_DIR" ]; then
    while IFS= read -r -d '' f; do
      REL="${f#$NOTION_DIR/}"
      mkdir -p "$NOTION_TMP/notion/$(dirname "$REL")"
      cp "$f" "$NOTION_TMP/notion/$REL"
      CHANGED=$((CHANGED + 1))
    done < <(find "$NOTION_DIR" -name "*.md" -mmin -120 -print0 2>/dev/null)

    if [ "$CHANGED" -gt 0 ]; then
      echo "Notion: $CHANGED changed files"
      $GBRAIN import "$NOTION_TMP" --no-embed --workers 4 2>&1 | tail -3
    else
      echo "Notion: no changes"
    fi
  else
    echo "Notion: mirror dir not found, skipping"
  fi
  rm -rf "$NOTION_TMP"

  # 3. Embed any stale chunks from this run
  STALE=$($GBRAIN stats 2>/dev/null | awk '/Chunks/{chunks=$2} /Embedded/{emb=$2} END{print chunks-emb}')
  if [ "$STALE" -gt 0 ]; then
    echo "Embedding $STALE stale chunks..."
    $GBRAIN embed --stale 2>&1 | tail -3
  else
    echo "No stale chunks"
  fi

  echo "=== Sync done: $(date) ==="
} 2>&1 | tee "$LOG_FILE"

# Keep only last 48 sync logs to avoid bloat
find "$LOG_DIR" -name "gbrain-sync-*.log" -mtime +2 -delete 2>/dev/null
