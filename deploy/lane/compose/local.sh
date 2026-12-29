#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
if [[ ! -e stack.env ]]; then
  python3 - <<'PY'
import re, secrets
from pathlib import Path
keys = {}
with open("stack.env", "x") as out:
    out.write(re.sub(r"@(\w+)@", lambda m: keys.setdefault(m[1], secrets.token_hex(32)),
                     Path(".env.example").read_text()))
PY
fi
./render-env.sh
