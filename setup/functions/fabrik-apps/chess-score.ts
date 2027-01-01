export type Score = { score_cp?: number; mate?: number };
export const MATE_CP = 100_000;
export const GOOD_ANSWER_CP = 50;

export function cpFor(sc: Score, colour: "w" | "b"): number {
  const sign = colour === "w" ? 1 : -1;
  if (sc.mate !== undefined && sc.mate !== null) return sign * (sc.mate > 0 ? MATE_CP - 100 * sc.mate : -MATE_CP - 100 * sc.mate);
  return sign * (sc.score_cp ?? 0);
}
export const scored = (m: Score | undefined) => !!m && (m.score_cp !== undefined || m.mate !== undefined);
export const isClaudes = (m: { by: string } | undefined) => m?.by === "claude" || m?.by === "engine";
