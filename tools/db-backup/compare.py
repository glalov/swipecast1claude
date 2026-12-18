"""Compares row counts of the restored backup with the live database.

Usage: python3 -I compare.py before.txt after.txt restored.txt report.json
Each .txt has lines "schema.table|rows". before/after are the live counts just before and just
after pg_dump; the dump's own snapshot falls in between, so a restored count is right when it lies
between the two (with a little slack for rows added and removed in the same minute).

Prints ONE line with no table names or row counts (the repo is public), writes the details to
report.json (uploaded to the private bucket) and exits 1 on any mismatch.
"""
import json
import sys


def read(path):
    out = {}
    with open(path) as f:
        for line in f:
            line = line.strip()
            if "|" in line:
                t, n = line.rsplit("|", 1)
                if n.isdigit():
                    out[t] = int(n)
    return out


before, after, restored = (read(p) for p in sys.argv[1:4])
tables = sorted(set(before) | set(after))
mismatches = []
for t in tables:
    lo = min(before.get(t, 0), after.get(t, 0))
    hi = max(before.get(t, 0), after.get(t, 0))
    slack = max(20, hi // 100)
    r = restored.get(t)
    if r is None or r < lo - slack or r > hi + slack:
        mismatches.append({"table": t, "live_before": before.get(t), "live_after": after.get(t), "restored": r})

key = {"public.profiles", "public.castings", "public.applications", "auth.users"}
empty_key = sorted(t for t in key if not restored.get(t))
report = {
    "tables_checked": len(tables),
    "rows_live": sum(after.values()),
    "rows_restored": sum(restored.get(t, 0) for t in tables),
    "mismatches": mismatches,
    "empty_key_tables": empty_key,
    "restored_counts": restored,
}
with open(sys.argv[4], "w") as f:
    json.dump(report, f, indent=1, sort_keys=True)

ok = not mismatches and not empty_key and len(tables) > 10
print(f"Restore check ({len(tables)} tables): " + ("OK, every table's rows came back" if ok else
      f"FAILED ({len(mismatches)} table(s) differ, {len(empty_key)} key table(s) empty)"))
sys.exit(0 if ok else 1)
