export interface SanitizableMessage {
  id?: string;
  role: "user" | "model";
  parts?: { text?: string }[];
  createdAt?: any;
  sessionId?: string;
  activityId?: string;
  unit?: string;
  sources?: any[];
  files?: any[];
  audioDoc?: any;
}

const INTERNAL_PROMPT_PREFIXES = [
  "Generate a short, concise, and professional 2-4 word title for a chat session starting with this question and answer.",
  "I have found the following information in the OCA knowledge base for you:",
  "I searched the OCA knowledge base for ",
  "You are a helpful and friendly Learner Support assistant for students at the Open College of the Arts.",
  "You are a creative arts tutor at the Open College of the Arts.",
];

const MODEL_PAIR_DROP_PREFIXES = [
  "Generate a short, concise, and professional 2-4 word title for a chat session starting with this question and answer.",
  "You are a helpful and friendly Learner Support assistant for students at the Open College of the Arts.",
];

export function getMessageTimestampMs(createdAt: any): number {
  if (!createdAt) return 0;
  if (typeof createdAt.toMillis === "function") return createdAt.toMillis();
  if (typeof createdAt.seconds === "number") {
    return createdAt.seconds * 1000 + Math.floor((createdAt.nanoseconds || 0) / 1e6);
  }
  if (createdAt instanceof Date) return createdAt.getTime();
  if (typeof createdAt === "number") return createdAt;
  return 0;
}

export function isInternalPromptText(text?: string): boolean {
  if (!text || typeof text !== "string") return false;
  const trimmed = text.trim();
  return INTERNAL_PROMPT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function shouldDropPairedModelReply(text?: string): boolean {
  if (!text || typeof text !== "string") return false;
  const trimmed = text.trim();
  return MODEL_PAIR_DROP_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function messageRichnessScore(msg: SanitizableMessage): number {
  let score = 0;
  if (msg.sessionId && msg.sessionId !== "default") score += 4;
  if (msg.sources && msg.sources.length > 0) score += 3;
  if (msg.files && msg.files.length > 0) score += 2;
  if (msg.audioDoc) score += 2;
  if (msg.activityId) score += 1;
  return score;
}

/**
 * Sorts chronologically, removes any internal/system prompt leaks (such as auto-title prompts
 * or RAG context injections erroneously persisted by older server code), and deduplicates
 * duplicate consecutive turns saved within a short window.
 */
export function sanitizeAndDeduplicateMessages<T extends SanitizableMessage>(messages: T[]): T[] {
  const sorted = [...messages].sort((a, b) => {
    const msA = getMessageTimestampMs(a.createdAt);
    const msB = getMessageTimestampMs(b.createdAt);
    if (msA !== msB) return msA - msB;
    if (a.role !== b.role) return a.role === "user" ? -1 : 1;
    return (a.id || "").localeCompare(b.id || "");
  });

  // Pass 1: Drop leaked internal user prompts and their immediate internal replies
  const filtered: T[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const msg = sorted[i];
    const text = msg.parts?.[0]?.text || "";

    if (msg.role === "user" && isInternalPromptText(text)) {
      const nextMsg = sorted[i + 1];
      if (
        nextMsg &&
        nextMsg.role === "model" &&
        shouldDropPairedModelReply(text) &&
        Math.abs(getMessageTimestampMs(nextMsg.createdAt) - getMessageTimestampMs(msg.createdAt)) < 60_000
      ) {
        i++; // Also skip paired internal title/report output
      }
      continue;
    }

    filtered.push(msg);
  }

  // Pass 2: Deduplicate identical (role, normalizedText) turns occurring within 60s
  const deduped: T[] = [];
  for (const msg of filtered) {
    const normalizedText = (msg.parts?.[0]?.text || "").trim();
    const ts = getMessageTimestampMs(msg.createdAt);

    let duplicateIndex = -1;
    for (let j = deduped.length - 1; j >= 0; j--) {
      const existing = deduped[j];
      const existingTs = getMessageTimestampMs(existing.createdAt);
      if (ts && existingTs && Math.abs(ts - existingTs) > 60_000) {
        break;
      }
      const existingText = (existing.parts?.[0]?.text || "").trim();
      if (existing.role === msg.role && existingText === normalizedText && normalizedText.length > 0) {
        duplicateIndex = j;
        break;
      }
    }

    if (duplicateIndex !== -1) {
      // Keep whichever copy has richer metadata (real sessionId, sources, files)
      if (messageRichnessScore(msg) > messageRichnessScore(deduped[duplicateIndex])) {
        deduped[duplicateIndex] = msg;
      }
      continue;
    }

    deduped.push(msg);
  }

  return deduped;
}
