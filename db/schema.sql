-- AWSDesk schema v0.1 — run once against Neon (postgres database)

create table if not exists accounts (
  id          text primary key,          -- AWS account id, e.g. '482915306714'
  name        text not null,             -- friendly name, e.g. 'parkwise-prod'
  environment text not null default 'development',
  role_arn    text,                      -- optional explicit ARN override
  status      text not null default 'active',  -- active | pending | disabled
  created_at  timestamptz not null default now()
);

-- append-only. no updates, no deletes.
create table if not exists audit_log (
  id         bigserial primary key,
  actor      text not null,
  account_id text not null,
  action     text not null,             -- e.g. 'viewed_topology', 'applied_whitelist'
  target     text not null,             -- resource name/arn
  detail     jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists audit_log_account_idx on audit_log (account_id, created_at desc);

-- generic async job engine (Phase 2+). built now so all writes share one shape.
create table if not exists jobs (
  id          bigserial primary key,
  account_id  text not null references accounts(id),
  capability  text not null,            -- 'whitelist' | 'lambda' | 'ecs-scale' | ...
  spec        jsonb not null,           -- declarative desired state from the form
  plan        jsonb,                    -- computed diff/preview shown to user
  status      text not null default 'draft',
    -- draft -> planned -> approved -> running -> verifying -> done | failed
  error       text,
  created_by  text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists jobs_status_idx on jobs (status, created_at);

-- whitelist capability (Phase 2)
create table if not exists ip_groups (
  id          bigserial primary key,
  name        text not null unique,     -- e.g. 'SCB proxy IPs'
  description text not null default '',
  created_at  timestamptz not null default now()
);

create table if not exists ip_group_entries (
  id         bigserial primary key,
  group_id   bigint not null references ip_groups(id) on delete cascade,
  cidr       text not null,
  label      text not null default '',
  added_by   text not null,
  added_at   timestamptz not null default now(),
  unique (group_id, cidr)
);

create table if not exists whitelist_attachments (
  id             bigserial primary key,
  account_id     text not null references accounts(id),
  api_id         text not null,          -- API Gateway rest api id
  api_name       text not null default '',
  stage          text not null,
  ip_group_ids   bigint[] not null default '{}',
  direct_entries jsonb not null default '[]',  -- [{cidr, label}]
  created_at     timestamptz not null default now(),
  unique (account_id, api_id, stage)
);

create table if not exists policy_versions (
  id              bigserial primary key,
  attachment_id   bigint not null references whitelist_attachments(id),
  rendered_policy jsonb not null,
  applied_by      text not null,
  job_id          bigint references jobs(id),
  applied_at      timestamptz not null default now()
);

-- seed: register the hub account (edit values, run once)
-- insert into accounts (id, name, environment) values ('YOUR_ACCOUNT_ID', 'hub', 'production');
