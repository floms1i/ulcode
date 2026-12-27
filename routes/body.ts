/** Safe JSON object body reader: invalid JSON, `null`, arrays, and primitives become `{}`. */
import type { Context } from "hono"

export async function jsonObject(c: Context): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await c.req.json()
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      return body as Record<string, unknown>
    }
  } catch {
    // invalid/empty body
  }
  return {}
}
