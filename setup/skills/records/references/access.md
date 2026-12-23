# fabrik records: access

This part of the `records` skill covers private scopes, access templates, shared logins and adding a person. The skill's `SKILL.md` gives the tools, the mode and where every other section is.

## 20. Private scopes

A scope can be private. It belongs to its **owner**, the person an administrator made it for. Only a person who is an administrator adds a scope, private or not. Only the owner, and the people and agents the owner grants, read or change anything in it. A scope is private from when it is made, and stays private.

An administrator sees each private scope's name and its owner. Its records, files, search hits and audit events reach its owner and the people they grant.

- The owner holds a full grant in it from when it is made.
- The owner gives and ends every grant in it. The owner approves each change and each deletion in it that needs an approval, in place of an administrator.
- The owner renames it, and deletes it when it is empty. The owner moves records between it and another private scope they own. A move between it and a scope that is not private needs an owner who is also an administrator.
- The owner hands it to another person, who holds read in the whole scope first. Each grant the old owner gave there then ends, their own among them. The new owner holds a full grant, and gives the others again.
- A private scope whose owner leaves without handing it on stays closed for good.
- A Supabase organisation owner, or anyone with the database password, can still read the database itself.
- The codes `general`, `routines`, `reference` and `plugins`, and any code starting `plugins_` or `sessions_`, are kept for fabrik's own scopes, and none is private.

- **Responsible:** the person who is an administrator, for making it; the owner, for everything after.
- **Person:** asks an administrator for a private scope, naming it, a short code for it and what it holds.
- **Agent:**
  1. Working for a person who is not an administrator, says that an administrator adds the scope, and what to ask them for. Working for an administrator, asks for the owner, the name, a code, the description and the reason. Shows the person the scope, its owner, and that it is private, and waits for their agreement. Calls `fabrik_add_scope` with `p_private` true and `p_owner` naming the owner. The answer names the scope, its owner, and the owner's grant as `owner_grant_id`.
  2. To grant someone in it, finds the person, or an agent of the owner's own, with `fabrik_find_actors`, by words of their name. When more than one fits, asks which one. Shows the person the grant in plain words, and waits for their agreement. Calls `fabrik_grant_permission` with a new UUID as `p_issuance_request_id`. Ends a grant with `fabrik_revoke_authorisation`, after the person agrees. `fabrik_get_authorisations` with no person named lists the owner's own grants and every grant in their private scopes. With a person named, it lists that person's grants there.
  3. To approve a change or a deletion in it, works as section 5 or section 7 describes, with the owner in place of the administrator.
  4. To hand it on, shows the person who will own it, and that each grant they gave there ends, their own among them. Waits for their agreement, and calls `fabrik_hand_on_scope` with the reason. The answer names the old and new owner.
- **Evidence:** each answer. The audit log, section 8, lists a handing on as `scope_handed_on`.

`list_scopes` gives each scope's `is_private`, `owner_actor_id` and `owner_name`, in section 1's call too. An administrator sees each private scope with its name and owner, and a null `description`.

**AI guided:** the agent shows the person each change before it is made, and waits for their approval.

## 21. Access templates

An **access template** is a named set of grants, which fabrik holds. Each of its grants names a scope by its code, its record kinds, its actions and whether it is limited to the person's own records. fabrik starts with three. `administrator` is the client's administrator, with administrator authority and no grant. `basic` is a member of staff. `kinetik` is for the staff who keep fabrik, and the one template that changes the `plugins` scope's files.

- Every signed-in actor reads the templates.
- Only a person who is an administrator gives a person a template, or changes one. Each change gives a reason, and the audit log, section 8, lists it as `access_template_changed`.
- A template names shared scopes only, never a private or sessions scope.
- In the SQL Editor, `bootstrap.sql` step 3f gives a person a template in one statement.

- **Responsible:** the person who is an administrator.
- **Person:** reads the templates, asks for a person to be given one, and asks for one to be changed or added.
- **Business analyst agent:**
  1. Calls `fabrik_get_access_templates`, and shows each template's grants in plain words. It names each scope, what the person may do there, and any limit to their own records.
  2. To give a person a template, shows the person and the template's grants, and waits for their agreement. Calls `fabrik_apply_access_template` with the person's actor id as `p_person` and the template's code as `p_template`. The answer lists each grant it `issued`, and `already_held` counts those the person held. A second call issues nothing more.
  3. To change a template, shows the old and new grants side by side, and waits for the person's agreement. Calls `fabrik_save_access_template` with the reason. The answer gives the `old` and `new` template.
- **Evidence:** each answer, and the `access_template_changed` entry in `fabrik_get_audit`.

**AI guided:** the agent shows the person each change before it is made, and waits for their approval.

## 22. Shared logins

