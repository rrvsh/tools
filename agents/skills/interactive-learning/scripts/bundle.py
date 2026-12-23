"""Inline the skill's feedback controls in a fresh, trusted HTML document."""

import argparse
import re
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("source", type=Path)
parser.add_argument("output", type=Path)
args = parser.parse_args()

marker = "<!-- interactive-learning:feedback -->"
html = args.source.read_text(encoding="utf-8")
if html.count(marker) != 1 or not re.match(r"\s*</body\s*>", html.partition(marker)[2], re.IGNORECASE):
    parser.error(f"expected exactly one {marker} immediately before </body>")

assets = Path(__file__).resolve().parent.parent / "assets"
css = (assets / "feedback.css").read_text(encoding="utf-8")
js = (assets / "feedback.js").read_text(encoding="utf-8")
try:
    with args.output.open("x", encoding="utf-8") as output:
        output.write(html.replace(marker, f"<style>\n{css}</style>\n<script>\n{js}</script>"))
except FileExistsError:
    parser.error(f"output already exists: {args.output}")
