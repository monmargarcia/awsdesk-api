import type { FastifyInstance } from "fastify";
import { ListClustersCommand, DescribeClustersCommand, ListServicesCommand, DescribeServicesCommand } from "@aws-sdk/client-ecs";
import { DescribeDBInstancesCommand } from "@aws-sdk/client-rds";
import { DescribeAlarmsCommand } from "@aws-sdk/client-cloudwatch";
import { ListSecretsCommand } from "@aws-sdk/client-secrets-manager";
import { getClient } from "../lib/aws.js";
import { listAccounts, getAccount } from "../lib/db.js";

export default async function resourceRoutes(app: FastifyInstance) {
  app.get("/api/v1/accounts", async () => {
    return { accounts: await listAccounts() };
  });

  // every resource route is scoped by account
  app.addHook("preHandler", async (req, reply) => {
    const { accountId } = req.params as { accountId?: string };
    if (!accountId) return;
    const acct = await getAccount(accountId);
    if (!acct || acct.status !== "active") {
      return reply.code(404).send({ error: "account_not_onboarded" });
    }
  });

  app.get<{ Params: { accountId: string } }>(
    "/api/v1/accounts/:accountId/ecs/services",
    async (req) => {
      const ecs = await getClient(req.params.accountId, "ecs");
      const { clusterArns = [] } = await ecs.send(new ListClustersCommand({}));
      if (clusterArns.length === 0) return { services: [] };

      const services: unknown[] = [];
      for (const cluster of clusterArns) {
        const { serviceArns = [] } = await ecs.send(
          new ListServicesCommand({ cluster })
        );
        if (serviceArns.length === 0) continue;
        const desc = await ecs.send(
          new DescribeServicesCommand({ cluster, services: serviceArns })
        );
        for (const s of desc.services ?? []) {
          services.push({
            name: s.serviceName,
            cluster: cluster.split("/").pop(),
            status: s.status,
            running: s.runningCount,
            desired: s.desiredCount,
            pending: s.pendingCount,
            launchType: s.launchType,
          });
        }
      }
      return { services };
    }
  );

  app.get<{ Params: { accountId: string } }>(
    "/api/v1/accounts/:accountId/rds/instances",
    async (req) => {
      const rds = await getClient(req.params.accountId, "rds");
      const out = await rds.send(new DescribeDBInstancesCommand({}));
      return {
        instances: (out.DBInstances ?? []).map((d) => ({
          name: d.DBInstanceIdentifier,
          engine: `${d.Engine} ${d.EngineVersion}`,
          class: d.DBInstanceClass,
          status: d.DBInstanceStatus,
          storageGb: d.AllocatedStorage,
          multiAz: d.MultiAZ,
          endpoint: d.Endpoint?.Address,
          subnetGroup: d.DBSubnetGroup?.DBSubnetGroupName,
          vpcId: d.DBSubnetGroup?.VpcId,
        })),
      };
    }
  );

  app.get<{ Params: { accountId: string } }>(
    "/api/v1/accounts/:accountId/cloudwatch/alarms",
    async (req) => {
      const cw = await getClient(req.params.accountId, "cloudwatch");
      const out = await cw.send(new DescribeAlarmsCommand({ MaxRecords: 100 }));
      return {
        alarms: (out.MetricAlarms ?? []).map((a) => ({
          name: a.AlarmName,
          state: a.StateValue,
          metric: a.MetricName,
          namespace: a.Namespace,
          reason: a.StateReason,
          updatedAt: a.StateUpdatedTimestamp,
        })),
      };
    }
  );

  app.get<{ Params: { accountId: string } }>(
    "/api/v1/accounts/:accountId/secrets",
    async (req) => {
      const sm = await getClient(req.params.accountId, "secrets");
      const out = await sm.send(new ListSecretsCommand({ MaxResults: 100 }));
      // names + metadata only. GetSecretValue is not granted to the role — by design.
      return {
        secrets: (out.SecretList ?? []).map((s) => ({
          name: s.Name,
          description: s.Description,
          lastRotated: s.LastRotatedDate ?? null,
          lastAccessed: s.LastAccessedDate ?? null,
        })),
      };
    }
  );
}
