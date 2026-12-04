-- 0029-served-content
-- base: 323363b
-- redeploy: fabrik-upgrade, fabrik-apps
-- fabrik keeps the signed content bundle, the card pages and guides fabrik update sends, in
-- fabrik_private.served_content, one row for each bundle, by its serial. fabrik-upgrade saves a bundle for an
-- administrator once its signature holds and its serial is above every stored one, and fabrik-apps serves the highest.
-- Only the postgres login reads or writes it, so a release that changes only a card page or a guide needs no deploy.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
create table if not exists fabrik_private.served_content (
 serial int primary key check (serial > 0),
 body text not null,
 signature text not null,
 saved_at timestamptz not null default now()
);
reset role;
revoke all on fabrik_private.served_content from public, anon, authenticated, service_role;

insert into fabrik_private.schema_upgrade(id) values ('0029-served-content') on conflict (id) do nothing;
