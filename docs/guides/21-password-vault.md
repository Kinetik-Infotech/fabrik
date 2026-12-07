<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Your password vault

<!-- Also called: vault; passwords; password manager; shared logins; login card; api keys; passphrase; recovery key -->


fabrik keeps the logins your team shares, and logins of your own, in your Supabase project. Each password is locked in your browser, on the Login card, before fabrik keeps it. Your database holds it only locked, and Claude never sees it.

## Opening the Login card

Ask Claude "Show my logins". The Login card opens. Claude can find the login you need, but only you see its password, on the card.

When you've finished on the card, press **Done** under Claude's reply. Claude then reads what the card did, by each login's name and never its password.

## Setting up your vault

The first time you open the card, choose a **vault passphrase**: a few words only you know, not your fabrik password. Type it twice, and press **Set up**. Tick **Show** under a passphrase box to see what you type. It stays ticked until you press **Lock**.

The card then shows your **Secret Key**, which starts `A3-`. Keep it before you go on: copy it or print it, then type its last four characters to show you kept it. The card explains what it's for, as below, and Print prints the key with that explanation.

### What your Secret Key is for

- **When you need it.** With your passphrase, to open your vault on a new computer or browser. You also need it on this browser if it no longer keeps the key, such as after a reinstall. Day to day you type only your passphrase.
- **Where to keep it.** On paper in a safe place, or in your computer's own password store. Not in fabrik, and not in a chat.
- **If you lose it.** Press **I forgot my passphrase**. An administrator then restores your logins with the business's recovery key, as "A forgotten passphrase" below explains. While a restore request waits, the card offers **Cancel the request** instead: press it, then **I forgot my passphrase** to ask again.

If you're the only administrator who holds the recovery key, nobody can restore you. A lost Secret Key then loses every login, and the recovery key too, so nobody in the business can be restored any more. While you hold it alone, your card warns you, and fabrik gives you a task in Administration: "Give the recovery key to a second administrator". Ask another administrator to set up their vault, then give them the recovery key from your card, as "A new administrator" below explains. fabrik closes the task once they hold it.

The first administrator to set up their vault also makes your business's recovery key. Until then, other people's cards ask them to wait.

## Each time you open it

Each time you open the card, type your passphrase and press Return. This browser remembers your Secret Key where it can. On a new browser, paste it from where you kept it. Press **Lock** when you're done.

The card keeps working while you use it, for up to 12 hours. If you leave it for 15 minutes without pressing anything, it locks itself. Soon after, it shows "This card has expired. Ask Claude to show your logins again." Ask Claude, and a new card opens.

If you didn't keep your Secret Key, open the card in the browser that remembers it, type your passphrase, and press **Show my Secret Key**. The card shows it with the same explanation, Copy, Print and last-four check as at set-up. Keep it now, before this browser's data is cleared.

## Logins your team shares

An administrator adds a login to an ordinary scope, such as General, and everyone with full read access to that scope can open it. Administrators can open every one of them.

Someone newly given access sees the login, but it opens for them only once someone who can already open it next opens their own card. The card shares it then, without asking.

When someone loses access, their copy goes, and the login shows "Change its password". Change it, since they may have kept it.

## Logins of your own

You can keep logins in your own private scope. Only you add, change, open and remove them, and they're marked **Private**. Nobody else opens them, administrators included, unless you give someone access to that scope. The exceptions are an administrator who restores your vault, and whoever runs your Supabase project and holds the recovery key, as the next section explains.

## A forgotten passphrase

Press **I forgot my passphrase**. Choose a new one, and keep the new Secret Key the card shows. The card then shows a **restore code**, and shows it again each time you open the card until you're restored.

Then tell an administrator. On their card, they find you under "Asking to have their vault restored". They call you, or meet you, and you read them your restore code. They press **Restore** only if it matches. Then open the card with your new passphrase, and all your logins open again, your private ones included.

If you remember your old passphrase before you're restored, open your vault with it and your old Secret Key, as usual. Your card offers **Cancel the request**, which removes it from the administrators' cards. If you never asked, someone who has your fabrik sign-in did. Cancel the request and change your fabrik password.

An administrator who restores your vault briefly holds your key on their own card. Choose administrators you trust with that, and keep at least two of them, so one is always there to restore someone.

The restore code only shows that the person asking is the person restored. It can't stop someone who acts on both sides. Whoever runs your Supabase project and holds the recovery key can change your fabrik password in that project and sign in as you. They can then ask for a restore and press **Restore** on their own card.

That person could then open all your logins, your private ones included, without you. They don't even need a restore. Your vault keeps a copy of your key locked to the recovery key, so that an administrator can restore you. They can read that copy straight from the database and open it with the recovery key.

Either way, you may not notice. The audit log records a restore, but not a copy read from the database. Whoever runs the project can also delete audit log entries. Give the recovery key only to administrators you trust with every login, private ones included.

## A new administrator

A new administrator sets up their vault, then asks an administrator who holds the recovery key to give it to them. Their own card shows their key code under "You don't hold the recovery key yet". On that administrator's card, under "Administrators waiting for the recovery key", they compare the key code with the new administrator's and press **Give** only if it matches.

Someone who stops being an administrator, or is turned off, loses their copy of the recovery key the next time anyone opens the Login card. The audit log records it. Give the recovery key to another administrator before you change their role.

## When no administrator holds the recovery key

If the only administrator who holds the recovery key loses their passphrase or Secret Key, nobody can be restored. fabrik still counts them as holding it until they stop being an administrator or are turned off, so another administrator changes their role first. Once no administrator holds it, an administrator's card shows "No administrator holds the recovery key", with **Make a new recovery key**. The administrator who makes it holds the new key, and gives it to others with **Give**. fabrik refuses a new key while any administrator still holds the old one.

Everyone else's vault is locked to the new key the next time they open it on their card. Until then, they can't be restored, and can't ask to be. An administrator's card lists them under "Not yet locked to the new recovery key". A restore request waiting when the new key is made is removed, since nobody could answer it, and the audit log records it.

## What it protects against

Someone who copies your whole database gets only locked passwords. Opening them needs your passphrase and your Secret Key, and neither is ever sent to fabrik. Claude, other agents and the Data API can't open a password, even with your sign-in.

It doesn't protect against someone who can change your fabrik project's code. They could change the Login card to capture a passphrase as it's typed.

It doesn't protect against someone who runs your Supabase project and holds the recovery key. They can open every login without you, as "A forgotten passphrase" explains.

It also doesn't protect against someone who can change your project's data, such as with its service role key. They could add a vault key of their own, and the cards would then share logins with it.

Never give a password to Claude in a chat. Claude never asks for one.
