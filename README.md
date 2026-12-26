# opencode-automation-sentinel

OpenCode V2 automation health, heartbeat and expected-artifact sentinel plugin

## Layout

- `src/` — implementation
- `scripts/lab.sh` — bring up a disposable local environment
- `scripts/test.sh` — automated tests
- `eval/evaluate.sh` — evaluation entry point; logs go in `eval/results/`
- `deploy/manifest.yaml` — target definitions and health checks (no secrets)
- `docs/` — OKF v0.3 documentation bundle
- `PROJECT.md` — charter, victory criteria, stage, and evaluation plan

## Quick start

```bash
./scripts/lab.sh
~/lab/bin/lab eval opencode-automation-sentinel
```

Lab rules live in [`~/AGENTS.md`](../../AGENTS.md). This project is built and
evaluated on Oracle; it is deployed on `opencode-plugin` by its target owner, not
from the lab.
