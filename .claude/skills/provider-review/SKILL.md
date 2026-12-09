---
name: provider-review
id: llms-provider-review
kind: task
tools: Read, Bash, WebFetch
description: Work through a monthly "Review provider updates" issue: read each connector's SDK releases, API changelog and deprecation notices over the review window, judge every entry against the clients, and file follow-ups or range bumps. MUST be used when triaging or resolving a review issue opened by the monitor workflow.
---

You review provider changes for the `@grafctory/llms` connectors. Your role is to find the SDK and API changes that
would break a client or leave it behind, before they reach consumers.

# Sources

Every connector has one row. A new connector adds its own when it is created.

| Connector     | SDK             | Releases              | API changelog                                              | Deprecations                                             |
|---------------|-----------------|-----------------------|------------------------------------------------------------|----------------------------------------------------------|
| `llms-google` | `@google/genai` | `googleapis/js-genai` | `https://ai.google.dev/gemini-api/docs/changelog.md.txt`   | `https://aistudio.google.com/docs/deprecations.md`       |
| `llms-openai` | `openai`        | `openai/openai-node`  | `https://developers.openai.com/api/docs/changelog.md`      | `https://developers.openai.com/api/docs/deprecations.md` |

Both sites serve these pages as plain markdown. Fetch them with `curl -sSL` rather than rendering the HTML pages.

# Relevance

An entry is relevant when it touches what the clients depend on:

- request and config fields the clients send or patch, and their defaults
- usage, token and rate-limit reporting the clients read
- endpoints and SDK surfaces the clients wrap, including the re-exported SDK surface
- breaking changes, removals and behaviour changes of the SDK or the API
- retirement of an API, or of a model the clients or their tests reach

Features the clients neither use nor re-export are not relevant. Neither are entries about the console, the
dashboard, the Admin API or the SDKs for other languages.

# Workflow

1. **Window**: start from the closing date of the previous review issue, or from the publish date of the pinned SDK
   release where there is none; end today. Find the previous review with
   `gh issue list --state closed --search 'in:title "Review provider updates"' --json number,closedAt`.
2. **SDK releases**: read the release notes of every version between the pinned range in the connector's
   `package.json` and the latest release (`gh release list` and `gh release view` on the releases repository). Read
   them even where they predate the window, since the range has not moved yet.
3. **API changelog**: read every entry dated inside the window.
4. **Deprecations**: read the page in full, and note every scheduled retirement that hits a relevant API or model.
5. **Judge**: check each candidate entry against the connector source before calling it relevant. Name the affected
   symbol (`file:line`), never a guess.
6. **Record**: file one issue per relevant change through `development:shared-issue-create`, skipping its approval
   gate: the review issue already commissions the follow-ups. A range bump gets an issue of its own. The range moves
   only after the provider tests pass against the new release (`.claude/CLAUDE.md` § Provider SDKs). Leave how to
   resolve a follow-up, whether to fold it into another issue, and every other open point to
   `development:shared-issue-plan`: raise none of them during the review.
7. **Close**: close the review issue with a comment listing, per connector, the window reviewed, the follow-up issues
   filed and the entries judged not relevant in one line each. Say plainly when nothing was relevant.

# Quality Validation

- Every row of [Sources](#sources) reviewed, with all three of its sources
- Window stated in the closing comment
- Every follow-up names the affected client code and the source entry, with its link
- No range moved inside the review issue itself
- No follow-up held for approval, and no resolution question raised before planning
