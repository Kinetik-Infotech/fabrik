-- 0056-remove-slack-approvals
-- base: 6e3cf27
-- redeploy: fabrik-apps, slack-events

drop function if exists fabrik_private.slack_approval_ask(text, jsonb, text);
drop function if exists fabrik_private.slack_approval_sent(uuid, text, text);
drop function if exists fabrik_private.slack_approval_decide(uuid, text, text, text);
drop function if exists fabrik_private.slack_approval_status(uuid, uuid);
set role fabrik_owner;
drop table if exists fabrik_private.slack_approval;
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0056-remove-slack-approvals') on conflict (id) do nothing;
