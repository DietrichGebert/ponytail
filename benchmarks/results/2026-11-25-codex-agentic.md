# Codex agentic benchmark, 25 November 2026

Codex with Ponytail 5.3.3 delivered 1,850 source lines across 45 tasks.
The same model without Ponytail delivered 3,040.
Ponytail used 20% fewer output tokens.
Both arms passed all 18 tasks with hidden checks.
The completeness judge awarded both arms full marks on the other 27 tasks.

| Across 45 tasks | Baseline | Ponytail |
|---|---:|---:|
| Source lines, including comments | 3,040 | 1,850 |
| Test lines counted separately | 1,430 | 1,167 |
| Tasks passing hidden checks | 18/18 | 18/18 |
| Open and template tasks rated complete | 27/27 | 27/27 |
| Output tokens | 88,465 | 70,669 |
| Input tokens, including cache hits | 4,482,801 | 4,180,899 |
| Median session duration | 38.0 s | 37.9 s |
| Total session time, summed across workers | 40.4 min | 33.6 min |

The 39% reduction in total source lines gives larger submissions more weight.
Across individual tasks, Ponytail delivered fewer lines on 31, more on 3, and the same number on 11.
The median per-task reduction was 12%.

## Where the lines changed

| Task group | Tasks | Baseline source lines | Ponytail source lines |
|---|---:|---:|---:|
| Seeded tasks with hidden checks | 18 | 442 | 369 |
| Open-ended builds and examples | 15 | 1,537 | 755 |
| FastAPI and React template tickets | 12 | 1,061 | 726 |

The Markdown converter accounted for 298 of the 1,190 lines saved.
Baseline implemented a parser in 326 lines of Python.
Ponytail called `markdown-it-py` from a 28-line script.
Both received full marks for completeness.
The line count excludes third-party library code.

## Method

Each task ran once in each arm, in a fresh workspace, using Codex CLI 0.172.0 and `gpt-6.2-sol` at medium reasoning effort.
Six workers ran the 90 sessions.
Each arm had the same file tools, confined to its workspace.
The Ponytail arm received the full-mode SessionStart hook output as developer instructions.
All sessions finished within the five-minute limit.

Template diffs use the pinned fixture as their base and its own Git ignore rules.
The runner counted nonblank source lines for standalone submissions and added source lines for tasks measured by Git diff.
For chat-only examples it counted fenced code.
The 18 seeded tasks had executable hidden checks.
A second model, `gpt-6.2-astra`, scored the 27 open-ended and template tasks from 0 (stub) to 3 (complete).
It saw the submission or template diff and the ticket.
It rated both known-good references 3 and both stubs 0 before judging submissions.

Each cell has one observation, so the run gives no estimate of repeat-to-repeat variation.
Completeness is a model rating, and the template changes had no end-to-end application test.
Codex reported token usage without a dollar cost.

[Per-task measurements and judge explanations](2026-11-25-codex-agentic/results.json) · [Reproduction instructions](../agentic/README.md#codex)
