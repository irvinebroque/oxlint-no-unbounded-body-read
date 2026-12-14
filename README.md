# oxlint-no-unbounded-body-read

Oxlint JS plugin that flags size checks and truncation performed only after buffering an entire Fetch `Request` or `Response` body into memory.

## The Problem

Calling `await response.arrayBuffer()`, `await response.text()`, `await response.bytes()`, or `await response.blob()` pulls the **entire** payload into memory before returning. Checking `.byteLength`, `.size`, or `.length` — or slicing the result with `.slice()`, `.substring()`, or `.subarray()` — **after** that call cannot protect memory:

- **OOM and isolate crashes**: A malicious, misconfigured, or unexpectedly huge upstream or client response can exhaust Worker memory limits (e.g., 128 MB on Cloudflare Workers) or Node heap limits before the `if (bytes.byteLength > limit) throw` line ever executes.
- **Spoofed or absent `Content-Length`**: Checking `Content-Length` up front is insufficient on its own when responses use chunked transfer encoding, compression, or omit/lie about the header — the byte budget has to be enforced while streaming chunks.
- **Hidden late checks**: Passing the fully buffered value into a validation helper (`checkSize(bytes)`) hides the same unbounded allocation behind an extra function call.

## Problematic Code

### Checking `.byteLength` or `.size` after buffering the full body

```ts
async function fetchAvatar(url: string) {
  const response = await fetch(url);
  const bytes = await response.arrayBuffer(); // Error: buffers entire response before checking limit
  if (bytes.byteLength > 1_048_576) {
    throw new Error('Avatar exceeds 1 MiB');
  }
  return bytes;
}

async function handleUpload(req: Request) {
  const blob = await req.blob(); // Error: entire upload is buffered before checking size
  if (blob.size > 4096) {
    throw new Error('Payload too large');
  }
  return blob;
}
```

### Truncating text or bytes after reading the entire body

```ts
async function fetchPreview(url: string) {
  const response = await fetch(url);
  return (await response.text()).slice(0, 200); // Error: reads full body just to keep 200 chars
}
```

### Enforcing the size limit inside a helper after buffering

```ts
function assertWithinLimit(text: string) {
  if (text.length > 8192) {
    throw new Error('Body too large');
  }
}

async function readBody(res: Response) {
  const text = await res.text(); // Error: size check in helper runs too late
  assertWithinLimit(text);
  return text;
}
```

## Safe Alternatives

### Count bytes while streaming and cancel as soon as the budget is exceeded

```ts
async function readBytesWithinLimit(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
```

### Presence checks and locally constructed `Response` objects are allowed

```ts
async function parseOptionalJson(res: Response) {
  const text = await res.text();
  return text.length > 0 ? JSON.parse(text) : null;
}

async function previewLocal(data: string) {
  return (await new Response(data).text()).slice(0, 20);
}
```

## Usage

Install the plugin alongside `oxlint`:

```sh
npm install --save-dev oxlint oxlint-no-unbounded-body-read
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-no-unbounded-body-read"],
  "rules": {
    "oxlint-no-unbounded-body-read/no-unbounded-body-read": "error"
  }
}
```

### Modes (`'enforce'` vs `'audit'` vs default)

The rule accepts an optional mode string (`"enforce"` or `"audit"`):

- **Default (no option)**: Reports every post-buffering size check and truncation, including `Request`/`Response` parameters, `.slice()`/`.substring()`/`.subarray()` truncation, `.length` checks, and helper-based checks.
- **`"enforce"`**: Reports only high-confidence cases where a local `fetch()` result (dynamic or `http(s):` URL) is read in full and then immediately guarded in the same function by an `if (...) throw` comparing `.byteLength` or `.size` against a safe-integer literal upper bound. Ideal for zero-false-positive CI gating.
- **`"audit"`**: Reports all findings like default mode, and prefixes high-confidence findings with `[enforced] ` so review tooling can distinguish blocking vs. advisory findings.

```json
{
  "jsPlugins": ["oxlint-no-unbounded-body-read"],
  "rules": {
    "oxlint-no-unbounded-body-read/no-unbounded-body-read": ["error", "enforce"]
  }
}
```

You can also import the standalone rule programmatically:

```js
import { rule } from 'oxlint-no-unbounded-body-read';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'no-unbounded-body-read': rule,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
