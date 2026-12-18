# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> [!NOTE]
> Packages published under the `@grafctory` scope from version 0.5.0; earlier versions were published under `@metreeca`.

## [Unreleased](https://github.com/grafctory/llms/compare/v0.11.0...HEAD)

### Changed

- Every package declares npm 11.5.1 or later in `engines`, next to Node.js 22.22.0, matching the npm release the
  packages are built and published with

## [0.11.0](https://github.com/grafctory/llms/compare/v0.10.0...v0.11.0) - 2026-12-17

### Changed

- **Breaking**: Upgrade `@grafctory/core` to `^0.16.0`, `@grafctory/http` to `^0.10.0` and `@grafctory/tape` to
  `^0.15.0`; projects using Core, HTTP or Tape alongside these packages raise their own dependencies to the same
  ranges, so that every package shares a single copy of Core, HTTP and Tape

## [0.10.0](https://github.com/grafctory/llms/compare/v0.9.0...v0.10.0) - 2026-12-10

### Added

- `@grafctory/llms-kit`, the shared support connectors are built with: rate quota recovery, response tracking and
  usage logging ([#13](https://github.com/grafctory/llms/issues/13))
- `@grafctory/llms-suite`, a conformance suite connector packages run to hold their client to the guarantees shared
  by every connector, without reaching a model ([#13](https://github.com/grafctory/llms/issues/13))
- `@grafctory/llms/usage` `budget` and `Limits`, sizing the output cap of a model call on the length of its input,
  between a reserve and a ceiling the task states once ([#14](https://github.com/grafctory/llms/issues/14))
- `@grafctory/llms/usage` `CompletionError`, re-exported by both connectors, telling a caller why an answer came back
  incomplete without matching the error message: its `kind` reads `budget`, `filter` or `other` alike for every
  provider, and its `reason` carries the reason the provider gave ([#28](https://github.com/grafctory/llms/issues/28))

### Changed

- **Breaking**: `@grafctory/llms/quotas` and `@grafctory/llms/tracking` move to `@grafctory/llms-kit`, and
  usage logging moves from `@grafctory/llms/usage` to `@grafctory/llms-kit/usage`, leaving the `Labels` and `Usage`
  types and the cost attribution log contract where they were; connectors import from the new modules
- **Breaking**: `@grafctory/llms-google` moves to `@google/genai` 3.8, re-exporting its surface
  ([#19](https://github.com/grafctory/llms/issues/19)). Requests to the Gemini Developer API default to the `v1` API
  rather than `v1beta`: set `apiVersion: "v1beta"` in the client options, or `GOOGLE_GENAI_API_VERSION=v1beta`, to keep
  using features served on `v1beta` alone. Video generation is no longer offered on the Gemini Developer API, and
  `CodeExecutionResultStep.result` changes type. A server answering 529 is now retried by the SDK retry policy
- **Breaking**: `@grafctory/llms-openai` moves to `openai` 7.71, re-exporting its surface
  ([#27](https://github.com/grafctory/llms/issues/27)). No type is removed, but some no longer accept what they did:
  the `limit` of the agent, session, vault and credential list params and the `after` and `limit` of artifact list
  params reject `null`, and `AgentSession` and its session events require `spend_control`. About 200 unions gain
  variants, such as the automations agent tool, the `expired` and `suspended` environment states, the OCI external
  storage provider and the `gif` and `svg` image formats, so code handling every variant of one must handle the new
  ones. Clients served through the `vertex` provider keep every guarantee
- **Breaking**: `createOpenAI` clients refuse an agent session stating no numeric `spend_control.limit`, and a session
  update removing it, with a 400 error naming `spend_control` ([#20](https://github.com/grafctory/llms/issues/20)).
  Sessions and their turns are paced under the model or agent they run, and each turn of the root agent or of a
  subagent is logged once with the usage the API states for it. Automations are sent unchanged, and their scheduled
  sessions are neither bounded, paced nor logged
- `createOpenAI` documents Decisions requests as issued with no output cap check, since the API accepts none for them,
  and the Responses and Decisions tool runners as held to their own `maxSteps` alone
  ([#21](https://github.com/grafctory/llms/issues/21))
- **Breaking**: `createGoogleAI` clients hold `interactions` requests to the same guarantees as `models` ones: pacing,
  quota recovery, labels and usage logging ([#13](https://github.com/grafctory/llms/issues/13)); function calling
  runs on the SDK loop, so the `usageMetadata` of a response states the usage of its last turn alone, and a function
  call with no callable tool declared is returned rather than thrown
- **Breaking**: `createGoogleAI` and `createOpenAI` clients refuse a request leaving its spend unbounded before it
  reaches the model ([#11](https://github.com/grafctory/llms/issues/11)); a generation request must state its output
  cap (`maxOutputTokens`, `max_output_tokens`, `max_completion_tokens` or `max_tokens`) or fails with a 400 bad
  request error, and a function calling loop must state its turn limit (`maximumRemoteCalls`, `maxChatCompletions`)
  or throws; no default applies in their place, and Google interactions naming an `agent` are exempt, as the API
  offers no output cap on them
- `createOpenAI` clients log a streamed response dropped early with the usage it stated so far, as Google ones do
- **Breaking**: the `text` and `json` extractors of both connectors reject an incomplete reply with a
  `CompletionError` reading `incomplete generation of kind <kind> with reason <reason>`, and a reply carrying no output
  text with an `Error` reading `missing output text`. They replace `empty generation <reason>` on Google, and
  `incomplete generation with reason <reason>` and `incomplete generation with no output text` on OpenAI
  ([#12](https://github.com/grafctory/llms/issues/12), [#28](https://github.com/grafctory/llms/issues/28))
- `createGoogleAI` documents that an interaction naming a Genie model must still state an output cap, though the API
  is not known to enforce it there, and that only the 120 s Genie session limit reliably bounds its spend
  ([#26](https://github.com/grafctory/llms/issues/26))
- `createGoogleAI` documents how far the output cap bounds a generation the SDK continues past the per-request token
  limit: the whole chain for content generation on the Gemini API, possibly each request on Vertex AI and for
  interactions, where automatic continuation can be disabled to keep the total within the cap
  ([#24](https://github.com/grafctory/llms/issues/24))

### Fixed

- `createOpenAI` `chat.completions.runTools` runs exhausting `maxChatCompletions` with tool calls still pending fail
  rather than ending silently with no final content, unless a single function is forced
- `createGoogleAI` streamed function calling stops at `maximumRemoteCalls` and fails, rather than issuing one request
  beyond the limit and ending with function calls unresolved
- `@grafctory/llms-google` `text` fails on a reply stopped for any finish reason other than `STOP`, such as
  `MAX_TOKENS`, instead of returning its partial text as complete ([#12](https://github.com/grafctory/llms/issues/12))
- `@grafctory/llms-google` `text` and `json` fail on a response whose prompt was blocked, naming the block reason,
  rather than on its missing text ([#28](https://github.com/grafctory/llms/issues/28))
- The `json` extractors of both connectors fail on a reply cut short with an error naming its finish reason, rather
  than one reporting malformed JSON ([#12](https://github.com/grafctory/llms/issues/12))
- `createOpenAI` hands back a rejection over a spend limit or an exhausted credit balance to the SDK, rather than
  resuming it until the limit resets ([#23](https://github.com/grafctory/llms/issues/23))
- `createOpenAI` logs the usage of a background response once, as soon as a retrieval, a resumed stream or a
  cancellation shows it finished, rather than never ([#22](https://github.com/grafctory/llms/issues/22))
- `createGoogleAI` logs the usage of a live interaction once, as soon as an event on its connection or a later poll
  shows it finished, rather than never, and no longer logs an interaction created idle at once with no usage
  ([#25](https://github.com/grafctory/llms/issues/25))

## [0.9.0](https://github.com/grafctory/llms/compare/v0.8.0...v0.9.0) - 2026-12-04

### Changed

- **Breaking**: Upgrade `@grafctory/core` to `^0.15.0`, `@grafctory/http` to `^0.9.0` and `@grafctory/tape` to
  `^0.14.0`; projects using Core, HTTP or Tape alongside these packages raise their own dependency on each to the same
  range as well, so that all packages share a single copy of Core, HTTP and Tape

## [0.8.0](https://github.com/grafctory/llms/compare/v0.7.0...v0.8.0) - 2026-12-03

### Changed

- **Breaking**: Upgrade `@grafctory/http` to `^0.8.0`; projects using it alongside these packages raise their own
  range as well, so that it is shared as a single copy

## [0.7.0](https://github.com/grafctory/llms/compare/v0.6.0...v0.7.0) - 2026-12-02

### Changed

- **Breaking**: `@grafctory/llms-google` and `@grafctory/llms-openai` upgrade `@grafctory/http` to `^0.7.0`; projects
  using it alongside these packages raise their own range to match, so a single copy is shared

## [0.6.0](https://github.com/grafctory/llms/compare/v0.5.0...v0.6.0) - 2026-11-26

### Added

- `createGoogleAI` clients keep the property order a `responseJsonSchema` declares, nested objects included
  ([#10](https://github.com/grafctory/llms/issues/10)), so structured answers follow the order prompts reason in
  rather than alphabetical order, which can drop or misfile values

### Changed

- READMEs introduce the packages as part of the Grafctory framework, and bug reports by email go to `info@grafctory.dev`

## [0.5.0](https://github.com/grafctory/llms/compare/v0.4.0...v0.5.0) - 2026-11-24

### Added

- `@metreeca/llms-google` and `@metreeca/llms-openai` re-export the whole surface of their provider SDK
  ([#7](https://github.com/grafctory/llms/issues/7)), so pipelines import SDK values and types from the connector,
  always matching its client, and never declare `@google/genai` or `openai` as dependencies of their own

- `createGoogleAI` and `createOpenAI` take `labels`, fixed or computed on each request, attached where the provider
  accepts them, and log the model, labels and token usage of every request
  ([#8](https://github.com/grafctory/llms/issues/8)), so a cost spike can be traced to the job causing it from the log

- `@metreeca/llms/quotas` and `@metreeca/llms/usage` — model rate quotas and usage tracing for model connectors
  ([#8](https://github.com/grafctory/llms/issues/8)), so concurrent jobs drawing on the same model are paced together
  and every request logs its token usage under the labels of the source it is charged to

### Changed

- **Breaking**: `@metreeca/llms` — the root entry point is replaced by the `vectors`, `quotas` and `usage` entry
  points; migrate `import { cosine } from "@metreeca/llms"` to `import { cosine } from "@metreeca/llms/vectors"`,
  and likewise for `synopsis`, `compress`, `decompress` and the `Vector` and `Distance` types they operate on

- **Breaking**: `@metreeca/llms-google` — a requested response schema is submitted with every request carrying tools,
  and a model rejecting it fails with the API error rather than replying through a hidden `gemini-2.5-flash-lite`
  conversion ([#6](https://github.com/grafctory/llms/issues/6)), so generations reach only the model the caller named;
  migrate requests combining a response schema with `tools` on a model before Gemini 3 to a Gemini 3 or later model,
  or drop the schema from those requests and parse the prose reply the model returns into the shape required

- **Breaking**: `@metreeca/llms-google` requires `@google/genai` `~2.30.0` and `@metreeca/llms-openai` requires
  `openai` `~7.25.0`, pinning each connector to the SDK release its workarounds are tested against; migrate direct
  imports of `@google/genai` or `openai` to the connector re-exports and drop those SDKs from your own dependencies

- `createGoogleAI` and `createOpenAI` pace each model at the request limit the provider advertises for it
  ([#9](https://github.com/grafctory/llms/issues/9)), so a run reaches the full rate its quota allows instead of
  being held back by a fixed pacing floor or slowed down by the repeated rate rejections a probing throttle meets

### Fixed

- `@metreeca/llms-google` — the `usageMetadata` of a generation resolving function calls accounts for every turn
  ([#5](https://github.com/grafctory/llms/issues/5)), so token budgets and accounting no longer undercount tool-using
  runs by missing the tokens spent on every turn of a generation but the last one it issued

## [0.4.0](https://github.com/grafctory/llms/compare/v0.3.1...v0.4.0) - 2026-11-17

### Changed

- **Breaking**: Upgrade `@metreeca/core` to `^0.14.0`, `@metreeca/http` to `^0.6.0` and `@metreeca/tape` to `^0.13.0`;
  projects using them alongside these packages raise their own ranges as well, so that each is shared as a single copy

### Security

- Upgrade the development dependencies `vite` to `8.3.5` (GHSA-587h-7wmj-h5pm, GHSA-698v-4r3x-3vcv,
  GHSA-r825-w8mm-5pxw, GHSA-vfpm-58rq-9qcg, GHSA-rq7h-c2jc-7f22, GHSA-9jrq-w75r-8gcw), `markdown-it` to `14.3.3`
  (GHSA-gfr2-rv44-r23c, GHSA-r7fv-28h4-cvq7, GHSA-vfgh-jcmw-g37q) and `vitest` to `4.1.12` (GHSA-qxg6-89mg-rqv8,
  GHSA-xp26-3454-mjgp); none of them ships to consumers, so installed packages are unaffected

## [0.3.1](https://github.com/grafctory/llms/compare/v0.3.0...v0.3.1) - 2026-10-20

### Changed

- `@metreeca/llms-google` — require `@google/genai` `^2.28.0`, so that a consumer on a current SDK release resolves a
  single copy of it and shares its response types with the client, rather than type-checking against a second copy

## [0.3.0](https://github.com/grafctory/llms/compare/v0.2.0...v0.3.0) - 2026-10-20

### Added

- `@metreeca/llms` — embedding vector primitives: `synopsis()` builds the text to be embedded for a resource, `cosine()`
  ranks vectors by semantic proximity, and `compress()`/`decompress()` store them compactly as text
- `@metreeca/llms-google` — `createGoogleAI()` Gemini API client paced against the published rate quotas, honouring
  response schemas alongside tools, with `text()`, `json()` and `embedding()` response accessors
- `@metreeca/llms-openai` — `createOpenAI()` OpenAI API client paced against the published rate quotas, with `text()`,
  `json()` and `embedding()` accessors rejecting refused, truncated and malformed generations

### Changed

- Rename `@metreeca/muse`, `@metreeca/muse-google` and `@metreeca/muse-openai` to `@metreeca/llms`,
  `@metreeca/llms-google` and `@metreeca/llms-openai`; the former names receive no further releases
- Upgrade `@metreeca/core` to `^0.13.0`
- Upgrade `@metreeca/tape` to `^0.12.0`
- Drop the `@metreeca/flow` and `@metreeca/gear` dependencies, which no package imports

## [0.2.0](https://github.com/grafctory/llms/compare/v0.1.1...v0.2.0) - 2026-10-14

### Added

- `@metreeca/muse-openai` — OpenAI model connectors; the module carries no public API yet

### Changed

- Require `@metreeca/core` `^0.12.1`, `@metreeca/flow` `^0.11.1`, `@metreeca/gear` `^0.3.1` and `@metreeca/tape`
  `^0.11.1`, so that a consumer on the current line resolves one copy of each rather than a second, superseded one

## [0.1.1](https://github.com/grafctory/llms/compare/v0.1.0...v0.1.1) - 2026-09-09

### Changed

- requires `@metreeca/core` `^0.10.0`, `@metreeca/flow` `^0.10.0`, `@metreeca/gear` `^0.2.0` and `@metreeca/tape`
  `^0.10.1`, so that a consumer on the current line resolves one copy of each rather than a second, superseded one

## [0.1.0](https://github.com/grafctory/llms/releases/tag/v0.1.0) - 2026-09-04

Initial release, claiming the package names and enabling automated publishing. The modules carry no public API yet:
jobs run under the [@metreeca/gear](https://github.com/grafctory/gear) executor, to which this repository contributes
model services and tasks.

- `@metreeca/muse` — AI tasks and shared services
- `@metreeca/muse-google` — Google model connectors
