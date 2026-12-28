<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Costs and limits

<!-- Also called: price; pricing; how much; cost; billing; supabase plan; limits; quota -->


fabrik itself is free and open source. You pay for the services it runs on, on your own accounts.

## What each service charges

- **Supabase** hosts your database, files and functions. fabrik runs on its Free plan. A paid plan raises the limits on storage, file size and use. See supabase.com/pricing.
- **Cloudflare** hosts your sign-in page on Cloudflare Pages, which has a free plan. See cloudflare.com/plans.
- **Claude** is your Claude plan. Some connectors and features, such as Claude Code, need a paid plan. See claude.com/pricing.
- **Anthropic**, only if you keep your business's own API key, for connections or for work on your project while you're away. Anthropic charges that key for each part of a file it reads, and for any AI in that work. See anthropic.com/pricing.
- **Replicate**, only if you ask Claude for pictures made with AI. Replicate bills your own Replicate account for each picture. See [Pictures made with AI](31-pictures.md).
- **Your connected systems.** Your Claude plan pays for the jobs your sessions and your nightly task run. Those include copying a connected system and working out what it holds. The copies take room in Supabase Storage, so a paid Supabase plan may be needed as they grow. If fabrik reads a system with that system's own API key, its provider may charge for the calls.

## Limits

- A file sent through the connector in a chat is at most 6 MB. A larger one goes in from a Code session.
- Supabase's Free plan takes files up to 50 MB each, and limits the database's size and the project's storage.
- Supabase backs up your database each day on a paid plan, and keeps no backup on the Free plan. Its backups never hold your files. The Backups guide says how fabrik backs up your files and records.
- Supabase pauses a Free plan project after a week with no activity. Restore it from the Supabase dashboard, and your data is kept.
- Each Supabase project runs on a compute size. Nano, the smallest, has 0.5 GB of memory, too little for some of file search's upgrades. A Free plan project runs on Nano. A paid plan's $10 compute credit covers one project on Micro, and Supabase charges Nano at Micro's price there. On a paid plan, setup asks to move a Nano project to Micro. The database restarts, and is offline for a few minutes.
- `fabrik update` stops before an upgrade that builds a search index while the project is on Nano. To move it, open the project in Supabase, then Project Settings, then Compute and Disk. Choose Micro, and confirm.
- Search reads a file's text soon after its upload, not at once. A large file takes longer.
- A tool gives at most 100 records in one answer, and Claude asks for the next page when there are more.

Supabase's dashboard shows your project's use, under **Usage** in your organisation's settings.
