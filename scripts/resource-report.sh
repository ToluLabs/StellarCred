#!/usr/bin/env bash
# Turn the worst-case resource rows into a markdown table (#995).
#
# Usage: scripts/resource-report.sh <resource-report.tsv>   (prints markdown)
#
# The TSV is written by `contracts/test_support/tests/worst_case_resources.rs`
# when RESOURCE_REPORT=<path> is set. Columns:
#   name  instructions  mem_bytes  read_entries  write_entries  write_bytes  events_bytes  arg_bytes
# Percentages are of the Stellar mainnet per-transaction limits.
set -euo pipefail

report="${1:?usage: resource-report.sh <resource-report.tsv>}"
[ -s "$report" ] || { echo "no resource rows in $report" >&2; exit 1; }

echo "### Worst-case Soroban resource usage"
echo
echo "Percent of the mainnet per-transaction limit (600M instructions, 40 MiB memory,"
echo "100 reads, 50 writes, 132096 B written, 16384 B events). Sorted by instructions."
echo
echo "| Entry point | Instructions | Memory | Reads | Writes | Write bytes | Events | Args |"
echo "| --- | --- | --- | --- | --- | --- | --- | --- |"
sort -t$'\t' -k2,2nr "$report" | awk -F'\t' '{
  printf "| `%s` | %.1fM (%d%%) | %.1f MB (%d%%) | %d (%d%%) | %d (%d%%) | %d B | %d B | %d B |\n",
    $1, $2/1e6, $2*100/600000000, $3/1e6, $3*100/41943040, $4, $4, $5, $5*2, $6, $7, $8 }'
