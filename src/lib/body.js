/**
 * Parses a request body as JSON or form data (Express accepted both via
 * express.json() / express.urlencoded()). Returns {} for an empty or invalid body.
 */
export async function readBody(c) {
  const type = c.req.header('Content-Type') || '';
  try {
    if (type.includes('application/json')) return (await c.req.json()) || {};
    if (type.includes('form')) return await c.req.parseBody();
  } catch {
    /* fall through */
  }
  return {};
}
