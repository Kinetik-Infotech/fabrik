<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Adding a person

<!-- Also called: invite someone; add a user; add a colleague; new team member; share fabrik; give someone access -->


An administrator adds another person to your fabrik, such as a new member of staff, in one step. Claude does it with the Add person card, and never sees their password.

## Add another user

Ask Claude, such as "Add Dana Example, dana@example.com, as staff, with the office access template". Give three things in one request, or Claude will ask for them:

- their name, as fabrik should show it
- their email, which is their sign-in
- their access: staff, or an administrator

For staff, name the access template whose grants they get. Ask "Which access templates are there?" to see each one's grants. A member of staff without a template reads nothing until an administrator gives them a grant. An administrator needs no template, since they read and change every scope.

Claude shows the Add person card, with what fabrik will do. Type or generate their first password on the card, then press **Add**. fabrik then:

1. makes their sign-in in your Supabase project, with that password
2. adds them to fabrik, with you named as the administrator who approved it
3. gives them the template's grants

When you've pressed **Add**, press **Done** under Claude's reply. Claude then reads what the card did.

## Send them the message

Once they're added, the card gives one message to send them, by email or chat. Press **Copy message**, then paste it. It asks them to install the Claude desktop app, open its Code tab, and paste one prompt. The prompt holds their setup values, with your project's address and key filled in. Claude does the rest on a Mac, Windows or Linux computer, as [Joining fabrik](20-joining-fabrik.md) explains. They type their passwords in a terminal tab, never in the chat.

Give them the first password yourself, apart from the message, by phone or in person. Setup has them choose their own.

An administrator you add can also update fabrik, from the folder joining made. [Running setup again, and upgrades](13-setup-and-upgrades.md) says what their first update needs.

## Adding someone again

Adding the same email again makes no second person. fabrik gives them any of the template's grants they lack. If they have never signed in, the password you type replaces the first one, for someone who lost it. Once they have signed in, their password stays.

Sometimes the email already has a used Supabase sign-in that isn't anyone's in fabrik. fabrik refuses it, since someone else may have made it. Check who made it, then delete it in the Supabase dashboard, under **Authentication**, then **Users**, and add the person again.

Only an administrator adds a person. Claude never asks for a password in the chat, and never types one.
