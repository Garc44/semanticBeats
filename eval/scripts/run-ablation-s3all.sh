#!/usr/bin/env bash
# Ablation S3all (whole pillar as catalog), 40 prompts × 10 reps ≈ 7 h.
# Resumable: finished runs in the output file are skipped, so stop (Ctrl+C) and restart any time.
# Keep the lid open and the charger connected; caffeinate only blocks idle sleep.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=eval/results/ablation-s3all-2026-11-27.jsonl
LOG=eval/results/ablation-s3all-2026-11-27.log

if ! curl -sf http://localhost:11434/api/tags >/dev/null; then
  echo "Ollama not reachable. Start it first: OLLAMA_ORIGINS=\"*\" ollama serve" >&2
  exit 1
fi
if [ -n "$(git status --porcelain -- src eval/stages eval/runner eval/runner.mjs eval/config.js)" ]; then
  echo "Uncommitted changes in measured code (src/, eval/stages, eval/runner). Commit first." >&2
  exit 1
fi

echo "Start $(date '+%F %T'), already done: $( [ -f "$OUT" ] && wc -l < "$OUT" || echo 0 ) / 400. Log: $LOG"
caffeinate -i npm run -s eval -- --stages S3all --out "$OUT" 2>&1 | tee -a "$LOG"
echo "End $(date '+%F %T'), done: $(wc -l < "$OUT") / 400"
