#!/usr/bin/env bash
# Rebuilds the PDF beside each Autha review reply.
#
# These PDFs go into the submission package (scripts/audit-package.sh copies them), so a PDF left
# behind when its Markdown changed ships a claim we have already corrected. That nearly happened
# once: the LVT-R2 reply was corrected to say the chain-9005 scan had been run while its PDF still
# said it had not. Rebuild them whenever the Markdown changes.
set -euo pipefail
cd "$(dirname "$0")/.."

CHROME="${CHROME:-/opt/pw-browsers/chromium}"
[ -x "$CHROME" ] || CHROME="$(command -v chromium || command -v chromium-browser)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Embedded as a header rather than --css: pandoc resolves a --css path relative to the working
# directory, not the output, so the stylesheet silently did not apply.
cat > "$work/style.html" <<'CSS'
<style>
body { font: 11pt/1.5 Georgia, "Times New Roman", serif; max-width: 42em; margin: 0 auto; color: #111; }
h1 { font-size: 20pt; border-bottom: 2px solid #222; padding-bottom: .3em; }
h2 { font-size: 14pt; margin-top: 1.6em; border-bottom: 1px solid #bbb; padding-bottom: .2em; }
h3 { font-size: 12pt; margin-top: 1.3em; }
code, pre { font-family: "DejaVu Sans Mono", monospace; font-size: 9pt; }
pre { background: #f6f6f6; border: 1px solid #ddd; padding: .6em; white-space: pre-wrap; word-wrap: break-word; }
table { border-collapse: collapse; width: 100%; font-size: 10pt; margin: 1em 0; }
th, td { border: 1px solid #bbb; padding: .35em .5em; text-align: left; vertical-align: top; }
th { background: #eee; }
blockquote { border-left: 3px solid #bbb; margin-left: 0; padding-left: 1em; color: #444; }
h1, h2, h3 { page-break-after: avoid; }
table, pre, blockquote { page-break-inside: avoid; }
</style>
CSS

for doc in "$@"; do
  src="docs/$doc.md"
  [ -f "$src" ] || { echo "no such document: $src" >&2; exit 1; }
  title="$(sed -n 's/^# //p' "$src" | head -1)"
  pandoc "$src" --standalone --from=gfm --metadata title="$title" \
    --include-in-header="$work/style.html" --embed-resources -o "$work/$doc.html"
  "$CHROME" --headless --no-sandbox --disable-gpu --no-pdf-header-footer \
    --print-to-pdf="$PWD/docs/$doc.pdf" "$work/$doc.html" 2>/dev/null
  echo "docs/$doc.pdf  ($(wc -c < "docs/$doc.pdf") bytes)"
done
