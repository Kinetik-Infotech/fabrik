alter role authenticator set pgrst.db_schemas = 'public, graphql_public, fabrik';
notify pgrst, 'reload config';
select rolconfig from pg_roles where rolname = 'authenticator';
