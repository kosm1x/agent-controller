/**
 * Formatter unit tests.
 * Tests markdown conversion for WhatsApp and Telegram, plus message splitting.
 */

import { describe, it, expect } from "vitest";
import {
  formatForWhatsApp,
  formatForTelegram,
  formatForEmail,
  splitMessage,
} from "./formatter.js";

describe("formatForWhatsApp", () => {
  it("should convert **bold** to *bold*", () => {
    expect(formatForWhatsApp("This is **bold** text")).toBe(
      "This is *bold* text",
    );
  });

  it("should convert ## Header to *Header*", () => {
    expect(formatForWhatsApp("## My Header")).toBe("*My Header*");
  });

  it("should convert ### Header to *Header*", () => {
    expect(formatForWhatsApp("### Sub Header")).toBe("*Sub Header*");
  });

  it("should handle multiple bold segments", () => {
    expect(formatForWhatsApp("**one** and **two**")).toBe("*one* and *two*");
  });

  it("should keep bullets as-is", () => {
    expect(formatForWhatsApp("- Item 1\n- Item 2")).toBe("- Item 1\n- Item 2");
  });

  it("should return empty string for empty input", () => {
    expect(formatForWhatsApp("")).toBe("");
  });

  it("should pass through text with no markdown", () => {
    const text = "Hello, this is plain text.";
    expect(formatForWhatsApp(text)).toBe(text);
  });

  it("should convert __italic__ to _italic_", () => {
    expect(formatForWhatsApp("This is __italic__ text")).toBe(
      "This is _italic_ text",
    );
  });

  it("keeps inline code literal: no tag strip, no bold/italic inside (audit round 3)", () => {
    expect(
      formatForWhatsApp(
        "🔐 Si confirmas: `gmail_send(to: Sam <user50@example.com>, subject: **Q3**)` ok",
      ),
    ).toBe(
      "🔐 Si confirmas: ```gmail_send(to: Sam <user50@example.com>, subject: **Q3**)``` ok",
    );
    expect(formatForWhatsApp("borra `src/__init__.py` y **ya**")).toBe(
      "borra ```src/__init__.py``` y *ya*",
    );
    expect(formatForWhatsApp("```\na&b<c>@x.mx __x__\n```")).toBe(
      "a&b<c>@x.mx __x__\n",
    );
  });
});

