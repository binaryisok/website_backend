<!-- Operations note for the platform rebuild. Written 30 December 2026 by the build agent; it records the boxes, credentials locations, traps and the improvement-loop mechanics. -->
# Platform rebuild — operations note (30 Dec 2026)

## Repos and state
All under github.com/binaryisok, public. CI green on main at these heads:
- llm_orchestration `34e135b` (36 commits)
- website_backend `01fbaa8` (98) — holds docs/IMPROVEMENTS.md (ranked backlog), docs/RELEASE.md, docs/design/, deploy/platform/run.sh (one-command stack + e2e)
- website_frontend `e5787af` (148) — docs/screenshots/web/{desktop,mobile}/ + README, docs/ui-audit/FINDINGS.md, design-system/ (tokens, Stitch generator under design-system/tools)
- pdf_katex `705fa01` (39)
- 5thbrain-android `c950fce` (70) — docs/screenshots/ + README (both themes), docs/ui-audit/android.md, release v1.0.0 APK

## Boxes (Instabox machine IDs) and what each holds
| Box | Machine ID | Holds |
|---|---|---|
| codex-binary | m_agrgwhpy4buo4p5jqutrhsdaum | website_frontend clone, kiro-cli, loop |
| codex-rahul | m_agrgwkvo5pld4xgoiq5obaz4je | website_backend clone, kiro-cli, loop; /data/home/kiro/ has 5thbrain-android, pdf_katex, llm_orchestration clones |
| codex-wegonna | m_agrgwl5k5zna3wpmzeszv5crgu | website_frontend clone, kiro-cli, loop; Stitch key + generator deps |
| codex-main | m_agrgwnusyjunlopkwvvr3tauvu | website_backend + website_frontend clones, kiro-cli, loop |
| codex-rahulraja | m_agrgwn57ipdzkz6uzhg5fj65cq | 5thbrain-android + website_frontend clones, kiro-cli, loop, Android SDK |

Access: Instabox REST, X-API-Key per box. `exec`: POST /v1/machines/<id>/exec {"cmd","timeoutSeconds"}.
Files: GET /v1/machines/<id>/files?path=... returns JSON with a `content` field; write with
PUT ?path=&mode= with the raw body. Never paste a secret into an exec command line.

## Vault items (read the password file, never echo it)
- Kiro API key: `kiro-api-key-kiro-api-key-38eb76` — written to /data/home/.kiro-key (0600) on every box
- Google Stitch key: `google-stitch-api-key-30682a` — on codex-wegonna at /data/home/.stitch-key
- GitHub PAT: `github-pat-repo-workflow-scope-1f157a` — already in ~/.git-credentials on every box
- Instabox keys: `instabox-api-key-codex-{binary-416325,rahultech-5854e3,wegoona-6c60e8,main-03e169,rahulraja-b130cd}`

## Traps that cost time tonight
1. Kiro installer needs 2 GiB of scratch; /tmp is a 2 GiB tmpfs. Run with `export TMPDIR=/var/tmp/kiro-stage`.
2. Boxes cannot reach each other on arbitrary ports (curl 000), and a Cloudflare quick tunnel would not come
   up. Any test needing an emulator plus a stack runs on one box or in GitHub Actions.
3. Docker lives on the 16 GB system disk. Move `data-root` to /data and symlink /var/lib/containerd to
   /data/containerd before compose work.
4. A full /data silently hangs a Kiro session (the log line stops mid-write). loop.sh now prunes Docker and
   caches when /data has under 1.5 GB free.
5. Instabox boxes ship a stale global gitconfig pointing github.com at `gh auth git-credential` logged in as
   the owner's other account. Fix with `git config --global credential.https://github.com.helper store`.
6. Codex is gone (HTTP 402 deactivated_workspace). Kiro only: `KIRO_API_KEY=$(cat /data/home/.kiro-key)
   kiro-cli chat --no-interactive --model claude-opus-5.5 --effort medium --trust-all-tools "<prompt>"`.
7. Background processes die when an agent's own sandbox bash call returns; run long jobs on a box with
   `setsid nohup`.

## The loop
`/data/home/loop.sh` on each box: read one `repo|task` line from `/data/home/loop/queue.txt`, run one Kiro
session in `/data/home/<repo>`, append `date|repo|task|credits|head` to `done.log` and the credits to
`credits.log`, repeat. Per-session logs: `session-*.log`. `touch /data/home/loop/STOP` ends it.
Restart: `cd /data/home && setsid nohup /data/home/loop.sh > /data/home/loop/runner.log 2>&1 &`
Session prompt carries the non-negotiables: one focused item, tests, commit and push, never touch another
repo, and revert plus mark blocked rather than leave main red.

## What is still open
Mobile web landing state (desktop has the shell, mobile does not); physical Android device pass; live model
and speech providers (blocks web finding F2 and five others); payments (blocked on the owner's gateway choice);
email channel; question bank import. Load and nightly evidence not run.
