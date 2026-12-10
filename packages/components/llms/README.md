# @grafctory/llms

[![npm][npm-badge]][npm] [![Grafctory][grafctory-badge]][grafctory]

[npm-badge]: https://img.shields.io/npm/v/@grafctory/llms
[npm]: https://www.npmjs.com/package/@grafctory/llms
[grafctory-badge]: https://img.shields.io/badge/part%20of-Grafctory-blue
[grafctory]: https://github.com/grafctory

AI tasks and shared services for [@grafctory/llms].

Provides the building blocks AI jobs share with the model connectors serving them. Embedding vectors work alike with
any model provider. Output budgets bound what each model call may spend. Labels trace the cost of each call to the job
behind it. A dedicated error tells a job why an answer came back incomplete, whichever provider served it.

Jobs using them are set up and run under the [@grafctory/gear] job executor. This package contributes building blocks
for those jobs, and leaves running them to the executor rather than providing an execution runtime of its own.

[@grafctory/llms]: https://github.com/grafctory/llms
[@grafctory/gear]: https://github.com/grafctory/gear

# Installation

```shell
npm install @grafctory/gear  # the job executor
npm install @grafctory/llms  # this package
```

> [!IMPORTANT]
>
> Node.js 22 or later is required.

> [!WARNING]
>
> TypeScript consumers must use `"moduleResolution": "nodenext"/"node16"/"bundler"` in `tsconfig.json`.
> The legacy `"node"` resolver is not supported.

# Usage

| Module                             | Description       |
|------------------------------------|-------------------|
| [@grafctory/llms/vectors][vectors] | Embedding vectors |
| [@grafctory/llms/usage][usage]     | Model usage       |

[vectors]: https://grafctory.github.io/llms/modules/_grafctory_llms.vectors.html

[usage]: https://grafctory.github.io/llms/modules/_grafctory_llms.usage.html

# Support

- open an [issue](https://github.com/grafctory/llms/issues) to report a problem or to suggest a new feature
- start a [discussion](https://github.com/grafctory/llms/discussions) to ask a how-to question or to share an idea

# License

This project is licensed under the Apache 2.0 License –
see [LICENSE](https://github.com/grafctory/llms?tab=Apache-2.0-1-ov-file) file for details.

<sub>Grafctory™ is a trademark of Metreeca srl.</sub>
