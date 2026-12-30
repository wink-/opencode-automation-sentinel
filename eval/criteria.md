# Evaluation Criteria — opencode-automation-sentinel

## Objective gate

Passing `eval/evaluate.sh` (exit 0) is required for promotion. Record the
result under `eval/results/` and in the registry via `lab eval`.

## Judgment rubric

Score each applicable criterion from 0 (poor) to 2 (strong). Record the verdict
and rationale on the promotion PR or in `docs/`.

| Criterion | Weight | Score (0-2) | Notes |
| --- | --- | --- | --- |
| Clarity of purpose and scope | 1 | 2 | Clear plugin boundary, documented non-goals and limits. |
| Correctness and reliability | 2 | 2 | Unit/wiring suites, independent review fixes and isolated 2.6.7 load pass; follow-up deletion limited to tracked, still-matching records. |
| Usability / design quality | 1 | 2 | Validated options, tools and concise status/error messages; status shows sweep freshness, timer and delivery backoff. |
| Maintainability and docs | 1 | 2 | OKF docs, decision records and change log kept current. |
| Deployment and rollback readiness | 2 | 2 | Config-only manual install; remove entry/restore config rolls back; manifest documents state and follow-up cleanup. |

## Verdict

- [x] Pass — ready to promote
- [ ] Needs work — return to `lab`

Reviewer: Oracle (independent code review + release audit)
Date: 2026-12-30
Evidence links: `eval/results/`, `docs/log.md`