describe("formatForTelegram", () => {
  it("should convert **bold** to <b>bold</b>", () => {
    const result = formatForTelegram("This is **bold** text");
    expect(result).toHaveLength(1);
    expect(result[0]).toContain("<b>bold</b>");
  });

  it("should convert ## Header to <b>Header</b>", () => {
    const result = formatForTelegram("## My Header");
    expect(result).toHaveLength(1);
    expect(result[0]).toContain("<b>My Header</b>");
  });

  it("should not escape dots and exclamation marks", () => {
    const result = formatForTelegram("Price is $10.00!");
    expect(result[0]).not.toContain("\\.");
    expect(result[0]).not.toContain("\\!");
    expect(result[0]).toContain("10.00!");
  });

  it("should not escape parentheses", () => {
    const result = formatForTelegram("Hello (world)");
    expect(result[0]).not.toContain("\\(");
    expect(result[0]).toContain("(world)");
  });

  it("should escape HTML entities", () => {
    const result = formatForTelegram("A < B & C > D");
    expect(result[0]).toContain("&lt;");
    expect(result[0]).toContain("&amp;");
    expect(result[0]).toContain("&gt;");
  });

  it("should strip LLM backslash artifacts", () => {
    const result = formatForTelegram("Hello \\*world\\* and \\(test\\)");
    expect(result[0]).not.toContain("\\*");
    expect(result[0]).not.toContain("\\(");
  });

  it("should handle header with nested bold", () => {
    const result = formatForTelegram("### 📧 **REPORTES ACTIVOS**");
    expect(result[0]).toContain("<b>");
    expect(result[0]).not.toContain("**");
  });

  it("should return array with single element for short text", () => {
    expect(formatForTelegram("Hello")).toHaveLength(1);
  });

  it("should return empty-ish result for empty input", () => {
    const result = formatForTelegram("");
    expect(result).toHaveLength(1);
    expect(result[0]).toBe("");
  });

  it("should split text over 4096 chars", () => {
    const paragraph = "A".repeat(2000);
    const longText = `**Bold header**\n\n${paragraph}\n\n${paragraph}\n\n${paragraph}`;
    const result = formatForTelegram(longText);
    expect(result.length).toBeGreaterThan(1);
    for (const chunk of result) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
    }
  });

  // Task 8964 (2026-09-01): a ```bash block with "# 1. …" comment lines reached
  // Telegram as ``<code>bash … <b>1. …</b> … </code>`` — the fence paired with
  // the closing fence as ONE inline span and the header rule ran inside it.
  describe("code spans are literal", () => {
    it("renders a fenced block as <pre> with the fence and language tag dropped", () => {
      const [out] = formatForTelegram("Run:\n```bash\nls -la\n```\ndone");
      expect(out).toBe("Run:\n<pre>ls -la</pre>\ndone");
    });

    it("runs no markdown rule inside a fenced block", () => {
      const [out] = formatForTelegram(
        "```bash\n# 1. Instalar el service:\ncp a b && systemctl enable --now x\n**not bold** *.ts ~~keep~~\n```",
      );
      expect(out).toBe(
        "<pre># 1. Instalar el service:\ncp a b &amp;&amp; systemctl enable --now x\n**not bold** *.ts ~~keep~~</pre>",
      );
      expect(out).not.toContain("`");
      expect(out).not.toContain("<b>");
    });

    it("escapes HTML inside a fenced block exactly once", () => {
      const [out] = formatForTelegram("```\na < b && c > d\n```");
      expect(out).toBe("<pre>a &lt; b &amp;&amp; c &gt; d</pre>");
    });

    it("keeps a Caddy block with braces and a systemd [Unit] header intact", () => {
      const [out] = formatForTelegram(
        "```\n[Unit]\nDescription=Trustr API\n```\n```\napi.example.com {\n    reverse_proxy localhost:3010\n}\n```",
      );
      expect(out).toBe(
        "<pre>[Unit]\nDescription=Trustr API</pre>\n<pre>api.example.com {\n    reverse_proxy localhost:3010\n}</pre>",
      );
    });

    it("does not italicize or bold inside inline code", () => {
      const [out] = formatForTelegram("Edit `src/*.ts` and `**/*.js` now");
      expect(out).toBe(
        "Edit <code>src/*.ts</code> and <code>**/*.js</code> now",
      );
    });

    it("still converts markdown around the code spans", () => {
      const [out] = formatForTelegram(
        "## Deploy\n\n**Step** `npm run build`\n```\nx\n```\n*done*",
      );
      expect(out).toBe(
        "<b>Deploy</b>\n\n<b>Step</b> <code>npm run build</code>\n<pre>x</pre>\n<i>done</i>",
      );
    });

    it("closes and reopens <pre> when a fenced block straddles the 4096 split", () => {
      const line = "x".repeat(80) + "\n";
      const chunks = formatForTelegram("```\n" + line.repeat(70) + "```");
      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) {
        expect(c.length).toBeLessThanOrEqual(4096);
        expect((c.match(/<pre>/g) ?? []).length).toBe(
          (c.match(/<\/pre>/g) ?? []).length,
        );
      }
      expect(chunks[0].endsWith("</pre>")).toBe(true);
      expect(chunks[1].startsWith("<pre>")).toBe(true);
    });

    it("leaves an unclosed fence alone instead of pairing it across lines", () => {
      const [out] = formatForTelegram("```bash\nls\nno closing fence");
      expect(out).toBe("```bash\nls\nno closing fence");
    });
  });

  describe("tables become lines", () => {
    it("two columns: header once, then one line per row", () => {
      const [out] = formatForTelegram(
        "| Concepto | Valor |\n|:---|---:|\n| Renta | 10 |\n| Luz | 20 |",
      );
      expect(out).toBe("Concepto: Valor\n<b>Renta</b>: 10\n<b>Luz</b>: 20");
    });

    it("three columns: one block per row, an empty cell prints nothing", () => {
      const [out] = formatForTelegram(
        "| Tarea | Estado | Fecha |\n|---|---|---|\n| A | lista | lunes |\n| B | | martes |",
      );
      expect(out).toBe(
        "<b>A</b>\nEstado: lista\nFecha: lunes\n\n<b>B</b>\nFecha: martes",
      );
    });

    it("three columns followed by a sentence with a link", () => {
      const [out] = formatForTelegram(
        "| Tarea | Estado | Fecha |\n|---|---|---|\n| Informe | | lunes |\n| Pago | listo | martes |\n\nDetalle en [el sitio](https://example.com/a_b?x=1&y=2).",
      );
      expect(out).toBe(
        "<b>Informe</b>\nFecha: lunes\n\n<b>Pago</b>\nEstado: listo\nFecha: martes\n\n" +
          'Detalle en <a href="https://example.com/a_b?x=1&amp;y=2">el sitio</a>.',
      );
    });

    it("five columns, without outer pipes", () => {
      const [out] = formatForTelegram(
        "a | b | c | d | e\n--|--|--|--|--\n1 | 2 | 3 | 4 | 5",
      );
      expect(out).toBe("<b>1</b>\nb: 2\nc: 3\nd: 4\ne: 5");
    });

    it("converts bold, inline code holding a pipe, and links inside cells", () => {
      const [out] = formatForTelegram(
        "| N | Cmd | Ref |\n|---|---|---|\n| **uno** | `a | b` | [**doc** x](https://x.com/a_b) |\n| `c|d` | **si** | no |",
      );
      expect(out).toBe(
        '<b>uno</b>\nCmd: <code>a | b</code>\nRef: <a href="https://x.com/a_b"><b>doc</b> x</a>\n\n' +
          "<b><code>c|d</code></b>\nCmd: <b>si</b>\nRef: no",
      );
    });

    it("pairs no asterisk across cells", () => {
      const [out] = formatForTelegram("| N* | V |\n|---|---|\n| a* | 5* |");
      expect(out).toBe("N*: V\n<b>a*</b>: 5*");
    });

    it("ragged rows keep every text", () => {
      const [wide] = formatForTelegram(
        "| a | b | c |\n|---|---|---|\n| 1 |\n| 2 | 3 | 4 | extra |",
      );
      expect(wide).toBe("<b>1</b>\n\n<b>2</b>\nb: 3\nc: 4\nextra");
      const [two] = formatForTelegram(
        "| a | b |\n|---|---|\n| 1 |\n| 2 | 3 | extra |\n| | 9 |",
      );
      expect(two).toBe("a: b\n<b>1</b>\n<b>2</b>: 3: extra\n9");
    });

    it("leaves a block without separator row or body row unchanged", () => {
      for (const text of [
        "| a | b |\n| 1 | 2 |\n| 3 | 4 |",
        "| a | b |\n|---|---|",
        "| a | b |\n|---|---|\n\ntexto",
      ]) {
        expect(formatForTelegram(text)).toEqual([text]);
      }
    });

    it("does not take a rule line without a pipe for a separator row", () => {
      expect(formatForTelegram("a | b\n---\nc | d")).toEqual(["a | b\nc | d"]);
    });

    it("leaves a table inside a code fence literal", () => {
      const table = "| a | b |\n|---|---|\n| 1 | 2 |";
      expect(formatForTelegram("```\n" + table + "\n```")).toEqual([
        `<pre>${table}</pre>`,
      ]);
    });

    it("converts two tables and keeps the blank lines around them", () => {
      const [out] = formatForTelegram(
        "Antes\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nEntre\n\n| c | d |\n|---|---|\n| 3 | 4 |\n\nFin",
      );
      expect(out).toBe(
        "Antes\n\na: b\n<b>1</b>: 2\n\nEntre\n\nc: d\n<b>3</b>: 4\n\nFin",
      );
    });
  });

  describe("links", () => {
    it("delivers the url intact, escaped for the attribute", () => {
      const [out] = formatForTelegram(
        '*ver* [el **doc**](https://x.com/a_b*c*?q=1&r=**z**&s="t") y *ya*',
      );
      expect(out).toBe(
        '<i>ver</i> <a href="https://x.com/a_b*c*?q=1&amp;r=**z**&amp;s=&quot;t&quot;">el <b>doc</b></a> y <i>ya</i>',
      );
    });

    it("keeps balanced parentheses in the url", () => {
      const [out] = formatForTelegram("([w](http://x.org/Foo_(bar)))");
      expect(out).toBe('(<a href="http://x.org/Foo_(bar)">w</a>)');
    });

    it("leaves any other scheme untouched", () => {
      for (const text of [
        "[x](javascript:alert)",
        "[x](tg://user?id=1)",
        "[x](/ruta)",
      ]) {
        expect(formatForTelegram(text)).toEqual([text]);
      }
    });

    it("leaves a url too long for one tag as text, in valid chunks", () => {
      const chunks = formatForTelegram(`[x](https://x.com/${"a".repeat(5000)})`);
      expect(chunks.join("")).toBe(`[x](https://x.com/${"a".repeat(5000)})`);
    });
  });

  describe("rule lines", () => {
    it("removes them and keeps one gap", () => {
      expect(formatForTelegram("a\n\n---\n\nb\n***\nc\n_ _ _\n\nd")).toEqual([
        "a\n\nb\nc\n\nd",
      ]);
      expect(formatForTelegram("---\n\na\n\n---")).toEqual(["a"]);
      expect(formatForTelegram("---\nlisto")).toEqual(["listo"]);
    });

    it("sends a reply that would format to nothing as its text", () => {
      for (const text of [
        "---",
        "---\n\n***",
        "| | |\n|---|---|\n| | |",
        "```\n\n```",
      ]) {
        expect(formatForTelegram(text)).toEqual([text]);
      }
      expect(formatForTelegram("-".repeat(5000)).join("")).toBe(
        "-".repeat(5000),
      );
    });

    it("leaves one inside a code fence", () => {
      expect(formatForTelegram("```\na\n---\nb\n```")).toEqual([
        "<pre>a\n---\nb</pre>",
      ]);
    });
  });

  describe("every chunk is valid alone", () => {
    const expectValid = (chunks: string[]): void => {
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(4096);
        const open: string[] = [];
        for (const [, slash, name] of chunk.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
          if (slash) expect(open.pop()).toBe(name);
          else open.push(name);
        }
        expect(open).toEqual([]);
        const bare = chunk.replace(/<\/?[a-z]+(?: href="[^"<>]*")?>/g, "");
        expect(bare).not.toMatch(/[<>]|&(?!(?:amp|lt|gt|quot);)/);
        expect(bare.trim()).not.toBe("");
      }
    };

    it("with many links and a wide table", () => {
      const url = "https://example.com/una/ruta/larga?a=1&b=2";
      const row = `| **n** | [Un texto. Con punto](${url}) | \`x|y\` | d | e |\n`;
      const chunks = formatForTelegram(
        `[Uno. Dos](${url}) `.repeat(90) +
          "\n\n| a | b | c | d | e |\n|---|---|---|---|---|\n" +
          row.repeat(60),
      );
      expectValid(chunks);
      const all = chunks.join("\n");
      expect(all.match(/<code>x\|y<\/code>/g)).toHaveLength(60);
      expect(all).not.toContain("](");
    });

    it("wherever a hard cut falls: tag, entity, link text, emoji", () => {
      for (let pad = 3900; pad < 4100; pad++) {
        const chunks = formatForTelegram(
          `${"x".repeat(pad)}[a&b](https://x.com/?a=1&b=2)**<😀>**${"y".repeat(300)}`,
        );
        expectValid(chunks);
        for (const c of chunks) expect(c).not.toMatch(/\p{Surrogate}/u);
      }
    });

    it("sends no blank chunk for runs of blank lines or spaces", () => {
      const long = "x".repeat(4500);
      for (const gap of ["\n\n\n", "\n\n\n\n\n", "\n  \n\n", " ".repeat(9000)]) {
        const chunks = formatForTelegram(`${gap}${long}${gap}${long}${gap}`);
        expectValid(chunks);
        expect(chunks.join("").replace(/\s/g, "")).toBe(long + long);
      }
    });

    it("keeps <pre> open past a skipped blank head", () => {
      // Two blank lines: the first cut falls right after the opening tag
      const chunks = formatForTelegram(
        "```\n\n\n" + ("x".repeat(80) + "\n").repeat(62) + "```",
      );
      expectValid(chunks);
      expect(chunks).toHaveLength(2);
      for (const c of chunks) expect(c).toMatch(/^<pre>[x\n]+<\/pre>$/);
    });

    it("reopens a link and its bold when the cut falls inside the text", () => {
      const chunks = formatForTelegram(
        `[**${"x".repeat(5000)}**](https://x.com/a)`,
      );
      expectValid(chunks);
      expect(chunks[1].startsWith('<a href="https://x.com/a"><b>x')).toBe(true);
    });

    it("sends no empty <pre> when the block ends at the cut", () => {
      for (let size = 4000; size < 4100; size++) {
        expectValid(
          formatForTelegram(
            "```\n" + "x".repeat(size) + "\n```\n" + "y".repeat(200),
          ),
        );
      }
    });
  });
});

