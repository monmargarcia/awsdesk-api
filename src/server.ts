import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import crypto from "node:crypto";
import resourceRoutes from "./routes/resources.js";
import topologyRoutes from "./routes/topology.js";
import logRoutes from "./routes/logs.js";

const app = Fastify({ logger: true });

await app.register(cors, {
  origin: process.env.WEB_ORIGIN ?? true,
  credentials: true,
});
await app.register(cookie, { secret: process.env.COOKIE_SECRET ?? "dev-only" });

// ── auth: single-user cookie session (same pattern as the SCB dashboard) ──
const SESSION_COOKIE = "awsdesk_session";
const sessions = new Set<string>(); // fine for single user; move to db later

app.post<{ Body: { username?: string; password?: string } }>(
  "/api/v1/auth/login",
  async (req, reply) => {
    const { username, password } = req.body ?? {};
    if (
      username === process.env.DASHBOARD_USERNAME &&
      password === process.env.DASHBOARD_PASSWORD &&
      username && password
    ) {
      const token = crypto.randomBytes(32).toString("hex");
      sessions.add(token);
      reply.setCookie(SESSION_COOKIE, token, {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        maxAge: 60 * 60 * 8,
      });
      return { ok: true };
    }
    return reply.code(401).send({ error: "invalid_credentials" });
  }
);

app.get("/health", async () => ({ ok: true }));

// everything under /api/v1 except login requires the session
app.addHook("onRequest", async (req, reply) => {
  if (!req.url.startsWith("/api/v1") || req.url.startsWith("/api/v1/auth/")) return;
  const token = req.cookies[SESSION_COOKIE];
  if (!token || !sessions.has(token)) {
    return reply.code(401).send({ error: "unauthorized" });
  }
});

await app.register(resourceRoutes);
await app.register(topologyRoutes);
await app.register(logRoutes);

const port = Number(process.env.PORT ?? 3000);
app.listen({ port, host: "0.0.0.0" });
