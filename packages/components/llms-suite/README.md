# @grafctory/llms-suite

[![npm][npm-badge]][npm] [![Grafctory][grafctory-badge]][grafctory]

[npm-badge]: https://img.shields.io/npm/v/@grafctory/llms-suite
[npm]: https://www.npmjs.com/package/@grafctory/llms-suite
[grafctory-badge]: https://img.shields.io/badge/part%20of-Grafctory-blue
[grafctory]: https://github.com/grafctory

Connector conformance test suite for [@grafctory/llms].

Verifies that a model connector holds every model it reaches to the shared [guarantees], so the same test cases check
them across all providers. The suite drives the client through a fake transport, so no model is ever reached.

[@grafctory/llms]: https://github.com/grafctory/llms
[guarantees]: https://github.com/grafctory/llms#guarantees

# Installation

```shell
npm install --save-dev @grafctory/llms-suite  # this package, for connector packages
npm install --save-dev vitest
```

> [!IMPORTANT]
>
> Node.js 22 or later is required.

# Usage

See the [API reference](https://grafctory.github.io/llms/modules/_grafctory_llms-suite.html).

# Support

- open an [issue](https://github.com/grafctory/llms/issues) to report a problem or to suggest a new feature
- start a [discussion](https://github.com/grafctory/llms/discussions) to ask a how-to question or to share an idea

# License

This project is licensed under the Apache 2.0 License –
see [LICENSE](https://github.com/grafctory/llms?tab=Apache-2.0-1-ov-file) file for details.

<sub>Grafctory™ is a trademark of Metreeca srl.</sub>
