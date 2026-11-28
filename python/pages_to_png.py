#!/usr/bin/env python3
"""Render PDF pages to RGB PNG images for vision QA / formula reconstruction.

Usage:
  python pages_to_png.py <input.pdf> <out-dir>
      [--pages 1-4|1,3,5-7|all] [--dpi 120] [--prefix page]
      [--json] [--quiet]

Each selected page is rendered with PyMuPDF onto a white RGB canvas and written
as ``<out-dir>/<prefix>-<NNN>.png`` (1-based page number, zero padded to three
digits): ``page-001.png``, ``page-002.png`` ...  An A4 page at ``--dpi 120``
yields about 992x1403 px.

The tool is deliberately strict: bad arguments, an unreadable/encrypted PDF, an
invalid page range or an unwritable output directory exit with code 2 and a
clear stderr message (never a traceback-only failure).  Exit code 0 = all
requested pages were written.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from typing import List

import fitz

MIN_DPI = 36
MAX_DPI = 600
DEFAULT_DPI = 120
NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def _error(message: str) -> int:
    print(f"[pages_to_png] error: {message}", file=sys.stderr)
    return 2


def parse_pages(spec: str, page_count: int) -> List[int]:
    """Parse ``--pages`` ("all", "1-4", "1,3,5-7") into sorted 1-based pages."""
    value = (spec or "").strip().lower()
    if not value or value == "all":
        return list(range(1, page_count + 1))
    pages: set[int] = set()
    for item in value.split(","):
        item = item.strip()
        if not item:
            continue
        match = re.fullmatch(r"(\d+)\s*-\s*(\d+)", item)
        if match:
            first, last = int(match.group(1)), int(match.group(2))
            if first > last:
                raise ValueError(f"page range {item!r} is reversed")
            if first < 1 or last > page_count:
                raise ValueError(
                    f"page range {item!r} is outside 1-{page_count}"
                )
            pages.update(range(first, last + 1))
            continue
        if re.fullmatch(r"\d+", item):
            page = int(item)
            if page < 1 or page > page_count:
                raise ValueError(f"page {page} is outside 1-{page_count}")
            pages.add(page)
            continue
        raise ValueError(f"invalid --pages item {item!r}")
    if not pages:
        raise ValueError("no pages selected")
    return sorted(pages)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Render PDF pages to white-background RGB PNG images.",
        epilog="exit 0 = success, 2 = bad arguments / unreadable PDF / bad range",
    )
    parser.add_argument("pdf", help="input PDF path")
    parser.add_argument("out_dir", help="output directory (created if missing)")
    parser.add_argument(
        "--pages", default="all",
        help="pages to render: 'all' (default), '1-4', or '1,3,5-7'",
    )
    parser.add_argument(
        "--dpi", type=int, default=DEFAULT_DPI,
        help=f"render resolution in dpi ({MIN_DPI}-{MAX_DPI}, default {DEFAULT_DPI})",
    )
    parser.add_argument("--prefix", default="page", help="file name prefix (default page)")
    parser.add_argument("--json", action="store_true", help="print a JSON summary")
    parser.add_argument("--quiet", action="store_true", help="only print errors")
    return parser


def render(pdf_path: str, out_dir: str, pages_spec: str, dpi: int, prefix: str,
           quiet: bool, as_json: bool) -> int:
    if not os.path.isfile(pdf_path):
        return _error(f"input PDF not found: {pdf_path}")
    if dpi < MIN_DPI or dpi > MAX_DPI:
        return _error(f"--dpi {dpi} is outside {MIN_DPI}-{MAX_DPI}")
    if not NAME_RE.match(prefix or ""):
        return _error(f"invalid --prefix {prefix!r} (use letters, digits, '.', '_', '-')")
    if os.path.exists(out_dir) and not os.path.isdir(out_dir):
        return _error(f"output path exists and is not a directory: {out_dir}")

    try:
        doc = fitz.open(pdf_path)
    except Exception as exc:  # noqa: BLE001 - CLI boundary
        return _error(f"cannot open PDF {pdf_path}: {exc}")
    try:
        if doc.is_encrypted and not doc.authenticate(""):
            return _error("encrypted PDF cannot be opened")
        page_count = doc.page_count
        if page_count < 1:
            return _error("PDF contains no pages")
        try:
            pages = parse_pages(pages_spec, page_count)
        except ValueError as exc:
            return _error(str(exc))
        try:
            os.makedirs(out_dir, exist_ok=True)
        except OSError as exc:
            return _error(f"cannot create output directory {out_dir}: {exc}")

        zoom = dpi / 72.0
        matrix = fitz.Matrix(zoom, zoom)
        images: List[dict] = []
        for page_number in pages:
            page = doc[page_number - 1]
            try:
                pixmap = page.get_pixmap(
                    matrix=matrix,
                    colorspace=fitz.csRGB,
                    alpha=False,
                    annots=False,
                )
            except Exception as exc:  # noqa: BLE001 - one bad page must be reported
                return _error(f"cannot render page {page_number}: {exc}")
            if pixmap.n != 3:
                return _error(
                    f"page {page_number} rendered with {pixmap.n} channels, expected RGB"
                )
            file_name = f"{prefix}-{page_number:03d}.png"
            target = os.path.join(out_dir, file_name)
            try:
                pixmap.save(target)
            except Exception as exc:  # noqa: BLE001 - disk/permission error
                return _error(f"cannot write {target}: {exc}")
            images.append({
                "page": page_number,
                "file": file_name,
                "width": int(pixmap.width),
                "height": int(pixmap.height),
                "dpi": dpi,
                "bytes": os.path.getsize(target),
            })
            if not quiet and not as_json:
                print(f"{file_name} {pixmap.width}x{pixmap.height} dpi={dpi}")
        summary = {
            "pdf": os.path.abspath(pdf_path),
            "out_dir": os.path.abspath(out_dir),
            "page_count": page_count,
            "dpi": dpi,
            "images": images,
        }
        if as_json:
            print(json.dumps(summary, ensure_ascii=False))
        elif not quiet:
            print(f"rendered {len(images)} page(s) to {os.path.abspath(out_dir)}")
        return 0
    finally:
        doc.close()


def main(argv: List[str] | None = None) -> int:
    parser = build_parser()
    # argparse itself exits 2 on malformed arguments, which is the documented
    # CLI error contract for this tool.
    args = parser.parse_args(argv)
    return render(
        args.pdf,
        args.out_dir,
        args.pages,
        args.dpi,
        args.prefix,
        args.quiet,
        args.json,
    )


if __name__ == "__main__":
    sys.exit(main())
