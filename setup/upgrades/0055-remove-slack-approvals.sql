-- 0055-remove-slack-approvals
-- base: cc6ce1d
-- redeploy: fabrik-apps, slack-events
-- Approvals sent to Slack are removed. Asking the agent in Slack stays. This drops the four functions upgrade 0054 added
-- and the table of approvals sent to Slack. An approval already given in Slack stays in fabrik's own approvals. Safe to
-- run twice. Run as the postgres login.

drop function if exists fabrik_private.slack_approval_ask(text, jsonb, text);
drop function if exists fabrik_private.slack_approval_sent(uuid, text, text);
drop function if exists fabrik_private.slack_approval_decide(uuid, text, text, text);
drop function if exists fabrik_private.slack_approval_status(uuid, uuid);
set role fabrik_owner;
drop table if exists fabrik_private.slack_approval;
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0055-remove-slack-approvals') on conflict (id) do nothing;
