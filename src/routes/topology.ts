import type { FastifyInstance } from "fastify";
import {
  DescribeVpcsCommand,
  DescribeSubnetsCommand,
  DescribeRouteTablesCommand,
  DescribeNatGatewaysCommand,
  DescribeInternetGatewaysCommand,
  DescribeNetworkInterfacesCommand,
} from "@aws-sdk/client-ec2";
import { getClient } from "../lib/aws.js";

/**
 * Graph model:
 *  nodes: { id, type: vpc|subnet|igw|natgw|eni-resource, parentId, label, meta }
 *  A subnet is "public" if its route table routes 0.0.0.0/0 to an IGW.
 */
export default async function topologyRoutes(app: FastifyInstance) {
  app.get<{ Params: { accountId: string } }>(
    "/api/v1/accounts/:accountId/topology",
    async (req) => {
      const ec2 = await getClient(req.params.accountId, "ec2");

      const [vpcs, subnets, routeTables, natgws, igws, enis] = await Promise.all([
        ec2.send(new DescribeVpcsCommand({})),
        ec2.send(new DescribeSubnetsCommand({})),
        ec2.send(new DescribeRouteTablesCommand({})),
        ec2.send(new DescribeNatGatewaysCommand({})),
        ec2.send(new DescribeInternetGatewaysCommand({})),
        ec2.send(new DescribeNetworkInterfacesCommand({ MaxResults: 200 })),
      ]);

      // subnet -> route table (explicit association, else VPC main table)
      const rtBySubnet = new Map<string, (typeof routeTables.RouteTables)[0]>();
      const mainRtByVpc = new Map<string, (typeof routeTables.RouteTables)[0]>();
      for (const rt of routeTables.RouteTables ?? []) {
        for (const assoc of rt.Associations ?? []) {
          if (assoc.Main && rt.VpcId) mainRtByVpc.set(rt.VpcId, rt);
          if (assoc.SubnetId) rtBySubnet.set(assoc.SubnetId, rt);
        }
      }
      const isPublic = (subnetId: string, vpcId: string) => {
        const rt = rtBySubnet.get(subnetId) ?? mainRtByVpc.get(vpcId);
        return (rt?.Routes ?? []).some(
          (r) => r.DestinationCidrBlock === "0.0.0.0/0" && r.GatewayId?.startsWith("igw-")
        );
      };

      const nameTag = (tags?: { Key?: string; Value?: string }[]) =>
        tags?.find((t) => t.Key === "Name")?.Value;

      const nodes: unknown[] = [];

      for (const vpc of vpcs.Vpcs ?? []) {
        nodes.push({
          id: vpc.VpcId,
          type: "vpc",
          parentId: null,
          label: nameTag(vpc.Tags) ?? vpc.VpcId,
          meta: { cidr: vpc.CidrBlock },
        });
      }
      for (const igw of igws.InternetGateways ?? []) {
        const vpcId = igw.Attachments?.[0]?.VpcId;
        if (vpcId)
          nodes.push({ id: igw.InternetGatewayId, type: "igw", parentId: vpcId, label: "Internet gateway", meta: {} });
      }
      for (const s of subnets.Subnets ?? []) {
        nodes.push({
          id: s.SubnetId,
          type: "subnet",
          parentId: s.VpcId,
          label: nameTag(s.Tags) ?? s.SubnetId,
          meta: {
            cidr: s.CidrBlock,
            az: s.AvailabilityZone,
            visibility: isPublic(s.SubnetId!, s.VpcId!) ? "public" : "private",
          },
        });
      }
      for (const n of natgws.NatGateways ?? []) {
        nodes.push({
          id: n.NatGatewayId,
          type: "natgw",
          parentId: n.SubnetId,
          label: "NAT gateway",
          meta: { privateIp: n.NatGatewayAddresses?.[0]?.PrivateIp },
        });
      }
      // ENIs tell us what actually lives in each subnet (ECS tasks, RDS, ALB, Lambda)
      for (const eni of enis.NetworkInterfaces ?? []) {
        if (!eni.SubnetId) continue;
        const desc = eni.Description ?? "";
        const kind = desc.includes("ELB") ? "alb"
          : desc.startsWith("arn:aws:ecs") || desc.includes("ecs") ? "ecs"
          : desc.includes("RDS") ? "rds"
          : desc.includes("Lambda") ? "lambda"
          : eni.Attachment?.InstanceId ? "ec2"
          : null;
        if (!kind) continue;
        nodes.push({
          id: eni.NetworkInterfaceId,
          type: kind,
          parentId: eni.SubnetId,
          label: `${kind.toUpperCase()} · ${eni.PrivateIpAddress}`,
          meta: { privateIp: eni.PrivateIpAddress, description: desc, sgs: eni.Groups?.map((g) => g.GroupId) },
        });
      }

      return { nodes, fetchedAt: new Date().toISOString() };
    }
  );
}
