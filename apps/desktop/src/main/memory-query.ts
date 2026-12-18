import type { FeedMemorySource } from "./feed-service";

export interface MemoryReference {
  id: string;
  title: string;
}

export interface MemorySelection {
  sources: FeedMemorySource[];
  references: MemoryReference[];
  prompt: string;
}

const MAX_SOURCES = 3;
const MAX_MEMORY_CHARS = 600;
const IGNORED_TERMS = new Set([
  "一个", "一些", "这个", "那个", "怎么", "什么", "帮我", "告诉", "关于", "哪些", "可以", "记得", "之前", "相关",
  "今天", "昨天", "明天", "现在",
  "a", "an", "and", "are", "for", "in", "is", "it", "me", "my", "of", "on", "or", "please", "the", "to", "was", "what",
]);

function clean(value: string, max = 180): string {
  return value
    .replace(/(?:https?:\/\/|data:)\S+/gi, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function termsOf(value: string): Set<string> {
  const terms = new Set<string>();
  const normalized = value.normalize("NFKC").toLowerCase();
  for (const match of normalized.matchAll(/\p{Script=Han}+|[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    if (/^\p{Script=Han}+$/u.test(word)) {
      const characters = [...word];
      for (let index = 1; index < characters.length; index += 1) {
        const term = characters.slice(index - 1, index + 1).join("");
        if (!IGNORED_TERMS.has(term)) terms.add(term);
      }
    } else if (word.length >= 2 && !IGNORED_TERMS.has(word)) {
      terms.add(word);
    }
  }
  return terms;
}

function countMatches(terms: ReadonlySet<string>, searchTerms: ReadonlySet<string>): number {
  let matches = 0;
  for (const term of terms) {
    if (searchTerms.has(term)) matches += 1;
  }
  return matches;
}

export function memorySelectionIsCurrent(
  selected: readonly FeedMemorySource[],
  current: readonly FeedMemorySource[],
): boolean {
  return selected.every((expected) => current.some((candidate) =>
    candidate.id === expected.id &&
    candidate.roleId === expected.roleId &&
    candidate.revision === expected.revision &&
    candidate.memoryPurpose === "chat"));
}

export function selectMemories(
  sources: readonly FeedMemorySource[],
  query: string,
): MemorySelection {
  const terms = termsOf(clean(query, 2_000));
  if (terms.size === 0) return { sources: [], references: [], prompt: "" };

  const ranked = sources
    .filter((source) => source.memoryPurpose === "chat")
    .map((source) => {
      const title = clean(source.title, 64);
      const summary = clean(source.summary);
      const primary = termsOf([title, ...source.tags.map((tag) => clean(tag, 32))].join(" "));
      const score = countMatches(terms, primary) * 2 + countMatches(terms, termsOf(summary));
      return { source, title, summary, score };
    })
    .filter((item) => item.summary && item.score > 0)
    .sort((left, right) => right.score - left.score ||
      right.source.createdAt - left.source.createdAt ||
      left.source.id.localeCompare(right.source.id));

  const selected: FeedMemorySource[] = [];
  const references: MemoryReference[] = [];
  const lines: string[] = [];
  let remaining = MAX_MEMORY_CHARS;
  for (const item of ranked) {
    const title = item.title || "一条收藏";
    const prefix = `- ${title}：`;
    if (selected.length >= MAX_SOURCES || remaining <= prefix.length) break;
    const line = prefix + item.summary.slice(0, remaining - prefix.length);
    selected.push({ ...item.source, tags: [...item.source.tags] });
    references.push({ id: item.source.id, title });
    lines.push(line);
    remaining -= line.length + 1;
  }

  return {
    sources: selected,
    references,
    prompt: lines.join("\n"),
  };
}
