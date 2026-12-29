"""Pipe stdout to psql -XqAt on a migrated disposable database (PG18)."""
from pathlib import Path
import re
print("BEGIN;")
for path in sorted(Path("src").rglob("*.ts")):
    for match in re.finditer(r'\.query(?:<[^>]+>)?\(\s*(["`])(.*?)\1',path.read_text(),re.S):
        sql=' '.join(match[2].split())
        if not sql.startswith(('SELECT','WITH','INSERT','UPDATE','DELETE')): continue
        print(f"\\echo {path} line {path.read_text()[:match.start()].count(chr(10))+1}")
        print(f"EXPLAIN (GENERIC_PLAN, COSTS OFF) {sql};")
print("ROLLBACK;")
