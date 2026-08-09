import pg from "pg";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
});

export type Account = {
  id: string; // AWS account id
  name: string;
  environment: string;
  status: "active" | "pending" | "disabled";
};

export async function listAccounts(): Promise<Account[]> {
  const { rows } = await pool.query(
    "select id, name, environment, status from accounts order by name"
  );
  return rows;
}

export async function getAccount(id: string): Promise<Account | null> {
  const { rows } = await pool.query(
    "select id, name, environment, status from accounts where id = $1",
    [id]
  );
  return rows[0] ?? null;
}

export async function audit(entry: {
  actor: string;
  accountId: string;
  action: string;
  target: string;
  detail?: unknown;
}) {
  await pool.query(
    `insert into audit_log (actor, account_id, action, target, detail)
     values ($1, $2, $3, $4, $5)`,
    [entry.actor, entry.accountId, entry.action, entry.target, JSON.stringify(entry.detail ?? {})]
  );
}
