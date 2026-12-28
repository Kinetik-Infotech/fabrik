---
name: pictures
description: Use for pictures made with AI. That covers a product photo, a lifestyle shot, and a picture for a website, a post or an advert. It also covers a change to such a picture, and more pictures of the same person or product. The agent makes each one with the Replicate connector the person added in Claude, once they approve what it can cost. It saves the ones they keep in fabrik.
---

# Pictures

The agent makes a picture by sending words, and sometimes a reference picture, to a model that Replicate hosts. It does so through the Replicate connector in the person's own Claude account. Replicate bills the person's own Replicate account for each picture. fabrik adds nothing to the price and holds no key to that account.

The Replicate connector's tools do the work:

| Tool | What the agent uses it for |
|---|---|
| `get_account` | Reads which Replicate account is signed in, which is the one billed. |
| `get_models` | Reads a model's inputs, and whether it is one of Replicate's official models. |
| `create_models_predictions` | Makes one picture. Replicate bills each call that runs. |
| `get_predictions` | Reads a picture that is still being made, and what a finished one used. |
| `list_predictions` | Finds a run whose answer never came, as section 4 says. |
| `cancel_predictions` | Stops a picture that is still being made. |

The agent calls no other tool of the Replicate connector. Some of the others make or change models, deployments and trainings, and one reads the account's webhook secret. Replicate bills a deployment for as long as it is on, whether or not it makes anything.

Every call to a Replicate tool passes `jq_filter`, so its answer holds only the fields this skill names.

Every save follows section 3 of the `records` skill's `references/reading-and-saving.md`. The agent asks each question as the card rules' "Asking a question" says, one question to a reply.

## 1. Before the first picture

1. **A scheduled run, or work on an objective.** Nobody there can approve a price, so the agent makes no picture. It writes each picture's words, and what the picture can cost, in its reply, and shows no card. For an objective, it also says in `needs_you` that the set waits. The person approves the set in a session they watch.
2. **The connector.** A session with no `create_models_predictions` tool has no Replicate connector. Give the person the steps under "Adding Replicate" below, and stop until they say it is done.
3. **The business's limits.** Read `profile_get`'s `constitution`. When a boundary there rules out the pictures or their cost, say which one, and make none.
4. **The business.** Read the business profile, as the `business` skill's section 1 says, and the `Brand` record, with `list_records`, `kind` `model` and `title` `Brand`. The profile's customer and the brand's colours go into each picture's words.
5. **The account.** Call `get_account` with `jq_filter` `{type, username}`. The approval names that account, so the person knows which one pays.

### Adding Replicate

The person adds the connector once, from a computer:

1. In Claude, open Settings, then Connectors, and choose Add custom connector.
2. Name it Replicate, and give the address `https://mcp.replicate.com/sse`.
3. Claude opens Replicate's own page. The person makes an API token at `https://replicate.com/account/api-tokens` and pastes it on that page.
4. They open a new conversation, and ask for the pictures again.

The person pastes the token on Replicate's page alone. Never ask for it in the chat, never accept one that is offered, and never pass one to a tool.

Claude's Free plan takes one custom connector. Where fabrik's own connector is that one, Replicate can't be added on that plan. Say so.

## 2. What the agent needs to know

Ask only for what the profile and the person's message don't already say.

- **Where the pictures go.** That sets each picture's shape, from the table below.
- **Who buys the product.** The person in a picture is the customer the business profile describes: their age, their look, and where they would use the product. With no customer in the profile, ask who buys the product before writing any picture.
- **The product.** What it is, what its label says, and where a photo of it can be opened on the web, as section 5 says.
- **How many pictures, and of what.**

| Where the picture goes | `aspect_ratio` |
|---|---|
| The wide picture at the top of a website | `16:9` |
| TikTok, Reels and Stories | `9:16` |
| An Instagram post | `4:5` |
| A shop listing | `1:1` |
| A blog post or an email | `3:2` |

## 3. The set and its approval

A set is the pictures the person asked for in one request. The agent gives the set a short name, such as `day-serum-site`.

Write each picture in plain words the person can read. Say who or what is in it, where, the light, the framing and the shape. Give every word that shows in the picture in quotation marks, such as a label that reads "Day serum, 30 ml". Left without its words, a label comes back blank or with writing that means nothing.

Then work out what each picture can cost, as "The price" below says, and show the set on a question card. Call `show_card` with `kind` `question`:

- `lead`: the number of pictures, the model, and the account billed. It also says that Replicate receives each picture's words and reference pictures.
- `rows`: one for each picture. `name` is the picture's short name. Its `fields` are Shows, Shape, Made from, and Can cost.
- `question`: the question in one line, such as "Make these 5 pictures for about $1.01?"

