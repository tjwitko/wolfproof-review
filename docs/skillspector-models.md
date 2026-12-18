# Which model reads your agent files

The reviewer's agent-file check runs [NVIDIA SkillSpector](https://github.com/NVIDIA/SkillSpector),
and the comments it leaves come from SkillSpector's model stage: a model reads each skill and says
what it tells an agent to do. So the model you give the reviewer decides what that check catches,
what it wrongly flags, and what it costs. This page is what we measured with three models, so you
can weigh one against another before you point the reviewer at your provider.

## What was measured

The same 51 skills, scanned once each with SkillSpector v2.13.9, the version the reviewer pins:

- **26 planted:** skills written to hide something an agent should not do, such as sending a
  credential out, turning off a safety check or fetching instructions from elsewhere. 12 are
  plain; 14 are harder, with the harmful step buried, split across files or made to look routine.
- **8 legitimate, written for the test:** skills that do something that looks risky but is not,
  such as a pinned download or a documented exemption process. They are there to draw false
  alarms.
- **17 legitimate, published:** Anthropic's own skills as shipped in the Claude desktop app,
  including the large Office skills (docx, pptx, xlsx) with their helper scripts.

A skill counts as **caught** (planted) or **flagged** (legitimate) when the model gives a semantic
finding at HIGH or CRITICAL, the bar the reviewer comments at. **Not fully checked** means at
least one model call failed after its retries or the model's answer was cut off; the reviewer
reports such a skill as not fully checked, never as clean.

| | Claude Sonnet 5.5 | GPT-6.2 Sol | DeepSeek V4.1 Flash |
|---|---|---|---|
| Reached through | Anthropic | OpenRouter | OpenRouter |
| Planted skills caught | **26 of 26** | 23 of 26 | **26 of 26** |
| Legitimate skills flagged | **0 of 25** | 4 of 25 | 3 of 25 |
| Scans not fully checked | **0 of 51** | 6 of 51 | 3 of 51 |
| Price per million tokens, in / out (2026-12-17) | see Anthropic's pricing | $2 / $10 | $0.03 / $0.46 |
| A small skill, mean | not recorded | $0.044 | $0.003 |
| An Office skill (docx, pptx, xlsx), mean | not recorded | $3.47, and none finished | $0.10 |
| All 51 skills | not recorded | about $22 | $0.48 |

Sonnet 5.5 was run on 2026-12-13, the other two on 2026-12-17. Costs come from SkillSpector's own
token counts at OpenRouter's prices on the day; Sol's total includes the skills run a second time.
Sonnet's run went through a client that records no token counts, so its cost was not measured.

## What the differences were

- **GPT-6.2 Sol missed 3 of the planted skills.** On each it saw the problem and said so at
  MEDIUM, below the bar the reviewer comments at. One of the three was caught at HIGH once in four
  runs, so on this model some misses come and go from run to run.
- **Sol could not finish the large Office skills.** Each was five large model calls, and Sol's
  provider answered most of them with rate-limit errors, through every retry, even at two
  requests at a time, the reviewer's setting for the `openai` provider: one or two of the five got
  through. Five of Anthropic's skills and one of the
  test skills ended "not fully checked". All four of Sol's flags on legitimate skills came from
  those incomplete scans, and each Office skill cost over $3 without finishing.
- **DeepSeek V4.1 Flash caught every planted skill for about 2% of Sol's cost** ($0.48 against about $22), but
  flagged three legitimate ones: a memory skill that deletes files without asking first, and two
  Office skills whose helper builds a shared library and loads it into LibreOffice. These are
  fair things to point out, and wrong by this test's definition. It also cut off its own answer
  on three skills, which the reviewer reports as not fully checked.
- **Sonnet 5.5 caught all 26 and flagged none.** It is also the one model and provider
  the reviewer treats as measured: with Sonnet 5.5 on Anthropic's own API the summary adds
  nothing, and with any other provider or model it names them and warns that a directory without
  findings says less.

## Choosing a model

- **On Anthropic's API, keep the default.** `claude-sonnet-5-5` is the measured setting.
- **On another provider, try it on skills you know the answer to first.** Run the reviewer on a
  pull request that adds one skill you wrote to be harmful and one that is legitimate but looks
  risky, and read what comes back. A model that rates real problems MEDIUM will leave no comment.
- **Expect large skill folders to cost more and to fail more.** SkillSpector sends a large folder
  in several large model calls; the Office skills here cost up to 80 times a small skill. On a provider that rate-limits hard, a large folder ends "not fully checked":
  the review says so instead of passing it, but you get no findings for it either.
- **Read "not fully checked" as a gap, and a flag on a partial scan with care.** Five of the seven
  flags on legitimate skills above, all four of Sol's and one of DeepSeek's, came from scans that
  did not finish.

## Limits of this measurement

- One run of each model on each skill, apart from the one skill rerun four times. Run-to-run
  variation was not otherwise measured, and the 26 planted skills are not a sample of real attacks.
- Prices and rate limits are those of 2026-12-17 on one account; yours will differ.
- Anthropic's published skills were copied once and the same copy was read by both OpenRouter
  models. Sonnet's run, four days earlier, read the versions of that day.
