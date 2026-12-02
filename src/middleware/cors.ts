import type { Context, Next } from "hono";

const defaults = ["https://www.jsmusicdb.com", "https://jsmusicdb.com", "http://localhost:5173"];

export async function cors(c: Context, next: Next) {
  const allowed = new Set((process.env.CORS_ORIGINS || defaults.join(",")).split(",").map((value) => value.trim()).filter(Boolean));
  const origin = c.req.header("origin");
  const isAllowedOrigin = Boolean(origin && allowed.has(origin));
  if (origin && isAllowedOrigin) {
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Vary", "Origin", { append: true });
  }
  c.header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  c.header("Access-Control-Allow-Headers", "Content-Type, Authorization, Content-Length");
  if (c.req.method === "OPTIONS") {
    if (!isAllowedOrigin) return c.body(null, 403);
    if (c.req.header("access-control-request-private-network") === "true") {
      c.header("Access-Control-Allow-Private-Network", "true");
      c.header("Vary", "Access-Control-Request-Private-Network", { append: true });
    }
    return c.body(null, 200);
  }
  await next();
}