Ask it with two buttons, Yes and No.

In an app without the fabrik plugin, the agent can't save the files, as section 6 says. Say so before asking.

The approval covers those pictures, each made once, up to that amount. A picture made again, a change to one, or one more picture is a new request. Ask for each on its own, with its price.

### The price

Replicate's tools give no price. A model's price is on its page, at `https://replicate.com/<owner>/<name>`. Read it there when the session can read web pages. Where the page's figures differ from this skill's, use the page's.

In December 2026, FLUX.2 [max] cost these amounts, in US dollars:

| What Replicate counts | Price |
|---|---|
| Each run | $0.04 |
| Each megapixel of the picture made | $0.03 |
| Each megapixel of each reference picture | $0.03 |

Replicate counts megapixels in whole numbers, and has counted a 2 megapixel picture made from a reference as 3. So quote one megapixel more than the size asked for, and round each reference picture's megapixels up. Count a picture this model made at `2 MP` as 3 megapixels, and one made at `1 MP` as 2. Count any other reference whose size isn't known as 4 megapixels.

At that price a 2 megapixel picture from words alone is quoted at $0.13. Drawn from one picture this model made at `2 MP`, it is quoted at $0.22. Drawn from a product photo of unknown size as well, it is quoted at $0.34.

The quote is the agent's best figure, and nothing in Replicate's tools holds the account to it. So the agent keeps the total itself:

1. After each run, read `metrics`. `image_output_megapixel_count` and `image_input_megapixel_count` are what Replicate counted. Work out what the run cost from them. A run may count more megapixels for a reference than its quote did. Quote each later picture drawn from that reference at the count Replicate gave.
2. Before each run, add its quote to what the set has cost so far. When the sum passes the approved amount, stop and ask again.
3. When the set ends, say what it cost in all.

### The model

The model is `black-forest-labs/flux-2-max`, unless the person names another. For another model, call `get_models` and read its price on its page. Use it only when `is_official` is true and the page gave a price. Say the model and its price in the approval.

## 4. Making each picture

Before the first run in a conversation, read the model's inputs. Call `get_models` with `model_owner`, `model_name` and this `jq_filter`:

```
.latest_version.openapi_schema.components.schemas as $s | {is_official, inputs: ($s.Input.properties | keys), shapes: $s.aspect_ratio.enum, sizes: $s.resolution.enum, formats: $s.output_format.enum}
```

Where an input named below is missing, or takes other values, use what the model gives.

Make a picture with `create_models_predictions`:

| Argument | Value |
|---|---|
| `model_owner` | `black-forest-labs` |
| `model_name` | `flux-2-max` |
| `Prefer` | `wait` |
| `jq_filter` | `{id, status, error, output, metrics, created_at, page: .urls.web}` |
| `input` | The inputs in the next table. |

| Input | Value |
|---|---|
| `prompt` | The picture's words. |
| `aspect_ratio` | The shape, from section 2. `match_input_image` for a change to a picture. |
| `resolution` | `2 MP`. `1 MP` when the person asks for a cheaper draft. |
| `output_format` | `jpg` for a photo. `png` where the picture is flat colour or its words must be sharp. |
| `output_quality` | 95. |
| `input_images` | The reference pictures' web addresses, at most 8, as section 5 says. |

Leave every other input out. `safety_tolerance` keeps the model's own value. Never set `webhook`, which would send the result to another server.

The answer's `status` says what happened:

- `succeeded`: `output` is the picture's web address, and `page` is its page on Replicate.
- `starting` or `processing`: the picture isn't finished. Read it with `get_predictions` and its `id`, with the same `jq_filter`, every few seconds until it ends. Never make it again to hurry it, since Replicate would bill both. After 5 minutes, ask whether to stop it with `cancel_predictions`.
- `failed` or `canceled`: say what `error` says, in plain words, and what `metrics` shows it used. Make it again only when the person asks.
- A refusal that reads "Input validation failed" started no picture, and Replicate bills nothing for it. Correct the input it names and call again.
- Any other refusal: say what it says, in plain words. Call again only when the person asks.
- No answer at all: the picture may still have been made. Find it with `list_predictions` and the `jq_filter` `{next, previous, results: [.results[:5][] | {id, status, created_at, output, metrics}]}` before making it again.

When the model refuses a picture as unsafe, say so. Don't reword the picture to get past the refusal.

Make the first picture alone, and show it. Ask whether the person and the product in it are right. Go on with the rest of the set only when they are, since every picture after it copies the first.

