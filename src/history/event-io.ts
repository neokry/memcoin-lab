import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { InternalEvent } from "../engine/index.js";

export function readEventsJsonl(path: string): InternalEvent[] {
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) return [];
  const events = text.split("\n").map((line, index) => {
    const value = JSON.parse(line) as Partial<InternalEvent>;
    if (typeof value.type !== "string" || !Number.isSafeInteger(value.sequence) ||
      !Number.isSafeInteger(value.observedAt) || value.payload === undefined) {
      throw new TypeError(`Invalid event JSONL row ${index + 1}`);
    }
    return value as InternalEvent;
  });
  return events;
}

export function writeEventsJsonl(path: string, events: readonly InternalEvent[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    events.map((event) => JSON.stringify(event)).join("\n") + (events.length > 0 ? "\n" : ""),
    "utf8",
  );
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}
