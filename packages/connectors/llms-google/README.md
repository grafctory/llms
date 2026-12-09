# @grafctory/llms-google

[![npm][npm-badge]][npm] [![Grafctory][grafctory-badge]][grafctory]

[npm-badge]: https://img.shields.io/npm/v/@grafctory/llms-google
[npm]: https://www.npmjs.com/package/@grafctory/llms-google
[grafctory-badge]: https://img.shields.io/badge/part%20of-Grafctory-blue
[grafctory]: https://github.com/grafctory

Google model connectors for [@grafctory/llms].

Connects AI jobs to Google models, ready to work alongside any other task in a pipeline. Long runs proceed reliably to
completion, and every result a job receives from a model can be trusted as complete. A model request stating no limit on
its spend is refused before it costs anything, so no job can run up an open-ended bill. The cost of each request is
logged under the labels of the job issuing it, so any spike can be traced back to its source.

[@grafctory/llms]: https://github.com/grafctory/llms

# Installation

```shell
npm install @grafctory/gear         # the job executor
npm install @grafctory/llms         # AI tasks and shared services
npm install @grafctory/llms-google  # this package
```

> [!IMPORTANT]
>
> Node.js 22 or later is required.

> [!IMPORTANT]
>
> This package stands in for the Google GenAI SDK: import SDK values and types from here, never from `@google/genai`.
> It ships the SDK release its workarounds are tested against. A separately installed copy may be another release,
> and the client then no longer matches the SDK types the consumer imports from that copy.

> [!WARNING]
>
> TypeScript consumers must use `"moduleResolution": "nodenext"/"node16"/"bundler"` in `tsconfig.json`.
> The legacy `"node"` resolver is not supported.

# Fixes

Beyond the [guarantees] shared by all connectors, the client fixes these defects of the Gemini API and its SDK:

- **Interactions**: interactions are paced and logged, and a background or live one is logged once, when it finishes
- **Retries**: `models` requests retry transient failures by default, as `interactions` requests already do
- **Property order**: JSON responses list properties in the order the `responseJsonSchema` declares, not alphabetically
- **Quota limits**: a model is held to the request limit the API states when it first rejects a request over it
- **Model ids**: a model id stated bare or with a `models/` prefix draws on the single rate quota both spellings share
- **Labels**: labels are attached on Vertex AI alone, as the Gemini Developer API rejects them in any form

[guarantees]: https://github.com/grafctory/llms#guarantees

> [!WARNING]
>
> Interactions naming an `agent` rather than a model are never refused for stating no output cap, as the API offers no
> output cap on them. Their spend is left unbounded, so bound agent runs by other means.
>
> Interactions naming a Genie model must still state an output cap. The API is not known to enforce that cap on Genie
> models. Their spend is reliably bounded only by the 120 s limit the API sets on every Genie session.

> [!WARNING]
>
> A generation the API cuts short at its per-request token limit is continued by the SDK with further requests. The
> output cap bounds the whole chain only for content generation on the Gemini API. On Vertex AI, and for interactions
> on either platform, the cap may apply to each request, so continuation may multiply the output it allows. The SDK
> continues by default, so disable automatic continuation where the total output must stay within the cap.

# Usage

See the [API reference](https://grafctory.github.io/llms/modules/_grafctory_llms-google.html).

# Support

- open an [issue](https://github.com/grafctory/llms/issues) to report a problem or to suggest a new feature
- start a [discussion](https://github.com/grafctory/llms/discussions) to ask a how-to question or to share an idea

# License

This project is licensed under the Apache 2.0 License –
see [LICENSE](https://github.com/grafctory/llms?tab=Apache-2.0-1-ov-file) file for details.

<sub>Grafctory™ is a trademark of Metreeca srl.</sub>
