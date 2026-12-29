/**
 * Markdown dialect converter for messaging channels.
 *
 * Converts standard markdown (from LLM output) to WhatsApp
 * and Telegram-specific formatting, with message splitting for limits.
 */

const TG_MAX_LENGTH = 4096;
// Kept free in a split chunk for the closing tags of whatever is open there.
const TG_CLOSING_ROOM = 64;
// Longer (escaped) urls stay plain text: a tag cannot be split across chunks.
const TG_MAX_HREF = 2048;

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Convert standard markdown to WhatsApp formatting.
 * - `**bold**` → `*bold*`
 * - `## Header` → `*Header*\n`
 * - Keeps bullet points as-is
 */
export function formatForWhatsApp(text: string): string {
  if (!text) return "";

  let result = text;

  // Code spans are literal (audit 2026-09-30 round 3): lift them out BEFORE
  // any markdown or tag rule runs and restore them last, as formatForTelegram
  // does — otherwise `Sam <user50@example.com>` lost the address to the tag strip
  // and `__init__.py` became `_init_.py`. NUL placeholders (never in LLM text).
  const spans: string[] = [];
  const hold = (literal: string): string =>
    `\u0000${spans.push(literal) - 1}\u0000`;

  // Strip code fences (```language ... ```) — WhatsApp can't render them
  result = result.replace(/```[\w]*\n?([\s\S]*?)```/g, (_m, body: string) =>
    hold(body),
  );

  // Inline code: `text` → ```text``` (WhatsApp monospace)
  result = result.replace(/`([^`]+)`/g, (_m, code: string) =>
    hold("```" + code + "```"),
  );

  // Headers: ## Header → *Header*
  result = result.replace(/^#{1,6}\s+(.+)$/gm, "*$1*");

  // Bold: **text** → *text*
  result = result.replace(/\*\*(.+?)\*\*/g, "*$1*");

  // Italic: __text__ → _text_ (WhatsApp italic)
  result = result.replace(/__(.+?)__/g, "_$1_");

  // Strikethrough: ~~text~~ → ~text~ (WhatsApp strikethrough)
  result = result.replace(/~~(.+?)~~/g, "~$1~");

  // Strip HTML tags that may leak from mixed formatting
  result = result.replace(/<\/?[a-z][^>]*>/gi, "");

  // Restore the code spans held above.
  result = result.replace(
    /\u0000(\d+)\u0000/g,
    (_m, i: string) => spans[Number(i)],
  );

  return result;
}

/** Bold, italic and strikethrough, on text that is already HTML-escaped. */
function telegramEmphasis(text: string): string {
  return (
    text
      .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
      // Only match single * that aren't part of <b> tags or bullet points
      .replace(/(?<![<\/b])\*(?!\*|  )(.+?)\*(?!\*)/g, "<i>$1</i>")
      .replace(/~~(.+?)~~/g, "<s>$1</s>")
  );
}

const tableCells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());

const isTableSeparator = (line: string | undefined): boolean =>
  !!line?.includes("|") &&
  tableCells(line).every((cell) => /^:?-+:?$/.test(cell));

/** One table as phone-readable lines; empty cells print nothing. */
function renderTelegramTable(header: string[], rows: string[][]): string {
  const labels = header.map(telegramEmphasis);
  const wide = header.length > 2;
  const blocks = rows.map(([first, ...others]) => {
    // Same as headers: no ** inside a cell that is bold as a whole
    const name = telegramEmphasis(first.replace(/\*\*(.+?)\*\*/g, "$1"));
    const lines = others.map((cell, i) => {
      const label = wide && cell ? labels[i + 1] : "";
      return (label ? `${label}: ` : "") + telegramEmphasis(cell);
    });
    return [name && `<b>${name}</b>`, ...lines]
      .filter(Boolean)
      .join(wide ? "\n" : ": ");
  });
  if (!wide) blocks.unshift(labels.filter(Boolean).join(": "));
  return blocks.filter(Boolean).join(wide ? "\n\n" : "\n");
}

/** Replace every table (header, separator, 1+ body rows) by its held lines. */
function replaceTables(text: string, hold: (html: string) => string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let end = i + 2;
    if (lines[i].includes("|") && isTableSeparator(lines[i + 1])) {
      while (lines[end]?.includes("|")) end++;
    }
    if (end === i + 2) {
      out.push(lines[i]);
      continue;
    }
    const rows = lines.slice(i + 2, end).map(tableCells);
    out.push(hold(renderTelegramTable(tableCells(lines[i]), rows)));
    i = end - 1;
  }
  return out.join("\n");
}

/** Nothing but tags and whitespace: Telegram refuses such a message. */
const isBlankHtml = (html: string): boolean =>
  !html.replace(/<[^>]+>/g, "").trim();

/**
 * Split Telegram HTML so that every chunk is valid alone: tags open at a cut
 * are closed there and reopened in the next chunk. Cuts at a blank line, else
 * at a line or sentence end, else anywhere but inside a tag or an entity.
 */
function splitTelegramHtml(html: string): string[] {
  const chunks: string[] = [];
  let open: string[] = [];
  let rest = html;
  while (open.join("").length + rest.length > TG_MAX_LENGTH) {
    const prefix = open.join("");
    const room = TG_MAX_LENGTH - TG_CLOSING_ROOM - prefix.length;
    let cut = rest.lastIndexOf("\n\n", room);
    if (cut <= 0) {
      const ends = rest.slice(0, room + 1).matchAll(/\n|(?<=[.!?])\s/g);
      for (const end of ends) cut = end.index;
    }
    if (cut <= 0) {
      cut = rest
        .slice(0, room)
        .replace(/(?:<[^>]*|&[a-z]*|[\uD800-\uDBFF])$/, "").length;
    }
    const head = prefix + rest.slice(0, cut);
    open = [];
    for (const [tag] of head.matchAll(/<[^>]+>/g)) {
      if (tag.startsWith("</")) open.pop();
      else open.push(tag);
    }
    const closing = open.map((tag) => tag.replace(/^<([a-z]+).*$/, "</$1>"));
    if (!isBlankHtml(head)) chunks.push(head + closing.reverse().join(""));

    // Closing tags right after the cut are already written; drop them (no
    // empty <pre></pre> chunk) along with the separator.
    rest = rest
      .slice(cut)
      .replace(/^((?:\s*<\/[a-z]+>)*)(?:\s*$|\n+| +)?/, (_m, closed: string) => {
        open.length -= closed.split("</").length - 1;
        return "";
      });
  }
  const last = open.join("") + rest;
  if (!isBlankHtml(last) || !chunks.length) chunks.push(last);
  return chunks;
}

/**
 * Convert standard markdown to Telegram HTML formatting.
 * Returns array of strings (split at 4096 char limit).
 *
 * Uses HTML parse mode instead of MarkdownV2 to avoid escaping nightmares.
 * HTML only needs &, <, > escaped — no backslashes for . - ! ( ) etc.
 */
export function formatForTelegram(text: string): string[] {
  if (!text) return [""];

  // Strip spurious backslash escapes from LLM output (Qwen/GLM artifact)
  let result = text
    .replace(/\u0000/g, "")
    .replace(/\\([_*\[\]()~>#+\-=|{}.!`])/g, "$1");

  // Code spans are literal: lift fenced blocks and inline code out BEFORE any
  // markdown rule runs, restore them last. Without this a ```bash fence paired
  // with the closing fence as one inline span and "# …" lines inside became
  // <b> headers (task 8964, 2026-09-01). Placeholders use NUL, removed from
  // the text above.
  const spans: string[] = [];
  const hold = (html: string): string => `\u0000${spans.push(html) - 1}\u0000`;
  result = result.replace(/```[^\n`]*\n([\s\S]*?)\n?```/g, (_m, body: string) =>
    hold(`<pre>${escapeHtml(body)}</pre>`),
  );
  result = result.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    hold(`<code>${escapeHtml(code)}</code>`),
  );

  // Escape HTML entities (before adding our own tags)
  result = escapeHtml(result);

  // Links: [text](http…) → <a>, held so no later rule can touch the url. The
  // url may hold one level of (parentheses).
  result = result.replace(
    /\[([^\[\]\n]+)\]\((https?:\/\/(?:[^\s()\u0000]|\([^\s()\u0000]*\))+)\)/gi,
    (match, label: string, url: string) => {
      const href = url.replace(/"/g, "&quot;");
      if (href.length > TG_MAX_HREF) return match;
      return hold(`<a href="${href}">${telegramEmphasis(label)}</a>`);
    },
  );

  result = replaceTables(result, hold);

  // Rule lines (---, ***, ___) go, keeping the wider of the gaps around them
  result = result.replace(
    /(\n*)^[ \t]*([-*_])(?:[ \t]*\2){2,}[ \t]*$(\n*)/gm,
    (_m, before: string, _mark, after: string) =>
      before && after && (before.length > after.length ? before : after),
  );

  // Headers: ## Header → <b>Header</b>
  // Strip any **bold** markers inside the header to avoid double-bolding
  result = result.replace(/^#{1,6}\s+(.+)$/gm, (_match, content) => {
    const clean = content.replace(/\*\*(.+?)\*\*/g, "$1");
    return `<b>${clean}</b>`;
  });

  result = telegramEmphasis(result);

  // Restore the spans held above (a table or link may hold others inside).
  const restore = (html: string): string =>
    html.replace(/\u0000(\d+)\u0000/g, (_m, i: string) =>
      restore(spans[Number(i)]),
    );
  const html = restore(result);
  // A reply of only rule lines (or empty cells) is sent as its plain text
  return splitTelegramHtml(isBlankHtml(html) ? escapeHtml(text) : html);
}

/**
 * Convert standard markdown to clean plain text for email bodies.
 * Email is plain text — strip markdown decoration rather than translate it.
 * - Code fences: keep contents, drop the ``` markers
 * - Headers `## H` → `H`
 * - `**bold**` / `__bold__` → `bold`, `*i*` / `_i_` → `i`
 * - Inline code `` `x` `` → `x`, `~~s~~` → `s`
 * - Links `[text](url)` → `text (url)`
 * - Bullet markers and numbered lists are left as-is (readable in plain text)
 */
