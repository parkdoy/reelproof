import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { registerDocs } from "./docs.js";
import { HttpError } from "./errors.js";
import { registerMcp } from "./mcp.js";
import { samplePage } from "./monitor.js";
import { RULE_SET_VERSION, rules } from "./rules/catalog.js";
import { Service, type ServiceOptions } from "./service.js";
import { visitorOf } from "./usage.js";
import { registerPages } from "./web.js";

export interface AppOptions extends ServiceOptions {
  logger?: boolean;
  /** The header in which the platform passes on a visitor's address. */
  addressHeader?: string;
  /** Lets a test compare the real routes with the documentation. */
  onRoute?: (method: string, url: string) => void;
}

const PURGE_EVERY_MS = 60 * 60 * 1000;

type Params = { id: string; item: string };

export function buildApp(options: AppOptions): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });
  const service = new Service(options);
  const { onRoute } = options;
  if (onRoute) app.addHook("onRoute", (route) => [route.method].flat().forEach((method) => onRoute(method, route.url)));

  // Everything except JSON is handed over as a stream and never held in memory.
  app.addContentTypeParser("*", (_request, payload, done) => done(null, payload));

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      if (error.status === 429) reply.header("retry-after", service.usage.secondsToReset());
      return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof ZodError) {
      const fields = error.issues.map((issue) => ({ field: issue.path.join("."), problem: issue.message }));
      return reply.code(400).send({ error: { code: "invalid_input", message: "Some values are not valid.", fields } });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: "bad_request", message: "The request could not be read." } });
    }
    request.log.error(error);
    return reply.code(500).send({ error: { code: "internal_error", message: "Something went wrong." } });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: { code: "not_found", message: "No such address." } }));

  const open = (request: FastifyRequest) => service.access((request.params as Params).id, request.headers.authorization);
  const item = (request: FastifyRequest) => (request.params as Params).item;
  const upload = (request: FastifyRequest): [Readable, number] => {
    const body = request.body as Readable | undefined;
    if (typeof body?.pipe !== "function") throw new HttpError(415, "file_required", "Send the file itself as the request body.");
    return [body, Number(request.headers["content-length"] ?? 0)];
  };

  app.get("/health", async () => ({ status: "ok" }));
  app.get("/v1/rules", async () => ({ rule_set_version: RULE_SET_VERSION, rules, sources: service.sources() }));

  app.get("/v1/signing-key", async (_request, reply) => reply.type("application/x-pem-file").send(service.signer.publicKeyPem));

  app.post("/v1/projects", async (request, reply) => reply.code(201).send(service.createProject(request.body, visitorOf(request.headers, options.addressHeader))));
  app.get("/v1/projects/:id", async (request) => service.describe(open(request).project));
  app.patch("/v1/projects/:id", async (request) => service.updateProject(open(request).project, request.body));
  app.delete("/v1/projects/:id", async (request, reply) => {
    await service.deleteProject(open(request).project.id);
    return reply.code(204).send();
  });

  app.post("/v1/projects/:id/opinion", async (request, reply) => {
    const { project, scope } = open(request);
    service.giveOpinion(project, scope, request.body);
    return reply.code(204).send();
  });

  app.put("/v1/projects/:id/video", async (request) => {
    const { project } = open(request);
    return service.putVideo(project, ...upload(request));
  });

  app.post("/v1/projects/:id/captions", async (request, reply) => reply.code(202).send(service.makeCaptions(open(request).project)));
  app.get("/v1/projects/:id/captions/:item", async (request, reply) => {
    const file = service.captionFile(open(request).project, item(request));
    return reply.headers({ "content-type": `${file.type}; charset=utf-8`, "content-disposition": `attachment; filename="${file.name}"` }).send(file.text);
  });

  app.post("/v1/projects/:id/assets", async (request, reply) => reply.code(201).send(service.addAsset(open(request).project, request.body)));
  app.patch("/v1/projects/:id/assets/:item", async (request) => service.updateAsset(open(request).project, item(request), request.body));
  app.delete("/v1/projects/:id/assets/:item", async (request, reply) => {
    await service.deleteAsset(open(request).project, item(request));
    return reply.code(204).send();
  });

  app.post("/v1/projects/:id/evidence", async (request, reply) => {
    const { project } = open(request);
    return reply.code(202).send(await service.addEvidence(project, request.query, ...upload(request)));
  });
  app.get("/v1/projects/:id/evidence/:item", async (request) => service.getEvidence(open(request).project, item(request)));
  app.get("/v1/projects/:id/evidence/:item/file", async (request, reply) => {
    const { project, scope } = open(request);
    const file = service.evidenceFile(project, scope, item(request));
    return reply
      .headers({ "content-type": file.mime, "content-length": file.size, "content-disposition": "attachment", "content-security-policy": "sandbox; default-src 'none'" })
      .send(createReadStream(file.path));
  });
  app.post("/v1/projects/:id/evidence/:item/confirm", async (request) => {
    const { project, scope } = open(request);
    return service.confirmEvidence(project, scope, item(request), request.body);
  });
  app.delete("/v1/projects/:id/evidence/:item", async (request, reply) => {
    await service.deleteEvidence(open(request).project, item(request));
    return reply.code(204).send();
  });

  app.post("/v1/projects/:id/checks", async (request, reply) => reply.code(201).send(service.runCheck(open(request).project)));
  app.get("/v1/projects/:id/checks/:item", async (request) => service.getCheck(open(request).project, item(request)));

  app.post("/v1/projects/:id/packages", async (request, reply) => reply.code(201).send(service.requestPackage(open(request).project, request.body)));
  app.get("/v1/projects/:id/packages/:item", async (request) => service.getPackage(open(request).project, item(request)));
  app.post("/v1/projects/:id/packages/:item/approve", async (request) => {
    const { project, scope } = open(request);
    return service.approvePackage(project, scope, item(request), request.body);
  });
  app.get("/v1/projects/:id/packages/:item/file", async (request, reply) => {
    const file = service.packageFile(open(request).project, item(request));
    return reply
      .headers({ "content-type": "application/zip", "content-length": file.size, "content-disposition": `attachment; filename="reelproof-${item(request).slice(4, 12)}.zip"` })
      .send(createReadStream(file.path));
  });

  // A made-up company's terms, so a change can be shown without inventing one for a real company.
  app.get("/sample/terms", async (_request, reply) => reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(samplePage(options.dataDir)));

  registerPages(app);
  registerMcp(app, service, options.publicUrl, options.addressHeader);
  registerDocs(app, options.publicUrl);

  let purge: NodeJS.Timeout | undefined;
  app.addHook("onReady", async () => {
    await service.start();
    purge = setInterval(() => void service.purgeExpired().catch((error) => app.log.error(error)), PURGE_EVERY_MS);
    purge.unref();
  });
  app.addHook("onClose", async () => {
    clearInterval(purge);
    service.stop();
  });
  return app;
}
