#!/usr/bin/env bash
# Step 17, build prompt 6: enforces the five rules in ARCHITECTURE.md by
# grepping and awking the source tree — it does not parse TypeScript. Run
# from this step's folder: `bash scripts/check-architecture.sh`. CI runs
# this on every push (.github/workflows/step-17-ci.yml).
#
# WHAT THIS SCRIPT CANNOT CATCH (read before trusting a clean run):
#   - A rule broken through indirection these patterns don't match: a
#     re-exported alias, a dynamic import, a helper two calls deep that
#     itself breaks a rule.
#   - A match inside a comment or a string, rather than real code — this
#     is text matching, not a TypeScript parser.
#   - Rule 2's and 3's and 4's "is this call near enough its guard" checks
#     are line-proximity heuristics (see each check below for its exact
#     window). A violation written far enough from its own forTenant/
#     tenantKey/tenantObjectName call, or split across an unusual line
#     layout, can slip through.
#   - A new rule nobody added a check for yet.
# A clean run means "no violation this script knows how to look for", not
# a proof the architecture is sound. Review new code yourself too.
set -uo pipefail

SRC="src"
violations=0

fail() {
  echo "ARCHITECTURE VIOLATION: $1"
  violations=$((violations + 1))
}

# A missing source directory is a setup bug, not "zero violations" — fail
# loudly rather than let every grep below silently find nothing to check.
if [ ! -d "$SRC" ]; then
  echo "ERROR: '$SRC' directory not found. Run this from the step's own folder." >&2
  exit 1
fi

# --- Rule 1: only src/db.ts opens a Postgres connection or sets the ------
# --- tenant for row-level security (app.tenant_id). ----------------------
offenders=$(grep -rlE 'new Client\(|new Pool\(|set_config\(.?.?app\.tenant_id' "$SRC" --include='*.ts' 2>/tmp/arch-check-err)
grep_status=$?
if [ "$grep_status" -ge 2 ]; then
  echo "ERROR: the search for rule 1 itself failed:" >&2
  cat /tmp/arch-check-err >&2
  exit 1
fi
if [ -n "$offenders" ]; then
  real_offenders=""
  while IFS= read -r f; do
    [ "$f" = "$SRC/db.ts" ] && continue
    case "$f" in *.test.ts) continue ;; esac
    real_offenders="$real_offenders$f\n"
  done <<< "$offenders"
  if [ -n "$real_offenders" ]; then
    fail "rule 1 — only $SRC/db.ts may open a Postgres connection or set app.tenant_id. Found elsewhere in:
$(printf '%b' "$real_offenders")"
  fi
fi

# --- Rule 2: src/index.ts's tool/resource handlers never run a Postgres --
# --- query except inside a forTenant(...) call. --------------------------
# Heuristic: every line with `.query(` in src/index.ts must have
# `forTenant(` somewhere in that same line or the 10 lines before it.
if [ -f "$SRC/index.ts" ]; then
  rule2_bad=$(awk '
    /forTenant\(/ { for (i = 0; i < 10; i++) sawForTenant[NR + i] = 1 }
    /\.query\(/ {
      if (!(NR in sawForTenant) && $0 !~ /forTenant\(/) {
        print NR ": " $0
      }
    }
  ' "$SRC/index.ts")
  if [ -n "$rule2_bad" ]; then
    fail "rule 2 — a Postgres query in $SRC/index.ts with no forTenant( call in the 10 lines before it:
$rule2_bad"
  fi
fi

# --- Rule 3: KV keys are only built with tenant.ts's tenantKey() helper. -
# Heuristic, same sliding-window shape as rule 2: a key built with
# tenantKey() a few lines above a .get(/.put(/.delete( call (the usual
# "const cacheKey = tenantKey(...); ... .get(cacheKey...)" shape) counts;
# one with no tenantKey( nearby doesn't.
for f in $(grep -rlE '\b(SETTINGS_KV|KV)\.(get|put|delete)\(' "$SRC" --include='*.ts' 2>/tmp/arch-check-err); do
  case "$f" in *.test.ts) continue ;; esac
  kv_bad=$(awk '
    /tenantKey\(/ { for (i = 0; i < 5; i++) sawTenantKey[NR + i] = 1 }
    /\b(SETTINGS_KV|KV)\.(get|put|delete)\(/ {
      if (!(NR in sawTenantKey) && $0 !~ /tenantKey\(/) print NR ": " $0
    }
  ' "$f")
  if [ -n "$kv_bad" ]; then
    fail "rule 3 — $f has a KV call with no tenantKey( nearby (build the key with tenant.ts's tenantKey() instead):
$kv_bad"
  fi
done

# --- Rule 4: Durable Object names are only built with tenantObjectName() -
# --- or tenantCompanyObjectName(), never from tool input. ----------------
for f in $(grep -rlE '\.getByName\(' "$SRC" --include='*.ts' 2>/tmp/arch-check-err); do
  case "$f" in *.test.ts) continue ;; esac
  do_bad=$(awk '
    /tenantObjectName\(|tenantCompanyObjectName\(/ { for (i = 0; i < 5; i++) sawHelper[NR + i] = 1 }
    /\.getByName\(/ {
      if (!(NR in sawHelper) && $0 !~ /tenantObjectName\(|tenantCompanyObjectName\(/) print NR ": " $0
    }
  ' "$f")
  if [ -n "$do_bad" ]; then
    fail "rule 4 — $f has a Durable Object .getByName( with no tenantObjectName(/tenantCompanyObjectName( nearby:
$do_bad"
  fi
done

# --- Rule 5: no tool's inputSchema has an orgId or userId field; caller --
# --- identity always comes from getCaller(), never tool input. -----------
if [ -f "$SRC/index.ts" ]; then
  schema_bad=$(awk '
    /inputSchema:/ { inInput = 1 }
    inInput && /\b(orgId|userId)\s*:\s*z\./ { print NR ": " $0 }
    /outputSchema:/ { inInput = 0 }
  ' "$SRC/index.ts")
  if [ -n "$schema_bad" ]; then
    fail "rule 5 — an inputSchema with an orgId/userId field (caller identity must come from getCaller(), never tool input):
$schema_bad"
  fi
fi

if [ "$violations" -gt 0 ]; then
  echo ""
  echo "$violations architecture violation(s) found."
  exit 1
fi
echo "Architecture check passed (see this script's own top comment for what it can't catch)."
