import type { Context, Next } from "hono";

export async function cors(c: Context, next: Next) {
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, DELETE, OPTIONS");
  c.header("Access-Control-Allow-Headers", "Content-Type, Authorization, Content-Length, Content-Range, traceparent, X-Client-Name, X-Client-Id");
  c.header("Access-Control-Expose-Headers", "Upload-Offset, Retry-After");
  if (c.req.method === "OPTIONS") {
    if (c.req.header("access-control-request-private-network") === "true") {
      c.header("Access-Control-Allow-Private-Network", "true");
      c.header("Vary", "Access-Control-Request-Private-Network", { append: true });
    }
    return c.body(null, 200);
  }
  await next();
}
