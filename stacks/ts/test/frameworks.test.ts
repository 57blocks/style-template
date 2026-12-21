// The contract helpers are framework-neutral: they talk HTTP to a URL, and only
// the list of served routes comes from the framework. These tests run
// assertRouteCoverage and assertRoleCoverage against small Express and Fastify
// apps, and show both catch a route missing from the spec and a missing role
// check. No database is needed.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";

import {
  ALICE,
  assertRoleCoverage,
  assertRouteCoverage,
  collectFastifyRoutes,
  requestTimeout,
  routesOfExpress,
} from "./contract.js";

// Three operations: a signed-in read, an admin-only read under a mounted
// router (Express) or a prefix (Fastify), and a public health check.
const SPEC = path.join(
  mkdtempSync(path.join(tmpdir(), "frameworks-")),
  "openapi.yaml",
);
writeFileSync(
  SPEC,
  `openapi: 3.1.0
info: { title: frameworks, version: "1" }
security: [{ caller: [] }]
paths:
  /orders/{id}:
    get: { operationId: getOrder, x-roles: [] }
  /admin/orders/{id}:
    get: { operationId: adminGetOrder, x-roles: [admin] }
  /health:
    get: { operationId: health, security: [], x-public-reason: load balancer probe, x-roles: [] }
`,
);

const anonymous = (url: string) => async (method: string, routePath: string) =>
  (await fetch(`${url}${routePath}`, { method, signal: requestTimeout() }))
    .status;
const authed =
  (url: string) => async (method: string, routePath: string, roles: string[]) =>
    (
      await fetch(`${url}${routePath}`, {
        method,
        headers: { "x-user": ALICE, "x-roles": roles.join(",") },
        signal: requestTimeout(),
      })
    ).status;

// --- Express -------------------------------------------------------------------

function expressApp(
  opts: { extraRoute?: boolean; skipRoleCheck?: boolean } = {},
): express.Express {
  const app = express();
  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  // Everything below needs a caller (401 without one).
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.header("x-user")) next();
    else res.status(401).json({ error: "unauthorized" });
  });
  const requireRole =
    (role: string) => (req: Request, res: Response, next: NextFunction) => {
      if (
        opts.skipRoleCheck ||
        (req.header("x-roles") ?? "").split(",").includes(role)
      )
        next();
      else res.status(403).json({ error: "forbidden" });
    };
  app.get("/orders/:id", (req, res) => {
    res.json({ id: req.params.id });
  });
  const admin = express.Router();
  admin.get("/orders/:id", requireRole("admin"), (req, res) => {
    res.json({ id: req.params.id });
  });
  app.use("/admin", admin);
  if (opts.extraRoute)
    app.delete("/orders/:id", (_req, res) => {
      res.status(204).end();
    });
  return app;
}

async function listen(
  app: express.Express,
): Promise<{ url: string; close: () => void }> {
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    close: () => server.close(),
  };
}

void test("Express: routesOfExpress lists routes, mounted routers included", () => {
  assert.deepEqual(routesOfExpress(expressApp()), [
    { method: "GET", path: "/health" },
    { method: "GET", path: "/orders/:id" },
    { method: "GET", path: "/admin/orders/:id" },
  ]);
});

void test("Express: route and role coverage pass on a conforming app", async () => {
  const app = expressApp();
  const { url, close } = await listen(app);
  try {
    await assertRouteCoverage(SPEC, routesOfExpress(app), anonymous(url));
    await assertRoleCoverage(SPEC, routesOfExpress(app), authed(url));
  } finally {
    close();
  }
});

void test("Express: a route missing from the spec and a missing role check fail", async () => {
  const app = expressApp({ extraRoute: true, skipRoleCheck: true });
  const { url, close } = await listen(app);
  try {
    await assert.rejects(
      assertRouteCoverage(SPEC, routesOfExpress(app), anonymous(url)),
      /BE-017: DELETE \/orders\/\{\} is served but is not in/,
    );
    await assert.rejects(
      assertRoleCoverage(SPEC, routesOfExpress(app), authed(url)),
      /BE-019: .*admin.*want 403/,
    );
  } finally {
    close();
  }
});

// --- Fastify -------------------------------------------------------------------

async function fastifyApp(
  opts: { extraRoute?: boolean; skipRoleCheck?: boolean } = {},
) {
  const app = Fastify();
  const routes = collectFastifyRoutes(app);
  app.get("/health", () => ({ ok: true }));
  await app.register((signedIn, _o, done) => {
    // Everything in this plugin needs a caller (401 without one).
    signedIn.addHook(
      "onRequest",
      async (req: FastifyRequest, reply: FastifyReply) => {
        if (!req.headers["x-user"])
          await reply.code(401).send({ error: "unauthorized" });
      },
    );
    signedIn.get<{ Params: { id: string } }>("/orders/:id", (req) => ({
      id: req.params.id,
    }));
    if (opts.extraRoute)
      signedIn.delete("/orders/:id", async (_req, reply) =>
        reply.code(204).send(),
      );
    void signedIn.register(
      (admin, _o2, done2) => {
        admin.addHook(
          "onRequest",
          async (req: FastifyRequest, reply: FastifyReply) => {
            const roles = String(req.headers["x-roles"] ?? "").split(",");
            if (!opts.skipRoleCheck && !roles.includes("admin"))
              await reply.code(403).send({ error: "forbidden" });
          },
        );
        admin.get<{ Params: { id: string } }>("/orders/:id", (req) => ({
          id: req.params.id,
        }));
        done2();
      },
      { prefix: "/admin" },
    );
    done();
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  return {
    app,
    routes,
    url: `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`,
  };
}

void test("Fastify: collectFastifyRoutes lists routes, prefixes included, HEAD left out", async () => {
  const { app, routes } = await fastifyApp();
  try {
    assert.deepEqual(routes(), [
      { method: "GET", path: "/health" },
      { method: "GET", path: "/orders/:id" },
      { method: "GET", path: "/admin/orders/:id" },
    ]);
  } finally {
    await app.close();
  }
});

void test("Fastify: route and role coverage pass on a conforming app", async () => {
  const { app, routes, url } = await fastifyApp();
  try {
    await assertRouteCoverage(SPEC, routes(), anonymous(url));
    await assertRoleCoverage(SPEC, routes(), authed(url));
  } finally {
    await app.close();
  }
});

void test("Fastify: a route missing from the spec and a missing role check fail", async () => {
  const { app, routes, url } = await fastifyApp({
    extraRoute: true,
    skipRoleCheck: true,
  });
  try {
    await assert.rejects(
      assertRouteCoverage(SPEC, routes(), anonymous(url)),
      /BE-017: DELETE \/orders\/\{\} is served but is not in/,
    );
    await assert.rejects(
      assertRoleCoverage(SPEC, routes(), authed(url)),
      /BE-019: .*admin.*want 403/,
    );
  } finally {
    await app.close();
  }
});
