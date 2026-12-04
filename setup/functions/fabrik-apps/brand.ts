// fabrik's mark on fabrik's cards. Cards keep fabrik's own look whatever the business's brand: the Brand record dresses
// printed pages and decks, on the person's computer, and no card. brand-core.mjs is a copy of the fabrik plugin's
// cli/lib/brand.mjs that plugins/fabrik/cards/make-card.ts writes.
import * as core from "./brand-core.mjs";

/** fabrik's mark as a card's header <img>. */
export const markHtml = (): string => core.markHtml("fk-logo") as string;
