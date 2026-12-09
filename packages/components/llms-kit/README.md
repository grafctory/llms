# @grafctory/llms-kit

[![npm][npm-badge]][npm] [![Grafctory][grafctory-badge]][grafctory]

[npm-badge]: https://img.shields.io/npm/v/@grafctory/llms-kit
[npm]: https://www.npmjs.com/package/@grafctory/llms-kit
[grafctory-badge]: https://img.shields.io/badge/part%20of-Grafctory-blue
[grafctory]: https://github.com/grafctory

Shared support for [@grafctory/llms] model connectors.

Holds the parts every model connector builds the shared [guarantees] with, so each one paces, logs and attributes its
requests alike. Pipelines never use it directly: they get it through the connector packages that depend on it.

[@grafctory/llms]: https://github.com/grafctory/llms
[guarantees]: https://github.com/grafctory/llms#guarantees

# Installation

```shell
npm install @grafctory/llms-kit  # this package, for connector packages
```

> [!IMPORTANT]
>
> Node.js 22 or later is required.

> [!WARNING]
>
> TypeScript consumers must use `"moduleResolution": "nodenext"/"node16"/"bundler"` in `tsconfig.json`.
> The legacy `"node"` resolver is not supported.

# Usage

| Module                                    | Description             |
|-------------------------------------------|-------------------------|
| [@grafctory/llms-kit/quotas][quotas]     | Model rate quotas       |
| [@grafctory/llms-kit/usage][usage]       | Model usage logging     |
| [@grafctory/llms-kit/tracking][tracking] | Model response tracking |

[quotas]: https://grafctory.github.io/llms/modules/_grafctory_llms-kit.quotas.html

[usage]: https://grafctory.github.io/llms/modules/_grafctory_llms-kit.usage.html

[tracking]: https://grafctory.github.io/llms/modules/_grafctory_llms-kit.tracking.html

# Support

- open an [issue](https://github.com/grafctory/llms/issues) to report a problem or to suggest a new feature
- start a [discussion](https://github.com/grafctory/llms/discussions) to ask a how-to question or to share an idea

# License

This project is licensed under the Apache 2.0 License –
see [LICENSE](https://github.com/grafctory/llms?tab=Apache-2.0-1-ov-file) file for details.

<sub>Grafctory™ is a trademark of Metreeca srl.</sub>
