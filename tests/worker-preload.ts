// Preload for the worker subprocess test: intercept api.ipify.org and count calls.
const realFetch = globalThis.fetch
const countFile = process.env["ULCODE_TEST_COUNT_FILE"] ?? ""
let count = 0

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url.startsWith("https://api.ipify.org")) {
    count++
    if (countFile) await Bun.write(countFile, String(count))
    return new Response(JSON.stringify({ ip: "203.0.113.9" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  return realFetch(input, init)
}) as typeof fetch
