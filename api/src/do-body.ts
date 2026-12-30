// JSON object parsing for internal Durable Object routes. The public Worker has already bounded and validated
// the body (or the object is only reached by its own Worker), so a null/array/scalar JSON body is treated as {}.

/** Parse a request body as a plain JSON object, or `{}` when it is malformed, `null`, an array or a scalar. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {}
  return {};
}