export function formatForEmail(text: string): string {
  if (!text) return "";

  let result = text;

  // Code fences: keep the inner content, drop the fence markers
  result = result.replace(/```[\w]*\n?([\s\S]*?)```/g, "$1");

  // Headers: ## Header → Header
  result = result.replace(/^#{1,6}\s+(.+)$/gm, "$1");

  // Links: [text](url) → text (url)
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");

  // Bold / italic: strip the surrounding markers
  result = result.replace(/\*\*(.+?)\*\*/g, "$1");
  result = result.replace(/__(.+?)__/g, "$1");
  result = result.replace(/(?<!\*)\*(?!\*)([^*\n]+?)\*(?!\*)/g, "$1");
  result = result.replace(/~~(.+?)~~/g, "$1");

  // Inline code: `x` → x
  result = result.replace(/`([^`]+)`/g, "$1");

  // Strip any leaked HTML tags
  result = result.replace(/<\/?[a-z][^>]*>/gi, "");

  return result.trim();
}

/**
 * Split a message at paragraph boundaries, falling back to sentence
 * boundaries if a single paragraph exceeds the limit.
 */
export function splitMessage(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  const paragraphs = text.split(/\n\n/);
  let current = "";

  for (const para of paragraphs) {
    const candidate = current ? `${current}\n\n${para}` : para;

    if (candidate.length <= maxLength) {
      current = candidate;
      continue;
    }

    // Push what we have so far
    if (current) {
      chunks.push(current);
      current = "";
    }

    // If single paragraph exceeds limit, split at sentence boundaries
    if (para.length > maxLength) {
      const sentences = para.split(/(?<=[.!?])\s+/);
      for (const sentence of sentences) {
        const sentCandidate = current ? `${current} ${sentence}` : sentence;
        if (sentCandidate.length <= maxLength) {
          current = sentCandidate;
        } else {
          if (current) chunks.push(current);
          // Hard split if single sentence exceeds limit
          if (sentence.length > maxLength) {
            for (let i = 0; i < sentence.length; i += maxLength) {
              chunks.push(sentence.slice(i, i + maxLength));
            }
            current = "";
          } else {
            current = sentence;
          }
        }
      }
    } else {
      current = para;
    }
  }

  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [text];
}
