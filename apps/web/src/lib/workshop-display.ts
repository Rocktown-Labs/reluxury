// Display helpers shared by the workshop storefront, detail page and admin.
// Times always render in the studio's zone so a visitor elsewhere sees the
// same class time Tim announced.

const STUDIO_TIME_ZONE = "America/Chicago";

type DateInput = Date | number | string | null | undefined;

function toDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function format(value: DateInput, options: Intl.DateTimeFormatOptions) {
  const date = toDate(value);
  return date
    ? new Intl.DateTimeFormat("en-US", {
        ...options,
        timeZone: STUDIO_TIME_ZONE,
      }).format(date)
    : "";
}

/** "Jan 9" */
export const shortDate = (value: DateInput) =>
  format(value, { day: "numeric", month: "short" });

/** "Sat, Jan 9" or "Sat, Jan 9, 2027" */
export const dayDate = (value: DateInput, withYear = false) =>
  format(value, {
    day: "numeric",
    month: "short",
    weekday: "short",
    ...(withYear ? { year: "numeric" } : {}),
  });

/** "10:00 AM" */
export const clockTime = (value: DateInput) =>
  format(value, { hour: "numeric", minute: "2-digit" });

/** "10:00 AM – 12:00 PM", or just the start when there is no end. */
export function timeRange(start: DateInput, end: DateInput) {
  const from = clockTime(start);
  const to = clockTime(end);
  return to ? `${from} – ${to}` : from;
}

/** "Sat, Jan 9 · 10:00 AM – 12:00 PM" */
export function whenLabel(start: DateInput, end: DateInput, withYear = false) {
  const day = dayDate(start, withYear);
  const time = timeRange(start, end);
  return time ? `${day} · ${time}` : day;
}

/** "$37.50", "$75" or "Free" */
export function money(amount: number, options: { cents?: boolean } = {}) {
  if (amount <= 0) {
    return "Free";
  }
  const whole = Number.isInteger(amount) && !options.cents;
  return `$${amount.toLocaleString("en-US", {
    maximumFractionDigits: 2,
    minimumFractionDigits: whole ? 0 : 2,
  })}`;
}

/** "Jan 9 + Jan 23" */
export const datesLabel = (dates: DateInput[]) =>
  dates.map((date) => shortDate(date)).join(" + ");

export function spotsLabel(remaining: number | null | undefined) {
  if (remaining === null || remaining === undefined) {
    return "Open seating";
  }
  if (remaining <= 0) {
    return "Full";
  }
  return remaining === 1 ? "1 spot" : `${remaining} spots`;
}

const URL_PATTERN = /\(?\bhttps?:\/\/\S+\)?/gi;
const BULLET_PATTERN = /^\s*(?:[-*•✓]|\d+[.)])\s+/;

/**
 * Splits a workshop description into prose and "What You'll Learn" bullets.
 * Lines that start with "-", "•", "*", "✓" or "1." become bullets; raw URLs
 * are dropped so the page never shows a bare link.
 */
export function parseWorkshopDescription(description: string | null) {
  const about: string[] = [];
  const learn: string[] = [];
  for (const rawLine of (description ?? "").split(/\r?\n/)) {
    const line = rawLine.replaceAll(URL_PATTERN, "").replaceAll(/\s+/g, " ");
    const trimmed = line.trim();
    if (!trimmed) {
      about.push("");
      continue;
    }
    if (BULLET_PATTERN.test(rawLine)) {
      const bullet = trimmed.replace(BULLET_PATTERN, "").trim();
      if (bullet) {
        learn.push(bullet);
      }
      continue;
    }
    if (/^what you['’]ll learn:?$/i.test(trimmed)) {
      continue;
    }
    about.push(trimmed);
  }
  const paragraphs = about
    .join("\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replaceAll("\n", " ").trim())
    .filter(Boolean);
  return { learn, paragraphs };
}

/** First sentence-ish line of a description for cards. */
export function workshopSummary(description: string | null) {
  const [first] = parseWorkshopDescription(description).paragraphs;
  if (!first) {
    return "";
  }
  return first.length > 120 ? `${first.slice(0, 117).trimEnd()}…` : first;
}

export function displayLocation(location: string | null | undefined) {
  const cleaned = (location ?? "")
    .replaceAll(/,\s*Maumelle[^,]*/gi, "")
    .replaceAll(/Maumelle/gi, "")
    .trim();
  return cleaned || "ReLuxury Studio";
}

const PERK_WORDS: Record<string, string[]> = {
  fabric: ["fabric", "equipment"],
  open_studio: ["open studio access"],
  priority: ["priority booking"],
};

/**
 * One readable perk line: ["fabric"] → "Fabric & equipment included",
 * ["fabric","priority"] → "Fabric, equipment & priority booking".
 */
export function perksSummary(perks: readonly string[]) {
  const words = perks.flatMap((perk) => PERK_WORDS[perk] ?? []);
  if (words.length === 0) {
    return "";
  }
  const sentence =
    words.length === 1
      ? words[0]
      : `${words.slice(0, -1).join(", ")} & ${words.at(-1)}`;
  const capitalized = sentence.charAt(0).toUpperCase() + sentence.slice(1);
  return perks.length === 1 && perks[0] === "fabric"
    ? `${capitalized.replace(", ", " & ")} included`
    : capitalized;
}
