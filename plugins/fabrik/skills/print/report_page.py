"""Builds an executive report's page from its Markdown, for print_pdf to print.

Usage: python3 report_page.py <report.md> <report.html> --for=<audience> --by=<name> --read-at=<when>
       --owner=<name> [--brand=<brand.json>]

The page carries the report's header lines, and its style inlined from report.css. The fabrik command
gives the page's look in the brand file: its style, after report.css, the business's logo above the
title where it keeps one, and the product's name, fabrik or Beagle, in the "Read from" line. Without
it the page has the plain style. A figure block, a line starting with <, passes through as it is
written.
"""
import argparse
import html
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from a4 import brand_style, product_of, read_brand  # noqa: E402
from md_page import convert, inline  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source"); ap.add_argument("out")
    ap.add_argument("--for", dest="audience", required=True)
    ap.add_argument("--by", dest="author", required=True)
    ap.add_argument("--read-at", dest="read_at", required=True)
    ap.add_argument("--owner", required=True)
    ap.add_argument("--brand", default="")
    args = ap.parse_args()
    if os.path.exists(args.out):
        sys.exit(f"{args.out} already exists. Name a new file; nothing is replaced.")
    with open(args.source, encoding="utf-8") as f:
        title, body = convert(f.read())
    if not title:
        sys.exit("the report has no title: start it with a '# ' heading")
    with open(os.path.join(HERE, "report.css"), encoding="utf-8") as f:
        css = f.read()
    brand = read_brand(args.brand)
    product = product_of(brand)
    # fabrik names itself an organisational knowledge base; Beagle keeps one person's own life.
    read_from = "fabrik (organisational knowledge base)" if product == "fabrik" else product
    page = f'''<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html.escape(title)}</title>
<style>
{css}
</style>{brand_style(brand)}
</head>
<body>
<main>
  {brand["logo"] if brand else ""}<h1>{inline(title)}</h1>
  <p class="meta"><strong>Prepared for:</strong> {html.escape(args.audience)}<br>
  <strong>Prepared by:</strong> {html.escape(args.author)}<br>
  <strong>Read from {read_from}:</strong> {html.escape(args.read_at)}<br>
  <strong>Project owner:</strong> {html.escape(args.owner)}</p>
{chr(10).join("  " + b for b in body)}
</main>
</body>
</html>
'''
    with open(args.out, "w", encoding="utf-8", newline="\n") as f:
        f.write(page)
    print(f"written {args.out}; {len(body)} blocks; {'brand' if brand else 'plain'} style")


if __name__ == "__main__":
    main()
