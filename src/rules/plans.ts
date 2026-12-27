export type PlanClass = "paid" | "free" | "unknown";

export const normalizeTool = (tool: string): string => {
  const name = tool.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (name === "suno" || name === "sunoai") return "suno";
  if (name === "elevenlabs" || name === "elevenlabsio") return "elevenlabs";
  if (name === "runway" || name === "runwayml") return "runway";
  return name;
};

// Suno names: https://suno.com/terms. ElevenLabs names: https://elevenlabs.io/pricing (2026-12-27).
const PLANS: Record<string, { paid: string[]; free: string[] }> = {
  suno: { paid: ["pro", "premier"], free: ["free", "basic"] },
  elevenlabs: { paid: ["starter", "creator", "pro", "scale", "business", "enterprise"], free: ["free"] },
};

const NOISE = new Set(["plan", "tier", "subscription", "monthly", "yearly", "annual", "annually", "month", "year", "per", "billed", "suno", "elevenlabs"]);

/** "Pro (monthly)" and "Suno Pro Plan" are the same plan. Anything left over is unknown. */
export function classifyPlan(tool: string, plan: string | null): PlanClass {
  if (!plan) return "unknown";
  const words = plan.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word && !NOISE.has(word));
  const names = PLANS[normalizeTool(tool)];
  if (!names || words.length !== 1) return "unknown";
  if (names.paid.includes(words[0]!)) return "paid";
  return names.free.includes(words[0]!) ? "free" : "unknown";
}
