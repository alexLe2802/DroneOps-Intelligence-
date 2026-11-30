export type InlineSegment =
  | { type: "text"; text: string }
  | { type: "bold"; text: string }
  | { type: "code"; text: string };

export type ExplanationBlock =
  | { type: "heading"; text: string }
  | { type: "list"; items: string[] }
  | { type: "paragraph"; text: string };

const INTRO_LINE_PATTERN =
  /^(?:(?:dưới đây là|sau đây là)\s+(?:bản\s+)?(?:tóm tắt|phân tích|tổng hợp|đánh giá)|(?:here is|here's|below is)\s+(?:a\s+|an\s+|the\s+)?(?:brief\s+|concise\s+)?(?:summary|analysis|overview|review|breakdown))[^\n]*?(?::\*\*|\*\*:|:)(?:\s+|$)/i;

const FULL_INTRO_LINE_PATTERN =
  /^(?:(?:dưới đây là|sau đây là)\s+(?:bản\s+)?(?:tóm tắt|phân tích|tổng hợp|đánh giá)|(?:here is|here's|below is)\s+(?:a\s+|an\s+|the\s+)?(?:brief\s+|concise\s+)?(?:summary|analysis|overview|review|breakdown))[^\n]*$/i;

function stripIntro(raw: string): string {
  const trimmed = raw.trim();
  const withoutInlineIntro = trimmed.replace(INTRO_LINE_PATTERN, "").trim();
  if (withoutInlineIntro.length > 0 && withoutInlineIntro !== trimmed) {
    return withoutInlineIntro;
  }

  const lines = trimmed.split("\n");
  if (lines.length > 1 && FULL_INTRO_LINE_PATTERN.test(lines[0].trim())) {
    const rest = lines.slice(1).join("\n").trim();
    if (rest.length > 0) return rest;
  }

  return trimmed;
}

function normalizeStructure(raw: string): string {
  const normalized = stripIntro(raw.replace(/\r\n?/g, "\n"));
  return normalized
    .replace(/([^\n])\s+(?=\*\*\d+\.\s+[^*\n]+\*\*)/g, "$1\n\n")
    .replace(/([^\n])\s+(?=[*-]\s+\*\*)/g, "$1\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractHeading(line: string): string | null {
  const hashMatch = line.match(/^#{1,6}\s+(.+)$/);
  if (hashMatch) {
    return hashMatch[1].replace(/^\*\*(.+)\*\*$/, "$1").trim();
  }

  const boldLineMatch = line.match(/^\*\*([^*\n]+)\*\*$/);
  if (boldLineMatch) {
    return boldLineMatch[1].trim();
  }

  const numberedBoldMatch = line.match(/^(\d+\.)\s+\*\*([^*\n]+)\*\*$/);
  if (numberedBoldMatch) {
    return `${numberedBoldMatch[1]} ${numberedBoldMatch[2].trim()}`;
  }

  return null;
}

export function parseExplanationBlocks(raw: string | null | undefined): ExplanationBlock[] {
  if (!raw || !raw.trim()) return [];

  const text = normalizeStructure(raw);
  if (!text) return [];

  const blocks: ExplanationBlock[] = [];
  let currentList: string[] | null = null;
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    blocks.push({ type: "paragraph", text: paragraphLines.join(" ") });
    paragraphLines = [];
  };

  const flushList = () => {
    if (!currentList || currentList.length === 0) return;
    blocks.push({ type: "list", items: currentList });
    currentList = null;
  };

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }

    const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      flushParagraph();
      if (!currentList) currentList = [];
      currentList.push(bulletMatch[1].trim());
      continue;
    }

    const heading = extractHeading(line);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({ type: "heading", text: heading });
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }

  flushParagraph();
  flushList();

  return blocks;
}

export function parseInlineFormatting(text: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  const pattern = /\*\*([^*\n]+(?:\*(?!\*)[^*\n]*)*)\*\*|`([^`\n]+)`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const index = match.index;
    if (index > lastIndex) {
      segments.push({ type: "text", text: text.slice(lastIndex, index) });
    }
    if (match[1] !== undefined) {
      segments.push({ type: "bold", text: match[1] });
    } else if (match[2] !== undefined) {
      segments.push({ type: "code", text: match[2] });
    }
    lastIndex = index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: "text", text: text.slice(lastIndex) });
  }

  return segments.length > 0 ? segments : [{ type: "text", text }];
}
