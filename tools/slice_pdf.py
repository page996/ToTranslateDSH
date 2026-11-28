#!/usr/bin/env python3
"""Create a 1-3 page preflight slice of a paper PDF for fast real-job checks.

The slice is built with PyMuPDF ``insert_pdf``: original page objects are copied
verbatim (text layer, vector art, images, fonts), never rasterized or re-laid
out.  It is meant for a quick real pipeline run (extraction -> translation ->
KaTeX render -> Chromium PDF) while iterating on layout/code, **not** as a
replacement for a full-paper acceptance job: cutting pages changes page
numbering, page breaks and figure/table context.

Usage (from the workspace root, so the output stays inside the plugin's
workspace and can be used as a job input):

  python dsh-paper-translator-v8/tools/slice_pdf.py papers/dpo.pdf --pages 3-4
  python dsh-paper-translator-v8/tools/slice_pdf.py papers/dpo.pdf \
      --pages 3,5,8-9 --out tmp/preflight/dpo-mixed.pdf

Use `--pages 3-4 --out tmp/preflight/dpo-p3-4.pdf` and then start a normal job
with `path=tmp/preflight/dpo-p3-4.pdf`.

Exit codes: 0 = slice written; 1 = input/save error; 2 = usage error.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path


def parse_pages(spec: str, page_count: int) -> list[int]:
    """Parse a 1-based page selection such as '15-17', '3', or '3,5,8-9'."""
    pages: list[int] = []
    for chunk in str(spec).split(","):
        chunk = chunk.strip()
        if not chunk:
            raise ValueError("empty page selection")
        if "-" in chunk:
            start_text, end_text = chunk.split("-", 1)
            start = int(start_text)
            end = int(end_text)
        else:
            start = end = int(chunk)
        if start < 1 or end < 1:
            raise ValueError(f"page numbers are 1-based: {chunk!r}")
        if start > end:
            raise ValueError(f"page range is reversed: {chunk!r}")
        if end > page_count:
            raise ValueError(f"page {end} is outside the PDF ({page_count} pages)")
        pages.extend(range(start - 1, end))
    deduped: list[int] = []
    for page in pages:
        if page not in deduped:
            deduped.append(page)
    if not deduped:
        raise ValueError("no pages selected")
    return deduped


def inside(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="slice_pdf.py",
        description="Copy a page range of a PDF verbatim (text layer preserved) for preflight jobs.",
    )
    parser.add_argument("pdf", help="Input PDF (workspace-relative or absolute).")
    parser.add_argument(
        "--pages",
        required=True,
        help="1-based page selection, e.g. 15-17 or 3,5,8-9.",
    )
    parser.add_argument(
        "--out",
        default="",
        help="Output PDF path (must stay inside the workspace/cwd). "
        "Default: tmp/preflight/<name>-p<selection>.pdf",
    )
    parser.add_argument(
        "--workspace",
        default="",
        help="Workspace root used to validate the output path (default: current directory).",
    )
    args = parser.parse_args(argv)

    try:
        import fitz  # PyMuPDF
    except ImportError:
        print("slice_pdf: PyMuPDF (fitz) is required; pip install pymupdf", file=sys.stderr)
        return 1

    workspace = Path(args.workspace).resolve() if args.workspace else Path.cwd().resolve()
    source = Path(args.pdf)
    if not source.is_absolute():
        source = (Path.cwd() / source).resolve()
    if not source.is_file():
        print(f"slice_pdf: input PDF not found: {args.pdf}", file=sys.stderr)
        return 1
    if source.suffix.lower() != ".pdf":
        print(f"slice_pdf: input is not a .pdf: {args.pdf}", file=sys.stderr)
        return 1

    try:
        with fitz.open(source) as doc:
            page_count = doc.page_count
            pages = parse_pages(args.pages, page_count)
            if args.out:
                out = Path(args.out)
                if not out.is_absolute():
                    out = (Path.cwd() / out).resolve()
            else:
                stem = source.stem
                tag = args.pages.replace(",", "_").replace("-", "-")
                out = (Path.cwd() / "tmp" / "preflight" / f"{stem}-p{tag}.pdf").resolve()
            if not inside(out, workspace):
                print(
                    f"slice_pdf: output must stay inside the workspace ({workspace}): {out}",
                    file=sys.stderr,
                )
                return 2
            if out == source:
                print("slice_pdf: refusing to overwrite the input PDF", file=sys.stderr)
                return 2
            out.parent.mkdir(parents=True, exist_ok=True)
            sliced = fitz.open()
            try:
                for page_index in pages:
                    sliced.insert_pdf(doc, from_page=page_index, to_page=page_index)
                sliced.save(str(out), garbage=3, deflate=True)
            finally:
                sliced.close()
    except ValueError as error:
        print(f"slice_pdf: {error}", file=sys.stderr)
        return 2
    except Exception as error:  # noqa: BLE001 - CLI reports the concrete failure
        print(f"slice_pdf: {error}", file=sys.stderr)
        return 1

    # Re-open the result: prove the slice is readable and kept its text layer.
    with fitz.open(out) as check:
        out_pages = check.page_count
        text_chars = sum(len(page.get_text("text")) for page in check)
        text_pages = sum(1 for page in check if page.get_text("text").strip())
    try:
        display = os.path.relpath(out, Path.cwd())
    except ValueError:
        display = str(out)
    print(
        f"slice_pdf: {os.path.relpath(source, Path.cwd())} pages {args.pages} -> {display} "
        f"({out_pages} page(s), text layer {text_chars} chars on {text_pages}/{out_pages} page(s))"
    )
    if out_pages != len(pages):
        print(f"slice_pdf: expected {len(pages)} page(s), got {out_pages}", file=sys.stderr)
        return 1
    if text_chars == 0:
        print("slice_pdf: warning: the slice has no text layer (scanned PDF?)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
