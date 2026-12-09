// Renders docs/USER_GUIDE.md to apps/web/public/docs.html, the page behind the sidebar's "Docs" link.
//
//   npm run docs         write the page
//   npm run docs:check   fail if the committed page differs from what the guide renders to (CI)
//
// Why a generator and not a hand-written page like /privacy and /terms: those two are legal text
// that changes rarely and deliberately. The user guide is documentation that changes with the
// product, and a second hand-maintained copy of it would be wrong within a release. The guide stays
// the single source; the page is its rendering; CI refuses a guide edit that was not re-rendered.
//
// Why it runs here and not inside the web image build: apps/web/Dockerfile copies only `packages`
// and `apps/web`, so docs/ does not exist in that build context. The output is committed instead.
//
// No markdown dependency, on purpose. The guide uses a small subset, a parser would add supply-chain
// surface to a repository whose dependency gate is a release criterion, and a strict renderer can do
// something a general one cannot: REFUSE what it does not understand. A link, an image or a numbered
// list added to the guide stops the build with a message instead of silently rendering as literal
// punctuation on a public page. Extend the renderer when the guide needs more.
//
// The output is deterministic (no timestamps), which is what makes --check meaningful.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../docs/USER_GUIDE.md", import.meta.url));
const OUT = fileURLToPath(new URL("../apps/web/public/docs.html", import.meta.url));
const check = process.argv.includes("--check");