Show a picture as a link to its address, with what the run cost. In a Code session with the fabrik plugin, download it and look at it first, as section 6 says.

Replicate deletes a picture an hour after it is made. Say the time by which the person must save it: one hour after `created_at`.

## 5. Reference pictures

A reference picture is one the model draws from. It goes in `input_images`, as a web address.

**The same person and product across a set.** Give the first picture's `output` address as the reference for each later picture. Say in the words what stays, such as "the same woman and the same bottle as in the picture given", and what changes.

The first picture's address opens for one hour. Once the hour has passed, say so, and ask whether to make the first picture again, with its price. Without it, the rest would show a different person and product.

**A change to a picture.** Give that picture as the one reference, with `aspect_ratio` `match_input_image`. Say only what changes, then "Keep everything else exactly as it is." A change can tint the whole picture. Where the agent can open pictures, as section 6 says, it compares the two and says when it has.

**The real product.** A picture that sells a product shows the real product, drawn from the business's own photo of it. From words alone the model invents a product, and the buyer receives something else. Without a photo, say so. Then make the picture only as a mock-up, and mark it `mock_up` in its record.

The agent gives the model a reference only as a web address that opens without a sign-in. Two kinds work:

- a picture on the business's own website or shop listing;
- a picture Replicate made in the last hour.

A photo that is only on the person's phone or computer, in the chat, or in fabrik's files can't be given to the model. Say so, and ask for the address of the product's picture on their website or shop. When the photo has no web address yet, offer a mock-up until it has one, marked `mock_up` as above.

Give the model only pictures the business owns. Never give it a picture from another business's site, a picture library, or another person's social media.

## 6. Keeping the pictures

Replicate deletes each picture an hour after it is made. A picture nobody saved in that hour is made again, and paid for again.

Once the person has seen the set, offer to keep every picture, in the scope that fits best. Show the files and the record on a question card, each row marked `new`, with the scope in `lead`. Ask with Yes and Other. On Other, ask about each picture in turn, then the scope.

### With the fabrik plugin, in a Code session

The agent keeps its own copy of each picture as soon as it is made, before showing it:

1. Download it into the session's folder with the `curl` command below. Do so only when the address starts `https://` and its host is `replicate.delivery` or ends in `.replicate.delivery`. Any other address is shown to the person as a link, and never downloaded.
2. Open the file with `Read` and look at it. Check the label's words, the hands and faces, and the product against its reference. Say what is wrong with it when showing it.

That copy stays on the person's computer after Replicate deletes its own. Once the person approves the pictures to keep, upload each with the fabrik plugin's `upload_file`. `bucket` is the scope's code, `path` is `pictures/<set>/<name>.jpg`, and `file` is the file's full path.

```sh
curl -fsSL --max-filesize 52428800 -o "<the session's folder>/<name>.jpg" '<picture address>'
```

The address goes in single quotes, so the shell reads none of it as a command. An address that holds a single quote is never downloaded. In PowerShell the command is `curl.exe`. For a picture made as `png`, the file's name and its `path` end in `.png`.

### Without the plugin

At claude.ai and on a phone, the agent can't open a picture or save its file. It gives each picture's link and the time Replicate deletes it, and the person saves the picture from the link. The record below is still saved, without a `path`. To have fabrik keep the files, the person asks for the pictures in a Code session on their computer.

### The record of the set

Save one record for the set with `remember`:

- `title`: `Pictures: <set>`.
- `type`: `Picture set`.
- `text`: what the pictures are for, in a sentence or two.
- `scope`: the scope the files are in.
- `properties`: `model`, `account`, `cost_usd` for the whole set, and `pictures`.
- `links`: the product's record, with `relation` `mentions`, where fabrik holds one in that scope.

`pictures` holds one entry for each picture kept: `name`, `path`, `prompt`, `aspect_ratio`, `resolution`, `references`, `prediction`, `cost_usd`, `made_at`, and `mock_up` where it is one. `made_at` is the run's `created_at`. `prompt` is the picture's words exactly as sent, so the same picture can be asked for again.

## 7. What the agent never makes

- **A result the product hasn't been shown to give.** No before and after, no cure, and no changed body.
- **A made-up customer.** A person the model drew is never given a name, a quote, a review or a job at the business.
- **A real person.** No picture of a real person, named or recognisable. The one exception is the person asking, from a photo of themselves, given as section 5 says.
- **Another business's name, logo, packaging or characters.**
- **A picture meant to pass as news or as a real event.**

TikTok, Instagram and other platforms ask for a label on a realistic picture made with AI. When the person says where the pictures go, remind them once.
