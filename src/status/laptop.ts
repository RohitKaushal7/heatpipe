import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ZONES = "/sys/class/thermal";
/** The processor as a whole, by the names Intel's, AMD's and ARM's have. A board's other sensors say little about work. */
const NAMES = ["x86_pkg_temp", "k10temp", "zenpower", "cpu-thermal", "cpu_thermal", "cpu"];

const readFile = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

export function degreesOf(zones: string[], read: (file: string) => string | null): number | null {
  const types = zones.map((zone) => [zone, read(path.join(ZONES, zone, "type"))?.trim() ?? ""] as const);
  for (const name of NAMES) {
    const zone = types.find(([, type]) => type === name)?.[0];
    const text = zone && read(path.join(ZONES, zone, "temp"));
    const degrees = text ? Math.round(Number(text) / 1000) : Number.NaN;
    if (degrees > 0) return degrees;
  }
  return null;
}

/** How hot this laptop's processor is, in °C, or null where nobody says. */
export function degrees(): number | null {
  try {
    return degreesOf(readdirSync(ZONES), readFile);
  } catch {
    return null;
  }
}
