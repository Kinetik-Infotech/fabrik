---
name: moonlight-cloudflare
description: How Moonlight uses Cloudflare. Use for a person's Moonlight public page, their username's address, or putting that page on their own domain.
---

# Moonlight and Cloudflare

Moonlight uses one Cloudflare product, Pages, in the person's own account. It uploads finished files straight to a Pages project. There is no Worker, no build, no repository and no Wrangler file.

| In Moonlight | In their Cloudflare account |
|---|---|
| Public page | A Pages project, open at `<name>.pages.dev` |
| Username `@rowan` | A Pages project named `moonlight-rowan`, open at `moonlight-rowan.pages.dev` |
| Their own domain | A custom domain added to that Pages project |

Someone with both a username and a public page can have the page at the username's address.

## The token

Moonlight needs an API token with one permission, Cloudflare Pages: Edit. "Get a token" in Moonlight opens Cloudflare's form already filled in. The person copies the token from Cloudflare into Moonlight's page themselves. Never ask for it, take it, read it or put it in a command.

A token with that one permission can't change DNS records or anything else in the account. Don't suggest a wider one.

## What to do

| The person wants to | Do this |
|---|---|
| Turn the public page on or off, or save it as a website | Use the `moonlight` tools. `moonlight-guide` has the steps. |
| Know why an upload fails | Call `my_moonlight` and read what the public page says. |
| Put the page on their own domain | Follow the steps below. Cloudflare's [page on custom domains](https://developers.cloudflare.com/pages/configuration/custom-domains/) has the detail. |

Moonlight works only with Pages, so never move its project to Workers. Never deploy over it with another tool either: Moonlight replaces the whole page at its next upload.

## Their own domain

The person does these steps in Cloudflare's dashboard, and you guide them one at a time.

1. Open Workers & Pages and choose the project Moonlight made.
2. Open Custom domains and choose Set up a custom domain.
3. Enter the domain and continue. A domain with nothing in front, such as `example.com`, must first be added to the same Cloudflare account and use Cloudflare's nameservers. A name in front, such as `me.example.com`, can stay with another company.
4. Add the DNS record Cloudflare shows, if it doesn't add it by itself. For a name in front, that is a CNAME record that points to the project's `.pages.dev` address.

Add the domain in Custom domains before making the record, or the address shows error 522. Before anyone changes a record on a domain that already carries a website or email, ask what it is used for. Leave the email records alone.

Never delete a Pages project whose name starts with `moonlight-` to tidy up. It holds the person's username, and someone else could then take it.
