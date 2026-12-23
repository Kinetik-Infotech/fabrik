import { fileURLToPath } from "node:url";
import { readCards } from "../../../setup/build.mjs";
const HERE = new URL("./", import.meta.url);
export const CARD_TS = new URL("../../../setup/functions/fabrik-apps/card.ts", import.meta.url);
export const BRAND_CORE = new URL("../../../setup/functions/fabrik-apps/brand-core.mjs", import.meta.url);
const BRAND = new URL("../cli/lib/brand.mjs", import.meta.url);

export function madeBrand(): string {
  return Deno.readTextFileSync(BRAND);
}

export function made(): string {
  const pages: Record<string, string> = readCards(fileURLToPath(HERE));
  const cards = Object.entries(pages).map(([n, page]) => `  ${JSON.stringify(n)}: ${JSON.stringify(page)},`);
  return `export const CARDS: Record<string, string> = {
${cards.join("\n")}
};
`;
}

if (import.meta.main) {
  Deno.writeTextFileSync(CARD_TS, made());
  Deno.writeTextFileSync(BRAND_CORE, madeBrand());
  console.log(`${CARD_TS.pathname} and ${BRAND_CORE.pathname} written`);
}
