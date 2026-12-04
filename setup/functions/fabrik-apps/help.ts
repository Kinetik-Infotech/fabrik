// The help card. show_help shows it, with no arguments: a tile for each thing a person can do with fabrik. A press on a
// tile sends that tile's request to Claude as the person's own message. The card calls no app-only tool.
import { z } from "npm:zod@4.3.6";
import { cardUri } from "./cards.ts";
import { type Tool, tool } from "./tool.ts";

const showHelp = tool({
  name: "show_help",
  description: "Show the help card, as the support skill describes: a tile for each thing the person can do with fabrik, such as " +
    "seeing their tasks, saving a note, finding something, writing down a routine or uploading a file. A press on a tile sends its " +
    "request as the person's own message. It takes no arguments. After the card is shown, end the turn with no question.",
  input: z.object({}),
  meta: { ui: { resourceUri: cardUri("help") } },
  run: () => Promise.resolve({
    content: [{ type: "text", text: "The help card is shown, with what the person can do with fabrik. End the turn with no question." }],
    structuredContent: { card: "help" },
  }),
});

export const HELP_TOOLS: Tool[] = [showHelp];