describe("formatForEmail", () => {
  it("should strip **bold** markers", () => {
    expect(formatForEmail("This is **bold** text")).toBe("This is bold text");
  });

  it("should strip ## header markers", () => {
    expect(formatForEmail("## My Header")).toBe("My Header");
  });

  it("should strip single-asterisk italics", () => {
    expect(formatForEmail("an *italic* word")).toBe("an italic word");
  });

  it("should strip inline code backticks", () => {
    expect(formatForEmail("run `npm test` now")).toBe("run npm test now");
  });

  it("should keep code fence contents and drop the fences", () => {
    expect(formatForEmail("```js\nconst x = 1;\n```")).toBe("const x = 1;");
  });

  it("should convert links to text (url)", () => {
    expect(formatForEmail("see [docs](https://x.com)")).toBe(
      "see docs (https://x.com)",
    );
  });

  it("should leave bullet lists readable", () => {
    expect(formatForEmail("- one\n- two")).toBe("- one\n- two");
  });

  it("should return empty string for empty input", () => {
    expect(formatForEmail("")).toBe("");
  });
});

describe("splitMessage", () => {
  it("should return single element for short text", () => {
    expect(splitMessage("Hello", 100)).toEqual(["Hello"]);
  });

  it("should split at paragraph boundaries", () => {
    const text = "Paragraph 1\n\nParagraph 2\n\nParagraph 3";
    const result = splitMessage(text, 25);
    expect(result.length).toBeGreaterThan(1);
    expect(result[0]).toContain("Paragraph 1");
  });

  it("should split at sentence boundaries when paragraph exceeds limit", () => {
    const text = "First sentence. Second sentence. Third sentence.";
    const result = splitMessage(text, 30);
    expect(result.length).toBeGreaterThan(1);
  });

  it("should hard-split single long word exceeding limit", () => {
    const text = "A".repeat(200);
    const result = splitMessage(text, 50);
    expect(result.length).toBe(4);
    for (const chunk of result) {
      expect(chunk.length).toBeLessThanOrEqual(50);
    }
  });

  it("should handle text exactly at limit", () => {
    const text = "A".repeat(100);
    expect(splitMessage(text, 100)).toEqual([text]);
  });
});
