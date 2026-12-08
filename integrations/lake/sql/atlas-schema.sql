-- Where enriched records land inside ONE tenant's lake. Run inside that tenant's database.
-- {{tenant}} is the tenant slug, {{role}} its login. Both are checked against a strict pattern
-- before they are put here. Safe to run twice.
--
-- The wall has three layers:
--   1. One database per tenant. A tenant's login may connect to its own database and no other.
--   2. Every row carries the tenant slug, and a CHECK pins it to this database's tenant, so a row
--      tagged for someone else cannot be stored here even by mistake.
--   3. The tenant login may read and add. It may not change or delete: a loaded record is never
--      silently overwritten. A changed record is a new version beside the old one.

create schema if not exists atlas;

create table if not exists atlas.tenant (
  one        boolean     primary key default true check (one),
  tenant     text        not null check (tenant = '{{tenant}}'),
  created_at timestamptz not null default now()
);
insert into atlas.tenant (tenant) values ('{{tenant}}') on conflict (one) do nothing;

create table if not exists atlas.estate_records (
  record_id      text        not null,
  content_sha256 text        not null,
  tenant         text        not null check (tenant = '{{tenant}}'),
  bbl            text,
  address        text,
  record         jsonb       not null,
  flags          jsonb       not null default '[]'::jsonb,
  loaded_at      timestamptz not null default now(),
  primary key (record_id, content_sha256),
  check (record ->> 'tenant' = '{{tenant}}')
);

create or replace view atlas.estate_current as
  select distinct on (record_id) *
    from atlas.estate_records
   order by record_id, loaded_at desc;

create table if not exists atlas.load_log (
  id           bigserial   primary key,
  tenant       text        not null check (tenant = '{{tenant}}'),
  file_sha256  text        not null,
  rows_in      integer     not null,
  rows_new     integer     not null,
  rows_refused integer     not null,
  loaded_at    timestamptz not null default now()
);

revoke all on schema atlas from public;
revoke all on all tables in schema atlas from public;

grant usage on schema atlas to {{role}};
grant select on atlas.tenant, atlas.estate_current to {{role}};
grant select, insert on atlas.estate_records, atlas.load_log to {{role}};
grant usage, select on sequence atlas.load_log_id_seq to {{role}};
