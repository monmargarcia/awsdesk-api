import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import type { IncomingMessage, ServerResponse } from "node:http";
import resourceRoutes from "./routes/resources.js";
import topologyRoutes from "./routes/topology.js";
import logRoutes from "./routes/logs.js";

const app = Fastify({ logger: true });

await app.register(cors, {
  origin: process.env.WEB_ORIGIN ?? true,
  credentials: true,
});
await app.register(cookie, { secret: process.env.COOKIE_SECRET ?? "dev-only" });

// ── auth: single-user session as a signed, stateless cookie ──
// No server-side session store — the cookie itself is the proof of auth (HMAC-signed
// with COOKIE_SECRET). This is required on Vercel: serverless invocations don't share
// memory, so an in-memory session set would silently drop sessions between requests.
const SESSION_COOKIE = "awsdesk_session";
const SESSION_MAX_AGE_SEC = 60 * 60 * 8;

function issueSession(reply: import("fastify").FastifyReply, username: string) {
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: Date.now() + SESSION_MAX_AGE_SEC * 1000 })
  ).toString("base64url");
  reply.setCookie(SESSION_COOKIE, payload, {
    signed: true,
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SEC,
  });
}

function hasValidSession(req: import("fastify").FastifyRequest): boolean {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return false;
  const unsigned = req.unsignCookie(raw);
  if (!unsigned.valid || !unsigned.value) return false;
  try {
    const { u, exp } = JSON.parse(Buffer.from(unsigned.value, "base64url").toString());
    return u === process.env.DASHBOARD_USERNAME && typeof exp === "number" && exp > Date.now();
  } catch {
    return false;
  }
}

app.post<{ Body: { username?: string; password?: string } }>(
  "/api/v1/auth/login",
  async (req, reply) => {
    const { username, password } = req.body ?? {};
    if (
      username === process.env.DASHBOARD_USERNAME &&
      password === process.env.DASHBOARD_PASSWORD &&
      username && password
    ) {
      issueSession(reply, username);
      return { ok: true };
    }
    return reply.code(401).send({ error: "invalid_credentials" });
  }
);

app.get("/health", async () => ({ ok: true }));

// everything under /api/v1 except login requires the session
app.addHook("onRequest", async (req, reply) => {
  if (!req.url.startsWith("/api/v1") || req.url.startsWith("/api/v1/auth/")) return;
  if (!hasValidSession(req)) {
    return reply.code(401).send({ error: "unauthorized" });
  }
});

await app.register(resourceRoutes);
await app.register(topologyRoutes);
await app.register(logRoutes);

// Local dev (tsx watch) listens directly; on Vercel the exported handler below is used instead.
if (!process.env.VERCEL) {
  const port = Number(process.env.PORT ?? 3000);
  app.listen({ port, host: "0.0.0.0" });
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  await app.ready();
  app.server.emit("request", req, res);
}
