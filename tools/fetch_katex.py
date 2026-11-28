# -*- coding: utf-8 -*-
"""Fetch the KaTeX distribution files used by the plugin's HTML renderer."""
import pathlib
import re

import requests

BASE = "https://unpkg.com/katex@0.16.22/dist/"
OUT = pathlib.Path(__file__).resolve().parents[1] / "assets" / "katex"


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for rel in ("katex.min.css", "katex.min.js", "contrib/auto-render.min.js"):
        response = requests.get(BASE + rel, timeout=60)
        response.raise_for_status()
        target = OUT / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(response.content)
        print(rel, len(response.content))
    css = (OUT / "katex.min.css").read_text(encoding="utf-8")
    fonts = sorted(set(re.findall(r"url\(([^)]+\.woff2)\)", css)))
    for rel in fonts:
        rel = rel.strip("\"'")
        if rel.startswith("data:"):
            continue
        url = rel if rel.startswith("http") else BASE + rel
        response = requests.get(url, timeout=60)
        response.raise_for_status()
        target = OUT / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(response.content)
        print(rel, len(response.content))
    print("downloaded", len(fonts), "fonts")


if __name__ == "__main__":
    main()
