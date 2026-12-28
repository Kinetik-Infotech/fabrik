<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Pictures made with AI

<!-- Also called: product photo; product shot; lifestyle shot; hero picture; picture for my website; picture for a post; picture for an advert; generate an image; generate a picture; make an image; make a picture; change a picture; edit a picture; picture cost; picture price; Replicate; add Replicate; FLUX -->

Claude makes pictures for your business: a product photo, a lifestyle shot, or a picture for your website, a post or an advert. It makes each one with a model that Replicate hosts, through Replicate's connector in your own Claude account.

Replicate bills your own Replicate account for each picture. fabrik adds nothing to the price, and never holds your Replicate token.

## Adding Replicate

You need a Replicate account with billing set up, at replicate.com. Then add its connector to Claude once, from a computer:

1. In Claude, open **Settings**, then **Connectors**, and choose **Add custom connector**.
2. Name it Replicate, and give the address `https://mcp.replicate.com/sse`.
3. Claude opens Replicate's own page, which asks for an API token: a long code that lets Claude use your Replicate account. Make one at `https://replicate.com/account/api-tokens`, and paste it on the page Claude opened.
4. Open a new conversation.

Paste the token on Replicate's page only. Claude never asks for it, and won't take one you offer in a conversation.

Claude's Free plan takes one custom connector. If fabrik's connector is yours, you need a paid Claude plan to add Replicate as well.

## Asking for pictures

Say what you want, such as "Make five pictures of the day serum for our website" or "Make a picture for Friday's post". Claude asks only for what it doesn't know: where the pictures go, who buys the product, and what the label says.

Claude then shows the set on a card: each picture in plain words, its shape, and what it can cost. Nothing is made until you approve the set. Claude makes the first picture alone and shows it, so you can stop before paying for the rest. Answer within the hour: the later pictures are drawn from the first, and Replicate deletes it an hour after it is made.

To change a picture, say what to change, such as "put the bottle on the left". Each change is a new picture, and Claude asks again with its price.

Claude makes no pictures in a scheduled task, since nobody is there to approve the price. It writes out the pictures it would make and what they can cost, and you ask for them when you are there.

## What a picture costs

Claude uses the model FLUX.2 [max] unless you name another. In December 2026 a picture made from words alone cost about $0.10, in US dollars. Each picture it is drawn from, such as your product photo, adds $0.03 for each megapixel of its size. A picture drawn from two others can cost about $0.35.

The card shows Claude's quote. It is a little above those prices, since Replicate rounds each picture's size up. Claude tells you what each picture did cost once it is made. Nothing in Replicate's connector limits what your account spends, so Claude keeps the total and stops before a set would pass the amount you approved.

Each model's price is on its page at replicate.com.

## Your own product

A picture that sells your product has to show your real product. From words alone the model invents one, and your buyer would receive something else.

So Claude draws the product from your own photo of it. Claude gives the model a photo only as a web address that opens without a sign-in. The picture on your shop listing or your website has one, so give Claude that address. A photo that is only on your phone or computer, or in fabrik's files, can't be used yet. Put it on your website or shop first, then give Claude its address.

Without that address, Claude says so, and makes the picture only as a mock-up.

## Keeping the pictures

Replicate deletes each picture an hour after it is made.

In a Code session on your computer, with the fabrik plugin, Claude saves the pictures you choose in your fabrik files, under `pictures/`. It also looks at each picture first, and tells you what is wrong with it.

At claude.ai and on your phone, Claude can't open a picture or save it. It gives you each picture's link, and you save the picture yourself within the hour.

Either way, Claude keeps a record of the set once you approve it: each picture's words, its settings and what it cost. With that, the same picture can be asked for again.

## What Claude won't make

- A result your product hasn't been shown to give, such as a before and after.
- A made-up person presented as a customer, with a name, a quote or a review.
- A picture of a real person, other than you, from a photo of yourself at a web address.
- Another business's name, logo, packaging or characters.
- A picture meant to pass as news or as a real event.

TikTok, Instagram and other platforms ask for a label on a realistic picture made with AI.