class Unsupported extends Error {}
const fail = (line, why) => {
  throw new Unsupported(`docs/USER_GUIDE.md:${line}: ${why}. scripts/build-docs.mjs renders only the constructs the guide used when it was written; extend it rather than let this render as literal text.`);
};

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Inline: `code`, **bold**, *italic*. Code spans are cut out first so nothing inside them is touched. */
function inline(text, line) {
  const out = text
    .split(/(`[^`]+`)/)
    .map((part, i) => {
      if (i % 2) return `<code>${esc(part.slice(1, -1))}</code>`;
      const html = esc(part).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\*([^*]+)\*/g, "<em>$1</em>");
      if (html.includes("*")) fail(line, "an unmatched or nested `*`");
      return html;
    })
    .join("");
  if (text.includes("`") && (text.match(/`/g) ?? []).length % 2) fail(line, "an unclosed backtick");
  return out;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function render(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const body = [];
  const toc = [];
  const ids = new Set();
  let title = null;
  let lede = null;
  let i = 0;

  // Constructs the renderer deliberately does not support.
  lines.forEach((l, n) => {
    if (/^```/.test(l)) fail(n + 1, "a fenced code block");
    if (/^>/.test(l)) fail(n + 1, "a blockquote");
    if (/^\s*\d+\.\s/.test(l)) fail(n + 1, "an ordered list");
    if (/^\s{2,}-\s/.test(l)) fail(n + 1, "a nested list");
    if (/!\[|\]\(/.test(l)) fail(n + 1, "a link or an image");
    if (/<[a-zA-Z/]/.test(l.replace(/`[^`]*`/g, ""))) fail(n + 1, "raw HTML");
  });

  while (i < lines.length) {
    const line = lines[i];
    const n = i + 1;

    if (!line.trim()) {
      i++;
      continue;
    }

    const heading = /^(#{1,3}) (.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2].trim();
      if (level === 1) {
        if (title) fail(n, "a second level-1 heading");
        title = text;
        body.push(`<h1>${inline(text, n)}</h1>`);
      } else {
        const id = slug(text);
        if (ids.has(id)) fail(n, `a duplicate heading id "${id}"`);
        ids.add(id);
        if (level === 2) toc.push({ id, text });
        body.push(`<h${level} id="${id}">${inline(text, n)}</h${level}>`);
      }
      i++;
      continue;
    }

    // A table: a header row, a separator row, then body rows.
    if (line.startsWith("|")) {
      const rows = [];
      const start = n;
      while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
      if (rows.length < 3 || !/^\|[\s:|-]+\|$/.test(rows[1])) fail(start, "a table without a header separator row");
      const cells = (r) => r.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const head = cells(rows[0]);
      const tr = (r, tag, at) => {
        const c = cells(r);
        if (c.length !== head.length) fail(at, `a table row with ${c.length} cells under a ${head.length}-cell header`);
        return `<tr>${c.map((x) => `<${tag}>${inline(x, at)}</${tag}>`).join("")}</tr>`;
      };
      body.push(
        `<table>\n<thead>${tr(rows[0], "th", start)}</thead>\n<tbody>\n${rows.slice(2).map((r, k) => tr(r, "td", start + 2 + k)).join("\n")}\n</tbody>\n</table>`,
      );
      continue;
    }

    // A bullet list. A continuation line is indented by two spaces; the list ends at a blank line.
    if (/^- /.test(line)) {
      const items = [];
      const start = n;
      while (i < lines.length && lines[i].trim()) {
        if (/^- /.test(lines[i])) items.push(lines[i].slice(2).trim());
        else if (/^ {2}\S/.test(lines[i]) && items.length) items[items.length - 1] += ` ${lines[i].trim()}`;
        else fail(i + 1, "text in a list that is neither an item nor a two-space continuation");
        i++;
      }
      body.push(`<ul>\n${items.map((t) => `<li>${inline(t, start)}</li>`).join("\n")}\n</ul>`);
      continue;
    }

    // An indented code block (four spaces), used for the sample link.
    if (/^ {4}\S/.test(line)) {
      const code = [];
      while (i < lines.length && (/^ {4}/.test(lines[i]) || !lines[i].trim())) code.push(lines[i++].slice(4));
      while (code.length && !code[code.length - 1].trim()) code.pop();
      body.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }

    // A paragraph.
    const para = [];
    const start = n;
    while (i < lines.length && lines[i].trim() && !/^(#{1,3} |- |\|)/.test(lines[i]) && !/^ {4}\S/.test(lines[i])) para.push(lines[i++].trim());
    const html = `<p>${inline(para.join(" "), start)}</p>`;
    // The guide's opening paragraph is its summary: styled as the lede, and the table of contents follows it.
    if (title && lede === null) {
      lede = html.replace("<p>", '<p class="lede">');
      body.push(lede, "@@TOC@@");
    } else body.push(html);
  }

  if (!title) fail(1, "no level-1 heading");
  if (!toc.length) fail(1, "no level-2 headings, so no contents to build");
  const nav = `<nav class="toc" aria-label="Contents">\n<ul>\n${toc.map((t) => `<li><a href="#${t.id}">${inline(t.text, 0)}</a></li>`).join("\n")}\n</ul>\n</nav>`;
  return { title, html: body.join("\n\n").replace("@@TOC@@", nav) };
}

/** Indents the body to sit inside <main>. Lines inside a <pre> are left alone: whitespace there is content. */
function indent(html) {
  let inPre = false;
  return html
    .split("\n")
    .map((l) => {
      const out = inPre || !l ? l : `      ${l}`;
      if (l.includes("<pre>")) inPre = true;
      if (l.includes("</pre>")) inPre = false;
      return out;
    })
    .join("\n");
}

let html;
try {
  ({ html } = render(await readFile(SRC, "utf8")));
} catch (error) {
  // A guide the renderer cannot represent is a failed build with one readable line, not a stack trace.
  if (!(error instanceof Unsupported)) throw error;
  console.error(error.message);
  process.exit(1);
}

const page = `<!doctype html>
<!-- Generated by scripts/build-docs.mjs from docs/USER_GUIDE.md. Do not edit this file:
     edit the guide and run \`npm run docs\`. CI fails if the two disagree. -->
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="index, follow" />
    <title>User guide — Litho Vault</title>
    <meta
      name="description"
      content="How to connect a wallet, create a vault, send, approve and execute, and keep a Litho Vault safe."
    />
    <link rel="icon" href="/favicon-32.png" sizes="32x32" />
    <link rel="stylesheet" href="/privacy.css" />
  </head>
  <body>
    <main>
      <p class="back"><a href="/">← Open Litho Vault</a></p>

${indent(html)}

      <footer>
        <p>
          Litho Vault · <a href="https://lithovault.ai/">lithovault.ai</a> · See also the
          <a href="/privacy">Privacy Policy</a> and the <a href="/terms">Terms of Use</a>.
        </p>
      </footer>
    </main>
  </body>
</html>
`;

if (check) {
  let current = "";
  try {
    current = await readFile(OUT, "utf8");
  } catch {
    // a missing page is a mismatch like any other
  }
  if (current !== page) {
    console.error("apps/web/public/docs.html does not match docs/USER_GUIDE.md.\nThe guide was edited without re-rendering the page: run `npm run docs` and commit the result.");
    process.exit(1);
  }
  console.log("docs.html matches docs/USER_GUIDE.md");
} else {
  await writeFile(OUT, page);
  console.log(`wrote ${OUT.replace(/^.*\/apps\//, "apps/")} (${page.length} bytes)`);
}
