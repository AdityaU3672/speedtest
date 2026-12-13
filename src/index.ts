interface Env {
  ASSETS: Fetcher;
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-expose-headers": "server-timing, x-colo",
  "timing-allow-origin": "*",
};

const CHUNK_SIZE = 128 * 1024;
const DEFAULT_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;

let randomChunk: Uint8Array | null = null;

function getRandomChunk(): Uint8Array {
  if (!randomChunk) {
    randomChunk = new Uint8Array(CHUNK_SIZE);
    for (let offset = 0; offset < CHUNK_SIZE; offset += 65536) {
      crypto.getRandomValues(randomChunk.subarray(offset, offset + 65536));
    }
  }
  return randomChunk;
}

function withCors(headers: Headers, extra: Record<string, string> = {}): Headers {
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return headers;
}

function noStore(headers: Headers): Headers {
  headers.set("cache-control", "no-store, no-transform");
  return headers;
}

function colo(request: Request): string | undefined {
  return (request.cf as IncomingRequestCfProperties | undefined)?.colo;
}

function json(request: Request, data: unknown, status = 200): Response {
  const headers = noStore(
    withCors(
      new Headers({
        "content-type": "application/json; charset=utf-8",
        "x-content-type-options": "nosniff",
      }),
    ),
  );
  const edge = colo(request);
  if (edge) headers.set("x-colo", edge);
  return new Response(JSON.stringify(data), { status, headers }); 
}

function download(request: Request, url: URL): Response {
  const raw = url.searchParams.get("bytes");
  const requested = raw === null ? DEFAULT_DOWNLOAD_BYTES : Number(raw);
  if (!Number.isFinite(requested) || requested <= 0) {
    return json(request, { error: "bytes must be a positive number" }, 400);
  }

  const total = Math.min(Math.floor(requested), MAX_DOWNLOAD_BYTES);
  let sent = 0;

  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent >= total) {
          controller.close();
          return;
        }
        const size = Math.min(CHUNK_SIZE, total - sent);
        sent += size;
        const source = getRandomChunk();
        controller.enqueue(size === CHUNK_SIZE ? source.slice() : source.slice(0, size));
      },
    },
    { highWaterMark: 4 },
  );

  const headers = noStore(
    withCors(
      new Headers({
        "content-type": "application/octet-stream",
        "content-length": String(total),
        "content-encoding": "identity",
        "x-content-type-options": "nosniff",
      }),
    ),
  );
  const edge = colo(request);
  if (edge) headers.set("x-colo", edge);

  return new Response(body, { headers });
}

async function consumeBody(request: Request): Promise<number> {
  if (!request.body) return 0;

  const reader = request.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return total;
}

async function upload(request: Request): Promise<Response> {
  const started = performance.now();
  const received = await consumeBody(request);
  const elapsed = performance.now() - started;

  const response = json(request, { bytes: received, ms: Number(elapsed.toFixed(2)) });
  response.headers.set("server-timing", `app;dur=${elapsed.toFixed(2)}`);
  return response;
}

function ping(request: Request): Response {
  const started = performance.now();
  const headers = noStore(
    withCors(
      new Headers({
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
      }),
    ),
  );
  const edge = colo(request);
  if (edge) headers.set("x-colo", edge);
  headers.set("server-timing", `app;dur=${(performance.now() - started).toFixed(2)}`);
  return new Response("pong", { headers });
}

function options(): Response {
  return new Response(null, { status: 204, headers: withCors(new Headers()) });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "OPTIONS") return options();

    if (pathname === "/api/ping") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return json(request, { error: "method not allowed" }, 405);
      }
      return ping(request);
    }

    if (pathname === "/api/download") {
      if (request.method !== "GET") return json(request, { error: "method not allowed" }, 405);
      return download(request, url);
    }

    if (pathname === "/api/upload") {
      if (request.method !== "POST") return json(request, { error: "method not allowed" }, 405);
      return upload(request);
    }

    if (pathname.startsWith("/api/")) {
      return json(request, { error: "not found" }, 404);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
