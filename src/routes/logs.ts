import type { FastifyInstance } from "fastify";
import {
  DescribeLogGroupsCommand,
  StartLiveTailCommand,
  StartQueryCommand,
  GetQueryResultsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { getClient } from "../lib/aws.js";
import { getAccount } from "../lib/db.js";

const LEVELS = ["DEBUG", "INFO", "WARN", "ERROR"] as const;
const PINO_LEVEL_BY_NUM: Record<number, (typeof LEVELS)[number]> = {
  20: "DEBUG",
  30: "INFO",
  40: "WARN",
  50: "ERROR",
};

function parseLogLine(raw: string): { level: string; message: string; requestId: string | null } {
  try {
    const j = JSON.parse(raw);
    const level =
      (typeof j.level === "number" ? PINO_LEVEL_BY_NUM[j.level] : undefined) ??
      (typeof j.level === "string" ? j.level.toUpperCase() : undefined) ??
      (typeof j.severity === "string" ? j.severity.toUpperCase() : undefined) ??
      "INFO";
    return {
      level: LEVELS.includes(level as any) ? level : "INFO",
      message: j.msg ?? j.message ?? raw,
      requestId: j.requestId ?? j.reqId ?? j["request-id"] ?? null,
    };
  } catch {
    const m = raw.match(/\b(DEBUG|INFO|WARN|WARNING|ERROR)\b/i);
    const level = m ? m[1].toUpperCase().replace("WARNING", "WARN") : "INFO";
    const reqIdMatch = raw.match(/request[_-]?id[":=\s]+([a-zA-Z0-9-]+)/i);
    return { level, message: raw, requestId: reqIdMatch?.[1] ?? null };
  }
}

export default async function logRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (req, reply) => {
    const { accountId } = req.params as { accountId?: string };
    if (!accountId) return;
    const acct = await getAccount(accountId);
    if (!acct || acct.status !== "active") {
      return reply.code(404).send({ error: "account_not_onboarded" });
    }
  });

  app.get<{ Params: { accountId: string } }>(
    "/api/v1/accounts/:accountId/logs/groups",
    async (req) => {
      const logs = await getClient(req.params.accountId, "logs");
      const out = await logs.send(new DescribeLogGroupsCommand({ limit: 50 }));
      return {
        groups: (out.logGroups ?? []).map((g) => ({
          name: g.logGroupName,
          storedBytes: g.storedBytes ?? 0,
          retentionDays: g.retentionInDays ?? null,
        })),
      };
    }
  );

  app.get<{ Params: { accountId: string }; Querystring: { logGroupName: string; filter?: string } }>(
    "/api/v1/accounts/:accountId/logs/tail",
    async (req, reply) => {
      const { accountId } = req.params;
      const { logGroupName, filter } = req.query;
      if (!logGroupName) return reply.code(400).send({ error: "logGroupName required" });

      const logs = await getClient(accountId, "logs");
      const desc = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: logGroupName, limit: 1 }));
      const rawArn = desc.logGroups?.find((g) => g.logGroupName === logGroupName)?.arn;
      if (!rawArn) return reply.code(404).send({ error: "log_group_not_found" });
      const arn = rawArn.replace(/:\*$/, "");

      const session = await logs.send(
        new StartLiveTailCommand({
          logGroupIdentifiers: [arn],
          logEventFilterPattern: filter || undefined,
        })
      );

      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      reply.raw.write(":connected\n\n"); // force an immediate flush so EventSource opens without waiting for the first real event

      let closed = false;
      req.raw.on("close", () => { closed = true; });

      try {
        for await (const event of session.responseStream ?? []) {
          if (closed) break;
          if (event.sessionUpdate) {
            for (const r of event.sessionUpdate.sessionResults ?? []) {
              const parsed = parseLogLine(r.message ?? "");
              reply.raw.write(
                `data: ${JSON.stringify({
                  timestamp: r.timestamp ? new Date(r.timestamp).toISOString() : new Date().toISOString(),
                  level: parsed.level,
                  message: parsed.message,
                  requestId: parsed.requestId,
                })}\n\n`
              );
            }
          }
        }
      } catch (err) {
        if (!closed) reply.raw.write(`event: error\ndata: ${JSON.stringify({ error: String(err) })}\n\n`);
      } finally {
        reply.raw.end();
      }
    }
  );

  app.post<{
    Params: { accountId: string };
    Body: { logGroupName: string; startTime: number; endTime: number; search?: string; level?: string };
  }>("/api/v1/accounts/:accountId/logs/query", async (req, reply) => {
    const { accountId } = req.params;
    const { logGroupName, startTime, endTime, search, level } = req.body ?? ({} as any);
    if (!logGroupName || !startTime || !endTime) {
      return reply.code(400).send({ error: "logGroupName, startTime, endTime required" });
    }

    const clauses = ["fields @timestamp, @message, @requestId"];
    if (level && level !== "ALL") clauses.push(`filter @message like /${level}/`);
    if (search) clauses.push(`filter @message like /${search.replace(/[/\\]/g, "")}/`);
    clauses.push("sort @timestamp desc", "limit 200");
    const queryString = clauses.join(" | ");

    const logs = await getClient(accountId, "logs");
    const { queryId } = await logs.send(
      new StartQueryCommand({
        logGroupName,
        startTime: Math.floor(startTime / 1000),
        endTime: Math.floor(endTime / 1000),
        queryString,
      })
    );

    let result;
    for (let i = 0; i < 30; i++) {
      result = await logs.send(new GetQueryResultsCommand({ queryId }));
      if (result.status === "Complete" || result.status === "Failed" || result.status === "Cancelled") break;
      await new Promise((r) => setTimeout(r, 500));
    }

    const rows = (result?.results ?? []).map((fields) => {
      const get = (name: string) => fields.find((f) => f.field === name)?.value ?? "";
      const parsed = parseLogLine(get("@message"));
      return {
        timestamp: get("@timestamp"),
        level: parsed.level,
        message: parsed.message,
        requestId: get("@requestId") || parsed.requestId,
      };
    });

    return { rows, status: result?.status ?? "Unknown" };
  });

  app.get<{
    Params: { accountId: string };
    Querystring: { logGroupName: string; hours?: string; startTime?: string; endTime?: string };
  }>("/api/v1/accounts/:accountId/logs/metrics", async (req, reply) => {
    const { accountId } = req.params;
    const { logGroupName } = req.query;
    if (!logGroupName) return reply.code(400).send({ error: "logGroupName required" });

    const endTime = req.query.endTime ? Number(req.query.endTime) : Date.now();
    const startTime = req.query.startTime
      ? Number(req.query.startTime)
      : endTime - Number(req.query.hours ?? 3) * 3600_000;
    const hours = (endTime - startTime) / 3600_000;
    const binMinutes = hours <= 3 ? 5 : hours <= 24 ? 30 : 60;

    const logs = await getClient(accountId, "logs");
    const runBinned = async (filterClause: string) => {
      const { queryId } = await logs.send(
        new StartQueryCommand({
          logGroupName,
          startTime: Math.floor(startTime / 1000),
          endTime: Math.floor(endTime / 1000),
          queryString: `${filterClause} | stats count(*) as n by bin(${binMinutes}m)`,
        })
      );
      let result;
      for (let i = 0; i < 30; i++) {
        result = await logs.send(new GetQueryResultsCommand({ queryId }));
        if (result.status === "Complete" || result.status === "Failed" || result.status === "Cancelled") break;
        await new Promise((r) => setTimeout(r, 500));
      }
      const points = new Map<string, number>();
      for (const fields of result?.results ?? []) {
        const bin = fields.find((f) => f.field === "bin(" + binMinutes + "m)")?.value;
        const n = fields.find((f) => f.field === "n")?.value;
        if (bin) points.set(bin, Number(n ?? 0));
      }
      return points;
    };

    const [volume, errors] = await Promise.all([
      runBinned("fields @timestamp"),
      runBinned("filter @message like /(?i)(error|exception|fatal)/"),
    ]);

    const bins = new Set([...volume.keys(), ...errors.keys()]);
    const series = [...bins].sort().map((t) => ({
      t,
      volume: volume.get(t) ?? 0,
      errors: errors.get(t) ?? 0,
    }));

    return { series, binMinutes };
  });
}
