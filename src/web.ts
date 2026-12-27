import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";

const FILES = { "/app.css": "text/css; charset=utf-8", "/app.js": "text/javascript; charset=utf-8", "/i18n.js": "text/javascript; charset=utf-8", "/icon.svg": "image/svg+xml" };

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' blob:", "frame-src blob:",
  "connect-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join("; ");

/**
 * The pages hold no project data. The browser reads the review token from after "#",
 * which is never sent in a page request, and then calls the same API agents use.
 */
export function registerPages(app: FastifyInstance): void {
  const read = (name: string) => readFileSync(new URL(`../public${name}`, import.meta.url));

  app.addHook("onSend", async (request, reply) => {
    reply.header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer");
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", CSP);
    if (request.url.startsWith("/v1/")) reply.header("cache-control", "no-store");
  });

  const page = read("/index.html");
  for (const url of ["/", "/privacy", "/review/:id"]) {
    app.get(url, async (_request, reply) => reply.type("text/html; charset=utf-8").header("cache-control", "no-cache").send(page));
  }
  for (const [name, type] of Object.entries(FILES)) {
    const data = read(name);
    app.get(name, async (_request, reply) => reply.type(type).header("cache-control", "no-cache").send(data));
  }
}