A **shared login** is a username and password that the business's staff share for an outside portal. fabrik keeps each one in a scope, with its service, web address, username and notes. fabrik keeps its password, and the password before the last change, in Vault, Supabase's encrypted store for secrets. It needs fabrik's upgrade 0019.

- A person whose grant in the login's scope holds `read` lists and opens it. A grant limited to the person's own records, or to one record, opens none. An agent or an application opens none.
- A person who is an administrator adds a login, changes it and removes it. fabrik keeps a login in a scope that is enabled and not private.
- `fabrik_find_logins` lists the logins the person opens, with no password. `p_search` keeps those whose service, username or web address holds it.
- The Data API refuses `fabrik_open_login` and `fabrik_save_login` to every sign-in, the person's own included. The fabrik-apps function calls them as the person, over its own database connection, for the Login card alone.
- A change of password keeps the one before it as the previous password, and deletes the one before that.
- The audit log, section 8, lists `login_added`, `login_changed`, `login_removed` and `login_opened`, with no password.
- A scope that holds a login is not deleted. The refusal names each login, and an administrator removes them first.

The connector's `show_logins` shows the Login card:

- **Opening a login:** the person picks a login. The card shows its username, and its password hidden, with Show and Copy. It shows the previous password the same way.
- **Adding a login:** an administrator presses Add login, picks the scope, and types the service, web address, username, notes and password. Save keeps it.
- **Changing a password:** an administrator opens the login, presses Change password, types or generates the new one, and saves it.
- **Generating a password:** Generate fills the password field with a random password, 24 characters long. Length sets 12 to 64 characters. Turn Symbols off for a portal that refuses them.
- **Removing a login:** an administrator opens the login, presses Remove and confirms. fabrik deletes the login and both its passwords.

- **Responsible:** the person.
- **Person:** opens, adds, changes and removes logins on the Login card, and types a password there alone.
- **Agent:** calls `show_logins`, and ends the turn. It never reads, types, passes on or repeats a password. When a person asks for one, it shows the Login card. It reads a login's service, web address and username with `fabrik_find_logins`. The fabrik plugin's login guard refuses every agent and session these calls:
  - `run_function`, or the plugin's `rpc`, of `fabrik_open_login` or `fabrik_save_login`;
  - the Login card's `login_open`, `login_save` and `login_remove`, and `card_call` of any of them;
  - any other tool, a Bash or PowerShell command and an Agent prompt that name `fabrik_open_login`, `fabrik_save_login`, `login_open`, `login_save`, `decrypted_secret` or Vault's secrets.

  The connector's `run_function` refuses `fabrik_open_login` and `fabrik_save_login` in every session, before it calls fabrik. In a Claude Code session, the plugin's `rpc` refuses them too.
- **Evidence:** the audit log's entries for the login.

## 23. Adding a person

An administrator adds another person to fabrik in one step, on the Add person card, which the connector's `show_add_person` shows. It needs fabrik's upgrade 0024.

- When the administrator presses Add, fabrik makes the person's Supabase Auth user with the first password typed or generated on the card. It then makes their actor, with the administrator as its approver, and gives them the access template's grants.
- Access is `staff`, which is fabrik's `restricted` authority class, or `administrator`. Staff get the grants of the template named, and none without one. An administrator gets no template.
- Adding the same email again makes no second actor. fabrik gives the template's missing grants only. The first password is replaced only while the person has never signed in.
- A Supabase sign-in for the email that no one in fabrik has is used only while it has never signed in, and fabrik replaces its password. One that has signed in is refused, since someone else may have made it. The administrator checks who made it, and deletes it in the Supabase dashboard to go on.
- A person who isn't an administrator is refused before Supabase Auth is called. An administrator whose sign-in setting asks for a code signs in with one first.
- `fabrik_private.add_person` makes the actor. The Data API refuses it to every sign-in: the fabrik-apps function calls it over its own database connection, for the card alone.

- **Responsible:** the person who is an administrator.
- **Person:** asks to add someone, giving their name, email and access, and for staff the template. On the card, types or generates the first password and presses Add. Sends the person the card's message, and gives them the first password apart from it, by phone or in person.
- **Agent:**
  1. Asks for any of the name, email and access the person didn't give. For staff with no template named, calls `fabrik_get_access_templates`, shows each template's grants in plain words, and asks which one. It never invents a template.
  2. Calls `show_add_person` with `name`, `email`, `access` and, for staff, `template`. It passes no password, and never asks for one.
  3. Gives the message from the result (`message`) in a code block, for the administrator to send by email or chat. It asks the person to install the Claude desktop app, open its Code tab, and paste one prompt, the same on every computer. The prompt holds their setup values, and has Claude follow the fabrik plugin's `fabrik:join` skill. Says the first password goes to the person apart from it. Ends the turn with no question. Pressing Add on the card is the administrator's approval.
- **Evidence:** the card's answer, which names the person and the grants the template gave them.
