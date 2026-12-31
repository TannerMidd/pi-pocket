# Using the host

The host is the first argument of a module's default export. A module gets the app's services only through the host, and adds to the app through `web` ([Adding to the app](app.md)). The host stays the same while modules load again. Its members are in [the host reference](reference/host.md).

## One public host

[The host reference](reference/host.md) and the types file describe the same host for built-in modules and drop-ins. Use [public package imports](reference/types.md#server-imports) for shared utilities, and [services](reference/web.md#provide) for optional peers. Do not import server internals. A service name does not give a module the provider's permissions, identity or settings.

## Text from other places

Text from a web page, an issue, or a file that a person did not write can try to steer Pi. Before you put such text in a prompt section or a tool's result, make it safe with `host.text`, and tell Pi in the same place that it is data:

- `host.text.quoted(text, max)` gives one line in quotes that the text cannot close. It removes invisible characters and tags, and cuts the line to `max` characters, or to a [default length](reference/limits.md#host).
- `host.text.defang(text)` keeps the lines, but leaves no closing tag in them. Use it for text that you put between tags of your own.

## Addresses from outside

A tool that reads a page that Pi names, or follows a link from a search result, fetches an address that someone else chose. That address can name this machine, the local network, or a cloud's metadata address. Fetch it with `host.fetchPublic(url, init)`, not `fetch`: it reaches only the public internet, checks the address of each connection and each redirect, and stops at a size and a time. Then fence the page's text with `host.text` before Pi reads it. See [`fetchPublic`](reference/host.md#fetchpublic), and [examples/read-page.ts](../examples/read-page.ts).

```typescript
const response = await host.fetchPublic(args.url, { maxBytes: 2_000_000 });
const page = await response.text();
```

`fetchPublic` came in 0.20.0, and is experimental. A module for older servers checks that it is there first ([Check for new members](#check-for-new-members)).

## Check for new members

Pi Pocket loads a module again while the server runs, but the host changes only when the server restarts. So a module can run on a server whose host does not have a member yet.

A module that uses a new member must work without it until the restart:

```typescript
const held = typeof host.heldBack === "function" ? host.heldBack(conversationId) : undefined;
```

A module that calls a member that is not there fails when it first uses it, in each session.

## Model requests

`host.shapeModelRequests(shape)` lets a module shape what every model call sends, after Pi and the caller built the request. Return a replacement payload, or nothing to keep it. The effect lasts until you call the returned function, so pass that to `web.onDispose`.

A shaper can change what a provider bills, or how it answers. Tell the owner that before you ask them to turn the module on.

`host.registerModelProvider(provider, config)` adds a model provider to Pi, or changes one, with Pi's own provider config. Pass the returned function to `web.onDispose`, so the provider goes with the module. The last registration of a name wins, and a registration with a built-in provider's name and another `baseUrl` sends the owner's stored key there. See [`registerModelProvider`](reference/host.md#registermodelprovider).

`host.registerNativeProvider(provider, options)` (experimental since 1.0.0) is for a provider that answers by itself, such as one that asks another program on this computer. Claude Code in Pi Pocket is one: `src/server/extensions/claude-code.ts`. With `usage` in the options and `host.reportUsage`, the owner's Usage panel shows what is left of its limits. `host.requestPlace` says which conversation a request is from, and `host.agentEnv` makes the environment for the program. See [`registerNativeProvider`](reference/host.md#registernativeprovider).

## Local models

Experimental since 1.0.0. A module can run a model of its own on the server, as Hush and Pippen voice do. Both use only what is here:

- `pi-pocket/api/local-models` downloads a model's files, checked by size and SHA-256 against a manifest that the module pins, swaps them in, and runs the model in a child process that ends when it is idle.
- `pi-pocket/api/onnx-runtime` gives the version of ONNX Runtime that Pi Pocket pins, and whether it runs on this platform.
- [`host.installOnnxRuntime`](reference/host.md#installonnxruntime) installs that version. Only the owner's own request can start it.

For text to classify, use [`host.classify`](reference/host.md#classify). `pi-pocket/api/local-classifier` has the name of the classifier that runs on this server, and how much of a message it reads.

## Types

To get the types of the host in your editor, import them from `_pocket.d.ts`. Pi Pocket links this file into the drop-in folder:

```typescript
import type { Host, Web } from "./_pocket.d.ts";

export default function createMyModule(host: Host, web: Web) {
    // …
}
```

Use `import type`. Node removes this import when the module runs, so the path only matters to your editor and the type checker. See [Types for your editor](reference/types.md).
