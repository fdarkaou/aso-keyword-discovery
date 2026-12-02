# aso-keyword-discovery

Your app already shows up in App Store searches you never saved, and some of them are worth tracking. [PeekPanda](https://peekpanda.com) is an iOS competitor catalogue where every app has a case file of dated, stored evidence; for each app in its ASO workstation, [keyword discovery](https://peekpanda.com/docs/get-aso-keyword-discovery) lists two things: **observed** rankings (searches the app was seen in that you have not saved) and **derived** keyword ideas. This small Node CLI (no dependencies, Node 18+) reads both and turns them into a triage you can act on:

- observed searches split into **already on page one** (1–10: save them so you notice when you slip), **within reach** (11–30) and **further down** (31+), each with apps ahead, result count, popularity, difficulty, opportunity and the #1 other app
- derived ideas in the same columns
- a **shortlist** of the best phrases from both groups by opportunity (popularity × (100 − difficulty) ÷ 100, as in [keyword metrics explained](https://peekpanda.com/docs/keyword-metrics-explained)), with `--min-popularity` / `--max-difficulty` filters, plus estimate-only phrases listed apart
- `--add-file add.json` writes the shortlist as the body for [add ASO keywords](https://peekpanda.com/docs/add-aso-keywords); the tool itself never writes to PeekPanda
- `--state` for a weekly diff: new unsaved rankings, new ideas, position moves, and what dropped off (with the reason it can and cannot know)
- Markdown, CSV (one row per phrase) or JSON; an optional Slack or Discord post

A [browser page](https://fdarkaou.github.io/aso-keyword-discovery/) renders the same triage from a saved run, with a popularity-vs-difficulty map ([example](https://fdarkaou.github.io/aso-keyword-discovery/#example), made-up data).

```sh
export PEEKPANDA_TOKEN=...   # a PeekPanda API key (Account → API keys); never commit it
node cli.js                                          # your only tracked ASO app (lists them if there are several)
node cli.js --list                                   # tracked ASO apps with their ids (1 call)
node cli.js --app "Example Dream Diary" --max-difficulty 50 --add-file add.json
node cli.js --app 11111111-1111-4111-8111-111111111111 --group observed --search dream
node cli.js --app "Example Dream Diary" --state discovery.state.json --webhook "$SLACK_WEBHOOK_URL"
node cli.js --file examples/run.json                 # re-render a saved run, no calls
```

## What it calls

Only documented, read-only endpoints (scope `context:read`). Reading never collects:

| Call | When | MCP equivalent |
|---|---|---|
| [`GET /v1/aso/apps`](https://peekpanda.com/docs/list-aso-apps) | for `--list`, a name or App Store ID, or when `--app` is left out | `aso` · `list` |
| [`GET /v1/aso/apps/{appId}/keyword-discovery`](https://peekpanda.com/docs/get-aso-keyword-discovery) | one call per page of 100, per source group (`sourceGroup=observed` / `derived`, optional `search`, `cursor` paging) | `aso` · `discover` |

Every call counts toward your plan's shared daily API and MCP allowance (30 a day on Peek, 1,000 on Panda, reset at 00:00 UTC; see [plans and refreshes](https://peekpanda.com/docs/plans-and-refreshes)). The default run is 2 to 5 calls: `--max-pages` (default 2) caps pages per group and `--max-calls` (default 30) caps the whole run. On `daily_call_limit`, 401, 402 or 403 the tool stops and still reports what it read; it retries once after `Retry-After` on `rate_limited` or 503.

Saving the shortlist is a `content:write` call: `POST /v1/aso/apps/{appId}/keywords` with `{"queries": [...], "source": "manual"}`, or MCP `manage_aso` · `add_keywords`. Send it yourself after reading the list; an app tracks at most 100 keywords ([ASO workstation limits](https://peekpanda.com/docs/aso-workstation)).

Leave out `--tenancy` unless you need a specific workspace id: a key pinned to a workspace reads that workspace, and naming one it cannot reach answers 403 `workspace_not_accessible`. No tracked app yet? [Track your app](https://peekpanda.com/docs/track-your-app) first. From an AI assistant the same reads go through the [PeekPanda MCP](https://peekpanda.com/docs/mcp).

## Reading the triage

- Positions are observed App Store search result order for the US storefront, not native ranks. "Apps ahead" counts the other apps above you in the stored result.
- Popularity is Apple's weekly score for the phrase (1–100) when PeekPanda has it; otherwise PeekPanda's own estimate tier, shown as "est. low" and never as a number. Neither is a search count. Opportunity is only computed with Apple's score and a difficulty, so estimate-only phrases are listed apart and never shortlisted.
- An empty page means that phase has no rows yet (the docs say so); it is reported as "no rows yet", not as "no rankings". Refresh the app in PeekPanda when you want newer observations.
- In the diff, a phrase that left the observed list was either saved since (saved keywords live in the workstation, not in discovery) or no longer observed; the tool cannot tell which. When a read stopped at `--max-pages`, a missing phrase is reported as "possibly on a page not read".
- About the row fields: the documented example answer is an empty page, and the docs name `demand` and `popularityEstimate` on each row. The other fields read here (`query`, `position`, `resultCount`, `apps`, `difficulty`, `observedAt`) follow the keyword rows of the [ASO workstation](https://peekpanda.com/docs/get-aso-workstation). Anything missing shows "–"; rows without a phrase are counted and their field names printed, so please open an issue if you see that line.

## Weekly GitHub Action

`.github/workflows/keyword-discovery.yml` runs every Monday once you set the repository variable `ENABLE_KEYWORD_DISCOVERY=true` and the secret `PEEKPANDA_TOKEN` (optional: variables `DISCOVERY_APP`, `DISCOVERY_MAX_DIFFICULTY`, secret `DISCOVERY_WEBHOOK_URL`). It keeps state in the Actions cache so each run lists what is new, and uploads the run, the CSV and `add-keywords.json` as artifacts.

## Tests

`npm test` runs offline: the documented example answer, the popularity and opportunity rules, a made-up app with 12 observed rankings over two pages and 8 ideas in `examples/`, the diff, and the CLI against a local mock server (name lookup, cursor paging, no tenancy header, the key never saved, `--max-calls`, 401 stops).

See also [aso-tracked-keyword-report](https://github.com/fdarkaou/aso-tracked-keyword-report) for the keywords you already saved and [aso-keyword-shortlist](https://github.com/fdarkaou/aso-keyword-shortlist) for phrases you type in yourself. MIT licensed. Not affiliated with Apple.
