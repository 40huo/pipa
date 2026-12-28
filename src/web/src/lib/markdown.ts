// 纯 Markdown <-> TipTap HTML 双向轻量保真转换（确保文档底层永远是纯净可读的 Markdown）

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineMdToHtml(text: string): string {
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  out = out.replace(/~~([^~]+)~~/g, "<s>$1</s>");
  return out;
}

export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // 保留 HTML 注释（如 <!-- human-locked -->）以安全段落占位不丢失
    if (/^\s*<!--.*-->\s*$/.test(line)) {
      blocks.push(`<p><code>${escapeHtml(line.trim())}</code></p>`);
      i++;
      continue;
    }

    // Fenced code block
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      blocks.push("<hr />");
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const lvl = heading[1]!.length;
      blocks.push(`<h${lvl}>${inlineMdToHtml(heading[2]!)}</h${lvl}>`);
      i++;
      continue;
    }

    if (line.startsWith("> ")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.startsWith("> ")) {
        quoteLines.push(inlineMdToHtml(lines[i]!.slice(2)));
        i++;
      }
      blocks.push(`<blockquote><p>${quoteLines.join("<br />")}</p></blockquote>`);
      continue;
    }

    // Task list
    if (/^\s*-\s+\[([ xX])\]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*-\s+\[([ xX])\]\s+/.test(lines[i]!)) {
        const m = lines[i]!.match(/^\s*-\s+\[([ xX])\]\s+(.*)$/)!;
        const checked = m[1]!.toLowerCase() === "x";
        items.push(
          `<li data-type="taskItem" data-checked="${checked ? "true" : "false"}"><p>${inlineMdToHtml(m[2]!)}</p></li>`,
        );
        i++;
      }
      blocks.push(`<ul data-type="taskList">${items.join("")}</ul>`);
      continue;
    }

    // Bullet list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        const text = lines[i]!.replace(/^\s*[-*]\s+/, "");
        items.push(`<li><p>${inlineMdToHtml(text)}</p></li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        const text = lines[i]!.replace(/^\s*\d+\.\s+/, "");
        items.push(`<li><p>${inlineMdToHtml(text)}</p></li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    const paraLines: string[] = [inlineMdToHtml(line)];
    i++;
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^(#{1,3}\s+|>\s+|```|---+$|\s*[-*]\s+|\s*\d+\.\s+)/.test(lines[i]!)
    ) {
      paraLines.push(inlineMdToHtml(lines[i]!));
      i++;
    }
    blocks.push(`<p>${paraLines.join("<br />")}</p>`);
  }

  return blocks.join("") || "<p></p>";
}

function inlineNodeToMd(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? "";
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === "br") return "\n";
  const inner = Array.from(el.childNodes).map(inlineNodeToMd).join("");
  if (tag === "strong" || tag === "b") return `**${inner}**`;
  if (tag === "em" || tag === "i") return `*${inner}*`;
  if (tag === "s" || tag === "del") return `~~${inner}~~`;
  if (tag === "code") {
    if (/^<!--.*-->$/.test(inner.trim())) return inner.trim();
    return `\`${inner}\``;
  }
  return inner;
}

export function htmlToMarkdown(html: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");
  const blocks: string[] = [];

  for (const child of Array.from(doc.body.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === "h1") {
      blocks.push(`# ${Array.from(child.childNodes).map(inlineNodeToMd).join("").trim()}`);
    } else if (tag === "h2") {
      blocks.push(`## ${Array.from(child.childNodes).map(inlineNodeToMd).join("").trim()}`);
    } else if (tag === "h3") {
      blocks.push(`### ${Array.from(child.childNodes).map(inlineNodeToMd).join("").trim()}`);
    } else if (tag === "hr") {
      blocks.push("---");
    } else if (tag === "pre") {
      const text = child.textContent ?? "";
      blocks.push("```\n" + text.replace(/\n$/, "") + "\n```");
    } else if (tag === "blockquote") {
      const text = Array.from(child.children)
        .map((p) => Array.from(p.childNodes).map(inlineNodeToMd).join(""))
        .join("\n");
      blocks.push(
        text
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n"),
      );
    } else if (tag === "ul") {
      const isTask = child.getAttribute("data-type") === "taskList";
      const lines: string[] = [];
      for (const li of Array.from(child.children)) {
        const text = Array.from(li.childNodes)
          .filter((n) => (n as HTMLElement).tagName?.toLowerCase() !== "label")
          .map((n) =>
            n.nodeType === Node.ELEMENT_NODE &&
            (n as HTMLElement).tagName.toLowerCase() === "p"
              ? Array.from(n.childNodes).map(inlineNodeToMd).join("")
              : inlineNodeToMd(n),
          )
          .join("")
          .trim();
        if (isTask) {
          const checked = li.getAttribute("data-checked") === "true";
          lines.push(`- [${checked ? "x" : " "}] ${text}`);
        } else {
          lines.push(`- ${text}`);
        }
      }
      blocks.push(lines.join("\n"));
    } else if (tag === "ol") {
      const lines: string[] = [];
      let idx = 1;
      for (const li of Array.from(child.children)) {
        const text = Array.from(li.childNodes)
          .map((n) =>
            n.nodeType === Node.ELEMENT_NODE &&
            (n as HTMLElement).tagName.toLowerCase() === "p"
              ? Array.from(n.childNodes).map(inlineNodeToMd).join("")
              : inlineNodeToMd(n),
          )
          .join("")
          .trim();
        lines.push(`${idx++}. ${text}`);
      }
      blocks.push(lines.join("\n"));
    } else if (tag === "p") {
      const text = Array.from(child.childNodes).map(inlineNodeToMd).join("");
      if (text.trim()) blocks.push(text);
    }
  }

  return `${blocks.join("\n\n")}\n`;
}
