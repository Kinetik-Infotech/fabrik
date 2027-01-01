import { OPENINGS } from "./chess-openings.ts";

export const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
export type Opening = [code: string, name: string, moves: string, position: string];
const positionKey = (fen: string) => fen.split(" ").slice(0, 3).join(" ");
let byPosition: Map<string, Opening[]> | null = null;
export function openingsAt(fen: string, played: string): Opening[] {
  if (!byPosition) {
    byPosition = new Map();
    for (const o of OPENINGS as Opening[]) byPosition.set(o[3], [...(byPosition.get(o[3]) ?? []), o]);
  }
  const named = byPosition.get(positionKey(fen)) ?? [];
  const own = named.findIndex((n) => n[2] === played);
  return own > 0 ? [named[own], ...named.filter((_, i) => i !== own)] : named;
}

export function openingOf(fens: string[], sans: string[]): { code: string; name: string; moves: string } | null {
  for (let i = Math.min(fens.length, sans.length) - 1; i >= 0; i--) {
    const o = fens[i] ? openingsAt(fens[i], sans.slice(0, i + 1).join(" "))[0] : undefined;
    if (o) return { code: o[0], name: o[1], moves: o[2] };
  }
  return null;
}

export const familyOf = (name: string) => name.split(/[:,]/)[0].trim();

const USUAL_SHARE = 0.25;
export function usualMove(sans: string[], family: string, chance = Math.random()): string | null {
  const so_far = sans.length ? `${sans.join(" ")} ` : "";
  const onward = (OPENINGS as Opening[]).filter((o) => o[2].startsWith(so_far) && o[2].length > so_far.length);
  const own = onward.filter((o) => familyOf(o[1]) === family), counts = new Map<string, number>();
  for (const o of own.length ? own : onward) {
    const san = o[2].slice(so_far.length).split(" ")[0];
    counts.set(san, (counts.get(san) ?? 0) + 1);
  }
  const most = Math.max(0, ...counts.values()), usual = [...counts].filter(([, n]) => n >= most * USUAL_SHARE), all = usual.reduce((t, [, n]) => t + n, 0);
  let at = chance * all;
  for (const [san, n] of usual) if ((at -= n) < 0) return san;
  return usual.length ? usual[0][0] : null;
}
