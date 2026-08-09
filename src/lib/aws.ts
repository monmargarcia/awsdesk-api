/**
 * Single gateway for ALL AWS access.
 * Every route gets clients through getClient() — never construct SDK clients elsewhere.
 * This is where cross-account AssumeRole, credential caching, and (later)
 * per-capability write roles live.
 */
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { ECSClient } from "@aws-sdk/client-ecs";
import { RDSClient } from "@aws-sdk/client-rds";
import { EC2Client } from "@aws-sdk/client-ec2";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

const REGION = process.env.AWS_REGION ?? "ap-southeast-1";
const READ_ROLE_NAME = process.env.AWSDESK_READ_ROLE ?? "AWSDeskReadOnlyRole";
const EXTERNAL_ID = process.env.AWSDESK_EXTERNAL_ID ?? "";
const HUB_ACCOUNT_ID = process.env.AWSDESK_HUB_ACCOUNT_ID ?? "";

// sts client uses the hub credentials from env (platform-svc IAM user)
const sts = new STSClient({ region: REGION });

type Creds = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
};

const credCache = new Map<string, Creds>();

async function credsFor(accountId: string): Promise<Creds | undefined> {
  // Hub account: use ambient env credentials directly.
  if (!accountId || accountId === HUB_ACCOUNT_ID) return undefined;

  const cached = credCache.get(accountId);
  if (cached && cached.expiration.getTime() - Date.now() > 60_000) return cached;

  const out = await sts.send(
    new AssumeRoleCommand({
      RoleArn: `arn:aws:iam::${accountId}:role/${READ_ROLE_NAME}`,
      RoleSessionName: `awsdesk-read-${Date.now()}`,
      ExternalId: EXTERNAL_ID || undefined,
      DurationSeconds: 900, // 15 min — short-lived on purpose
    })
  );
  const c = out.Credentials!;
  const creds: Creds = {
    accessKeyId: c.AccessKeyId!,
    secretAccessKey: c.SecretAccessKey!,
    sessionToken: c.SessionToken!,
    expiration: c.Expiration!,
  };
  credCache.set(accountId, creds);
  return creds;
}

const clientCtors = {
  ecs: ECSClient,
  rds: RDSClient,
  ec2: EC2Client,
  cloudwatch: CloudWatchClient,
  logs: CloudWatchLogsClient,
  secrets: SecretsManagerClient,
} as const;

type ServiceName = keyof typeof clientCtors;
type ClientOf<S extends ServiceName> = InstanceType<(typeof clientCtors)[S]>;

export async function getClient<S extends ServiceName>(
  accountId: string,
  service: S
): Promise<ClientOf<S>> {
  const credentials = await credsFor(accountId);
  const Ctor = clientCtors[service];
  return new Ctor({
    region: REGION,
    ...(credentials ? { credentials } : {}),
  }) as ClientOf<S>;
}
