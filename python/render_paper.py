#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""render_paper.py -- DSH Paper Translator final renderer (v1).

Turns a job directory that contains ``extraction.json`` (see
``spec/extraction-interface.md``) and ``translations.json`` (see
``spec/renderer-interface.md``) into a beautiful translated paper:

  * ``translated.html``  -- academic single-column HTML, KaTeX from
    ``--katex-base``, figures, tables, references, glossary appendix.  Display
    equations with ``math.latex`` are always typeset with KaTeX; the extracted
    raw text (``text``/``source_text``) is never shown as a formula.  The only
    equation image fallback is the legacy ``assets/eq_*.png`` crop of an old
    job whose equation still has no LaTeX.
  * ``translated.md``    -- plain Markdown fallback.
  * ``translated.pdf``   -- best effort, A4 PyMuPDF Story fallback (the Host's
    headless Chromium pass normally replaces it with the KaTeX PDF).
  * ``render-meta.json`` -- machine-readable render report.  ``--finalize-pdf-meta``
    rewrites its PDF fields after the Host has replaced ``translated.pdf``.

Usage
-----
    python paper-render\\render_paper.py <job-dir> \\
        [--katex-base /paper-translator/assets/katex/] [--no-pdf] [--quiet]

Only the Python standard library and PyMuPDF are used.  No network access is
performed: KaTeX is only *referenced* by URL, never fetched.

The script never writes outside ``<job-dir>`` (and only the four deliverable
files listed above, plus a transient ``.translated.pdf.tmp`` during PDF build).
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import html
import json
import os
import re
import shutil
import struct
import sys
import traceback
from html.parser import HTMLParser
from urllib.parse import urlsplit

try:  # PyMuPDF >= 1.24 prefers the ``pymupdf`` name; ``fitz`` is the legacy alias
    import pymupdf as fitz
except ImportError:  # pragma: no cover - older PyMuPDF
    import fitz  # type: ignore

RENDERER_ID = "dsh-paper-translator/paper-render"
RENDERER_VERSION = "2.2.0"

DEFAULT_KATEX_BASE = "/paper-translator/assets/katex/"
# Deprecated: display equations with LaTeX are always typeset with KaTeX (the
# print contract: formulas must be real LaTeX, never look-alike Unicode and
# never an extraction-text fragment).  Kept only for CLI compatibility.
DEFAULT_KATEX_MIN_CONFIDENCE = 0.85

OUT_HTML = "translated.html"
OUT_PRINT_HTML = "translated.print.html"
OUT_MD = "translated.md"
OUT_PDF = "translated.pdf"
OUT_META = "render-meta.json"
LOCAL_KATEX_DIR = "katex"

# Content width of the PDF page (A4 = 595.28 x 841.89 pt), with 64 pt margins.
PDF_PAGE = "a4"
PDF_MARGIN_X = 64.0
PDF_MARGIN_TOP = 64.0
PDF_MARGIN_BOTTOM = 72.0
PDF_CONTENT_WIDTH = 595.28 - 2 * PDF_MARGIN_X  # ~467 pt

# Extraction crops are rendered at 300 dpi; convert pixels -> PDF points.
PDF_IMG_PT_PER_PX = 72.0 / 300.0


# ---------------------------------------------------------------------------
# generic helpers
# ---------------------------------------------------------------------------
_WS_RE = re.compile(r"[ \t\r\n\u00a0]+")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")


def _clean_text(value) -> str:
    """Collapse whitespace and strip C0 controls from extracted/translated text."""
    if not isinstance(value, str):
        return ""
    return _WS_RE.sub(" ", _CONTROL_RE.sub("", value)).strip()


def _esc(value) -> str:
    """Escape text for HTML text nodes (inline math delimiters survive)."""
    return html.escape(_CONTROL_RE.sub("", str(value)), quote=False)


def _esc_attr(value) -> str:
    return html.escape(_CONTROL_RE.sub("", str(value)), quote=True)


def _raw_block_text(value) -> str:
    """Verbatim text for ``code`` blocks: keep newlines/indentation, trim edges.

    Unlike ``_clean_text`` this must never collapse whitespace or translate the
    content, otherwise a code listing loses its line structure.
    """
    if not isinstance(value, str):
        return ""
    text = value.replace("\r\n", "\n").replace("\r", "\n")
    text = _CONTROL_RE.sub("", text).replace("\u00a0", " ")
    return text.strip("\n").rstrip()


def _safe_id(value) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "-", str(value or "")).strip("-")
    return cleaned or "blk"


def _read_json(path: str):
    """Read a UTF-8 JSON file. Returns (data, error_message)."""
    try:
        with open(path, "r", encoding="utf-8-sig") as fh:
            return json.load(fh), None
    except FileNotFoundError:
        return None, "not found"
    except (OSError, UnicodeDecodeError) as exc:
        return None, f"{type(exc).__name__}: {exc}"
    except json.JSONDecodeError as exc:
        return None, f"invalid JSON: {exc}"


def _write_text(path: str, text: str) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def _write_json(path: str, data) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")


def _human_size(nbytes: int) -> str:
    if nbytes < 1024:
        return f"{nbytes} B"
    if nbytes < 1024 * 1024:
        return f"{nbytes / 1024:.1f} KB"
    return f"{nbytes / (1024 * 1024):.1f} MB"


def _safe_asset(rel_value, job_dir: str):
    """Validate a relative asset path from extraction.json.

    Returns ``{"rel": "assets/x.png", "abs": "...", "exists": bool}`` or
    ``None`` when the path is missing / absolute / would escape the job dir.
    """
    rel = _clean_text(rel_value)
    if not rel:
        return None
    rel = rel.replace("\\", "/")
    if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", rel):  # scheme / drive letter
        return None
    if rel.startswith("/"):
        return None
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        return None
    # allow ASCII names plus CJK characters, digits and the usual punctuation
    if not all(re.fullmatch(r"[A-Za-z0-9._\-\u4e00-\u9fff ]+", p) for p in parts):
        return None
    rel_norm = "/".join(parts)
    abs_path = os.path.normpath(os.path.join(job_dir, *parts))
    try:
        if os.path.commonpath([os.path.abspath(abs_path), os.path.abspath(job_dir)]) != os.path.abspath(job_dir):
            return None
    except ValueError:
        return None
    return {"rel": rel_norm, "abs": abs_path, "exists": os.path.isfile(abs_path)}


_IMG_SIZE_CACHE: dict[str, tuple[int, int] | None] = {}


def _image_size(abs_path: str):
    """Pixel dimensions of an image file, or None if it cannot be read."""
    if not abs_path:
        return None
    if abs_path in _IMG_SIZE_CACHE:
        return _IMG_SIZE_CACHE[abs_path]
    size = None
    try:
        pix = fitz.Pixmap(abs_path)
        size = (pix.width, pix.height)
    except Exception:  # noqa: BLE001 - any unreadable image is "unknown"
        size = None
    _IMG_SIZE_CACHE[abs_path] = size
    return size


def _safe_url(value):
    """Allow only absolute http(s) URLs; everything else returns None."""
    raw = _clean_text(value)
    if not raw:
        return None
    try:
        parts = urlsplit(raw)
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        return None
    return raw


# ---------------------------------------------------------------------------
# original figure / table assets (assets/manifest.json + assets/locked/*)
# ---------------------------------------------------------------------------
def _png_intrinsic_size(abs_path: str):
    """Read width/height from a PNG IHDR chunk without decoding the image."""
    try:
        with open(abs_path, "rb") as handle:
            head = handle.read(24)
    except OSError:
        return None
    if len(head) < 24 or head[1:4] != b"PNG":
        return None
    width, height = struct.unpack(">II", head[16:24])
    if width <= 0 or height <= 0:
        return None
    return int(width), int(height)


# Print figures/tables must stay on one page together with their caption.  A
# crop taller than this (at its natural 300-dpi scale) is scaled down so the
# atomic "keep-block" wrapper can never exceed one A4 content box.
PRINT_FIGURE_MAX_HEIGHT_PT = 190.0 * 72.0 / 25.4  # 190 mm


def _image_pt_style(width, height, dpi=300,
                    max_height_pt: float | None = None) -> str:
    """CSS width in points from intrinsic pixels; cap wide images at 100%.

    A 300-dpi crop inserted without a CSS width is interpreted as 96-dpi CSS
    pixels and is enlarged ~3x. Explicit pt sizing keeps the original scale.
    ``max_height_pt`` scales the width down (aspect ratio preserved) so the
    image plus caption still fits a single printed page.
    """
    try:
        width = int(width)
        height = int(height) if height not in (None, "") else 0
    except (TypeError, ValueError):
        return "max-width:100%;height:auto;"
    if width <= 0:
        return "max-width:100%;height:auto;"
    dpi = max(72, int(dpi or 300))
    pt = width * 72.0 / dpi
    if max_height_pt and height > 0:
        height_pt = height * 72.0 / dpi
        if height_pt > max_height_pt:
            pt *= max_height_pt / height_pt
    return f"width:{pt:.2f}pt;height:auto;max-width:100%;"


def _orientation_of(width, height) -> str:
    try:
        width = int(width)
        height = int(height)
    except (TypeError, ValueError):
        return "unknown"
    if width <= 0 or height <= 0:
        return "unknown"
    if height > width * 1.04:
        return "portrait"
    if width > height * 1.04:
        return "landscape"
    return "square"


def load_asset_manifest(job_dir: str, warnings: list[str]) -> dict | None:
    """Load ``<job>/assets/manifest.json`` (written by the Host before render)."""
    path = os.path.join(job_dir, "assets", "manifest.json")
    data, error = _read_json(path)
    if data is None:
        if error != "not found":
            warnings.append(f"assets/manifest.json 不可用（{error}），将回退到 extraction 图片路径")
        return None
    if not isinstance(data, dict) or not isinstance(data.get("assets"), list):
        warnings.append("assets/manifest.json 结构异常，将回退到 extraction 图片路径")
        return None
    by_index: dict[int, dict] = {}
    by_block: dict[str, dict] = {}
    ordered: list[dict] = []
    for raw in data["assets"]:
        if not isinstance(raw, dict):
            continue
        try:
            index = int(raw.get("index"))
        except (TypeError, ValueError):
            continue
        entry = dict(raw)
        entry["index"] = index
        by_index[index] = entry
        block_id = _clean_text(raw.get("blockId"))
        if block_id:
            by_block[block_id] = entry
        ordered.append(entry)
    ordered.sort(key=lambda item: item["index"])
    return {
        "raw": data,
        "by_index": by_index,
        "by_block": by_block,
        "assets": ordered,
        "policy": _clean_text(data.get("policy")),
    }


def resolve_original_asset(job_dir: str, block: dict, manifest: dict | None,
                           expected_kind: str, ordinal: int,
                           warnings: list[str]) -> dict | None:
    """Resolve the original crop that belongs to a figure/table block.

    Prefers the Host manifest (``asset_index`` → ``assets/locked/...``); falls
    back to the extraction image for legacy jobs with no manifest.  The bytes
    are never re-cropped/re-rotated: intrinsic size and orientation only drive
    CSS sizing.
    """
    block_id = _clean_text(block.get("id"))
    container = block.get(expected_kind) if isinstance(block.get(expected_kind), dict) else {}
    entry = None
    if manifest:
        entry = manifest["by_block"].get(block_id)
        if entry is None:
            try:
                index = int(block.get("asset_index") or container.get("asset_index"))
            except (TypeError, ValueError):
                index = None
            if index is not None:
                entry = manifest["by_index"].get(index)
    rel_value = ""
    if entry:
        rel_value = _clean_text(entry.get("lockedImage")) or _clean_text(container.get("image"))
    else:
        rel_value = _clean_text(container.get("image"))
        if manifest:
            warnings.append(
                f"{expected_kind} {block_id} 不在 assets/manifest.json 中，已回退到 extraction 图片"
            )
    asset = _safe_asset(rel_value, job_dir)
    if not asset:
        warnings.append(f"{expected_kind} {block_id} 的原始图片路径无效：{rel_value!r}")
        return None
    if not asset["exists"]:
        warnings.append(f"{expected_kind} {block_id} 的原始图片缺失：{asset['rel']}")
        return None
    size = _png_intrinsic_size(asset["abs"]) or _image_size(asset["abs"])
    width = height = 0
    if size:
        width, height = int(size[0]), int(size[1])
    if entry:
        try:
            width = int(entry.get("width") or width)
            height = int(entry.get("height") or height)
        except (TypeError, ValueError):
            pass
    if not size:
        try:
            width = width or int(container.get("width") or 0)
            height = height or int(container.get("height") or 0)
        except (TypeError, ValueError):
            width = height = 0
    try:
        index = int(entry.get("index")) if entry else int(
            block.get("asset_index") or container.get("asset_index") or ordinal
        )
    except (TypeError, ValueError):
        index = ordinal
    orientation = _clean_text(entry.get("orientation")) if entry else ""
    if orientation not in ("portrait", "landscape", "square"):
        orientation = _orientation_of(width, height)
    try:
        rotation = int(entry.get("rotation") if entry else
                       (container.get("rotation") or block.get("rotation") or 0))
    except (TypeError, ValueError):
        rotation = 0
    asset_id = _clean_text(entry.get("id")) if entry else ""
    if not asset_id:
        asset_id = f"{'fig' if expected_kind == 'figure' else 'tab'}-{index:03d}"
    sha256 = _clean_text(entry.get("sha256")) if entry else ""
    if not sha256:
        try:
            with open(asset["abs"], "rb") as handle:
                sha256 = hashlib.sha256(handle.read()).hexdigest()
        except OSError:
            sha256 = ""
    return {
        "index": index,
        "id": asset_id,
        "kind": expected_kind,
        "rel": asset["rel"],
        "abs": asset["abs"],
        "width": width,
        "height": height,
        "orientation": orientation,
        "rotation": rotation,
        "sha256": sha256,
        "page": block.get("page"),
        "source_image": _clean_text(entry.get("sourceImage")) if entry else "",
        "from_manifest": bool(entry),
        "block_id": block_id,
        "page": block.get("page"),
    }


# ---------------------------------------------------------------------------
# KaTeX base handling
# ---------------------------------------------------------------------------
def _safe_katex_base(raw, warnings: list[str]) -> str:
    base = raw if isinstance(raw, str) else ""
    base = base.strip()
    if not base:
        return DEFAULT_KATEX_BASE
    if any(ch in base for ch in ('"', "'", "<", ">", "\n", "\r", "\t", " ")):
        warnings.append(f"KaTeX base 含非法字符，已回退默认值：{DEFAULT_KATEX_BASE}")
        return DEFAULT_KATEX_BASE
    lowered = base.lower()
    if lowered.startswith(("javascript:", "data:", "vbscript:")):
        warnings.append(f"KaTeX base 使用了不安全的协议，已回退默认值：{DEFAULT_KATEX_BASE}")
        return DEFAULT_KATEX_BASE
    return base


def _katex_url(base: str, name: str) -> str:
    b = base or DEFAULT_KATEX_BASE
    if not b.endswith("/"):
        b += "/"
    return b + name


# ---------------------------------------------------------------------------
# equation markers / heading numbers / table sanitising
# ---------------------------------------------------------------------------
_MARKER_RE = re.compile(r"\[\[\s*EQ\s*:\s*([^\[\]]{1,120}?)\s*\]\]")
_EQ_TAIL_RE = re.compile(r"[（(]\s*((?:[A-Z]\.)?[0-9]{1,4}[A-Za-z]?(?:[.\-][0-9A-Za-z]{1,4})?)\s*[)）]\s*$")
_EQ_NUMBER_VALUE_RE = re.compile(
    r"(?:[A-Z]\.)?[0-9]{1,4}[A-Za-z]?(?:[.\-][0-9A-Za-z]{1,4})?"
)
_EQ_NUMBER_WRAPPED_RE = re.compile(r"^[（(\[]\s*(.+?)\s*[)）\]]$")
_LATEX_TAG_RE = re.compile(r"\\tag\*?\s*\{([^{}]*)\}")
_LATEX_LABEL_RE = re.compile(r"\\label\s*\{[^{}]*\}")
# A trailing "(3)" left inside the reconstructed LaTeX is the equation number.
_LATEX_TRAILING_NUMBER_RE = re.compile(r"[（(]\s*[0-9]{1,4}[A-Za-z]?\s*[)）]\s*$")
# A paragraph that contains nothing but an equation number, e.g. "(2)".
_EQ_NUMBER_ONLY_RE = re.compile(
    r"^\s*[（(\[]\s*((?:[A-Z]\.)?[0-9]{1,4}[A-Za-z]?(?:[.\-][0-9A-Za-z]{1,4})?)"
    r"\s*[)）\]]\s*$"
)


def _normalize_eq_number(value) -> str:
    """Return a bare equation number (``"3"``/``"A.2"``), without parentheses."""
    text = _clean_text(value)
    if not text:
        return ""
    wrapped = _EQ_NUMBER_WRAPPED_RE.fullmatch(text)
    if wrapped:
        text = _clean_text(wrapped.group(1))
    if _EQ_NUMBER_VALUE_RE.fullmatch(text):
        return text
    return ""


def _strip_equation_number_from_latex(latex: str):
    r"""Remove ``\tag{}``/``\nonumber``/``\label{}`` and a trailing ``(N)`` from LaTeX.

    Returns ``(clean_latex, tag_number)``.  The repair stage is supposed to
    store the number in ``math.number`` and never emit ``\\tag``; this is the
    renderer-side safety net so a stray tag can never duplicate the number.
    """
    text = str(latex or "")
    if not text:
        return "", ""
    tag = ""
    match = _LATEX_TAG_RE.search(text)
    if match:
        tag = _normalize_eq_number(match.group(1))
    text = _LATEX_TAG_RE.sub(" ", text)
    text = _LATEX_LABEL_RE.sub(" ", text)
    for command in ("\\nonumber", "\\notag", "\\notag\\", "\\allowbreak"):
        text = text.replace(command, " ")
    tail = _LATEX_TRAILING_NUMBER_RE.search(text.rstrip())
    if tail:
        candidate = _normalize_eq_number(tail.group(0))
        if candidate:
            text = text[: tail.start()].rstrip()
            tag = tag or candidate
    text = re.sub(r"[ \t]{2,}", " ", text).strip()
    return text, tag


def _equation_number_only(text) -> str:
    """Return the number when ``text`` is a paragraph with only ``(N)``."""
    match = _EQ_NUMBER_ONLY_RE.match(_clean_text(text))
    return _normalize_eq_number(match.group(1)) if match else ""


def _parse_eq_number(block: dict, tag_number: str = ""):
    """Resolve the display-equation number.

    Priority: ``math.number`` (the extraction/repair contract, bare number),
    then a leftover top-level ``number``, then a ``\\tag`` number, then a
    trailing ``(N)`` of the old ``source_text`` (legacy jobs only).
    """
    math = block.get("math") if isinstance(block.get("math"), dict) else {}
    has_contract_number = "number" in math
    if has_contract_number:
        number = _normalize_eq_number(math.get("number"))
        if number:
            return number
    number = _normalize_eq_number(block.get("number"))
    if number:
        return number
    if tag_number:
        return tag_number
    if has_contract_number:
        # Empty contract field + no \tag: the display equation has no number.
        # Never guess one from the linearised source text.
        return None
    for candidate in (math.get("source_text"), block.get("text")):
        text = _clean_text(candidate)
        if not text:
            continue
        match = _EQ_TAIL_RE.search(text)
        if match:
            return _normalize_eq_number(match.group(1)) or match.group(1)
    return None


def _expand_eq_markers(text: str, model: "PaperModel") -> str:
    """Convert ``[[EQ:<id|number>]]`` markers to inline ``\\(latex\\)``."""
    if not text or "[[" not in text:
        return text

    def repl(match: "re.Match[str]") -> str:
        key = match.group(1).strip()
        latex = model.eq_map.get(key)
        if latex is None:
            latex = model.eq_map.get(key.replace(" ", ""))
        if latex is None:
            try:
                latex = model.eq_map.get(str(float(key)))  # "1.0" -> "1"
            except (TypeError, ValueError):
                latex = None
        if latex:
            return "\\(" + latex + "\\)"
        model.marker_unresolved.add(match.group(0))
        return match.group(0)

    return _MARKER_RE.sub(repl, text)


_ALLOWED_TABLE_TAGS = {
    "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "br",
    "span", "i", "b", "em", "strong", "sub", "sup", "p",
}
_VOID_TABLE_TAGS = {"br"}
_SKIP_CONTENT_TAGS = {"script", "style", "noscript", "template", "iframe", "object", "embed", "svg"}
_TABLE_ATTRS = {"colspan", "rowspan", "scope"}
_ALIGN_VALUES = {"left", "right", "center", "justify"}


class _Sanitizer(HTMLParser):
    """Rebuild a small allow-listed table from untrusted extraction HTML."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out: list[str] = []
        self.stack: list[str] = []
        self.skip_depth = 0
        self.saw_table = False

    def handle_starttag(self, tag, attrs):
        tag = (tag or "").lower()
        if self.skip_depth:
            if tag in _SKIP_CONTENT_TAGS:
                self.skip_depth += 1
            return
        if tag in _SKIP_CONTENT_TAGS:
            self.skip_depth = 1
            return
        if tag not in _ALLOWED_TABLE_TAGS:
            return
        if tag == "table":
            self.saw_table = True
            self.out.append('<table class="data-table">')
            self.stack.append(tag)
            return
        safe_attrs = []
        for key, value in attrs:
            key = (key or "").lower()
            value = "" if value is None else str(value)
            if key in ("colspan", "rowspan"):
                if re.fullmatch(r"[1-9]\d{0,2}", value.strip()):
                    safe_attrs.append(f'{key}="{_esc_attr(value.strip())}"')
            elif key == "scope" and value.lower() in ("row", "col", "rowgroup", "colgroup"):
                safe_attrs.append(f'scope="{value.lower()}"')
            elif key == "align" and value.lower() in _ALIGN_VALUES:
                safe_attrs.append(f'style="text-align:{value.lower()}"')
        attr_html = (" " + " ".join(safe_attrs)) if safe_attrs else ""
        self.out.append(f"<{tag}{attr_html}>")
        if tag not in _VOID_TABLE_TAGS:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        tag = (tag or "").lower()
        if self.skip_depth:
            if tag in _SKIP_CONTENT_TAGS:
                self.skip_depth = max(0, self.skip_depth - 1)
            return
        if tag in _VOID_TABLE_TAGS or tag not in _ALLOWED_TABLE_TAGS:
            return
        if tag in self.stack:
            while self.stack:
                open_tag = self.stack.pop()
                self.out.append(f"</{open_tag}>")
                if open_tag == tag:
                    break

    def handle_data(self, data):
        if self.skip_depth:
            return
        self.out.append(_esc(data))

    def handle_comment(self, data):
        return

    def result(self) -> str:
        while self.stack:
            self.out.append(f"</{self.stack.pop()}>")
        rendered = "".join(self.out).strip()
        return rendered if self.saw_table else ""


def _sanitize_table_html(raw) -> str:
    """Allow-list sanitise extraction table HTML; returns '' when unusable."""
    if not isinstance(raw, str) or "<table" not in raw.lower():
        return ""
    parser = _Sanitizer()
    try:
        parser.feed(raw)
        parser.close()
        return parser.result()
    except Exception:  # noqa: BLE001 - malformed table HTML is simply dropped
        return ""


def _is_numeric_heading_text(text: str) -> bool:
    """True for headings that are only a section/table number, e.g. ``3.1``.

    Real-world extraction sometimes splits ``3.1`` and ``Encoder and Decoder
    Stacks`` into two heading blocks, or classifies table cells like ``28.4``
    as headings.  Such blocks carry no title, so they are merged or skipped.
    """
    cleaned = _clean_text(text)
    if not cleaned or len(cleaned) > 24:
        return False
    if not any(ch.isdigit() for ch in cleaned):
        return False
    return re.fullmatch(r"[\d\s.,·×+*/^()\-–—_]+", cleaned) is not None


_EQ_NUMBER_PARAGRAPH_RE = re.compile(
    r"^\s*(?:\\\(\s*)?[（(\[]\s*(?:[A-Z]\.)?"
    r"[0-9]{1,4}[A-Za-z]?(?:[.\-][0-9A-Za-z]{1,4})?\s*[)）\]]"
    r"\s*(?:\\\))?\s*$"
)


def _is_equation_number_paragraph(text: str) -> bool:
    """True for stray standalone equation-number paragraphs.

    Handles both ``\\(1\\)`` (inline-math wrapped) and a bare ``(2)`` left over
    by extraction; the caller attaches the number to the previous equation
    instead of rendering it as its own paragraph/line.
    """
    return bool(_EQ_NUMBER_PARAGRAPH_RE.fullmatch(str(text or "")))


# Caption label word at the start of a figure/table caption: "Figure 3:",
# "Fig. 2", "Table A.1", "图 3".  Only the label word (group 1) is consumed by
# :func:`_caption_label`; the number is matched so "Figure 3:" is recognized
# while a caption-less container simply yields no label.  This constant was
# missing from the module (NameError on any paper with a caption-less figure),
# so the whole render fell back to the traceback HTML with no PDF.
_CAPTION_LABEL_RE = re.compile(
    r"^\s*(figure|fig\.?|table|tab\.?|图|表)\s*"
    r"(?:(?:[A-Z]\.)?[0-9]+(?:[.\-][0-9A-Za-z]+)*)",
    re.I,
)


def _caption_label(text: str):
    match = _CAPTION_LABEL_RE.match(_clean_text(text))
    return match.group(1).lower() if match else None


# ---------------------------------------------------------------------------
# heading numbers
# ---------------------------------------------------------------------------
# A section label as it appears at the very start of a heading: ``3``, ``5.1``,
# ``A``, ``A.2``, ``B.10`` ...  A bare single capital letter only counts as a
# label in back matter (appendix), see ``_resolve_heading``.
_HEADING_LABEL_RE = re.compile(
    r"^\s*(?P<label>\d{1,2}(?:\.\d{1,2}){0,4}|[A-Z](?:\.\d{1,2}){0,4})"
    r"(?=$|[\s.、:：)）])"
)
_BACK_MATTER_RE = re.compile(
    r"^\s*(?:"
    r"references?|bibliography|reference list|works cited|"
    r"acknowledg(?:e)?ments?|author contributions?|authors? contributions?|"
    r"appendix|appendices|supplementary(?: material)?|"
    r"致谢|参考文献|作者贡献|附录"
    r")",
    re.IGNORECASE,
)
_TERMINAL_PUNCT_RE = re.compile(r"[.!?。！？:：;；…»”\"'’）)\]]\s*$")
# Front-matter title of a table of contents.  It is never numbered and never
# starts the back-matter numbering rule (a TOC sits at the front of the paper).
_CONTENTS_TITLE_RE = re.compile(
    r"^\s*(?:table\s+of\s+contents|contents|目\s*录|目\s*次)\s*[:：]?\s*$",
    re.IGNORECASE,
)
_CJK_RE = re.compile(r"[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]")


def _is_back_matter_title(text: str) -> bool:
    """True for unnumbered back-matter headings (References, Acknowledgements...)."""
    return bool(_BACK_MATTER_RE.match(_clean_text(text)))


def _valid_heading_label(label: str, allow_single_letter: bool) -> str:
    cleaned = _clean_text(label).strip(" .、:：)）")
    if not cleaned:
        return ""
    if re.fullmatch(r"\d{1,2}(?:\.\d{1,2}){0,4}", cleaned):
        return cleaned
    if re.fullmatch(r"[A-Z](?:\.\d{1,2}){0,4}", cleaned):
        if len(cleaned) == 1 and not allow_single_letter:
            return ""
        return cleaned
    return ""


def _split_heading_label(text: str, allow_single_letter: bool):
    """Split a leading section label off a heading: ``("A.2", "人类研究细节")``.

    Returns ``None`` when the heading has no usable leading label.
    """
    cleaned = _clean_text(text)
    if not cleaned:
        return None
    match = _HEADING_LABEL_RE.match(cleaned)
    if not match:
        return None
    label = _valid_heading_label(match.group("label"), allow_single_letter)
    if not label:
        return None
    rest = cleaned[match.end():].lstrip(" .、:：)）").strip()
    if not rest:
        return None
    return label, rest


def _strip_heading_label(text: str, label: str) -> str:
    """Remove ``label`` from the head of ``text`` (used when only the source had it)."""
    cleaned = _clean_text(text)
    if not cleaned or not label:
        return cleaned
    pattern = re.compile(r"^\s*" + re.escape(label) + r"(?=$|[\s.、:：)）])")
    match = pattern.match(cleaned)
    if not match:
        return cleaned
    rest = cleaned[match.end():].lstrip(" .、:：)）").strip()
    return rest or cleaned


def _assign_heading_numbers(headings: list[dict], blocks: list[dict]) -> None:
    """Resolve ``display_number``/``text`` for every heading.

    Rules:
      * a label carried by the heading text (``A.2``, ``D.3``, ``5.1``) wins and
        is stripped from the displayed title, so it can never appear twice;
      * appendix/back-matter headings (lettered labels, References,
        Acknowledgements, Author Contributions, Appendix...) are never
        auto-numbered with the decimal counter ("8", "9", "10" ...);
      * main-body headings keep the existing behaviour: explicit extraction
        number, otherwise an auto decimal counter (1, 2, 3, 5.1 ...).
    """
    reference_positions = [
        index for index, block in enumerate(blocks)
        if _clean_text(block.get("kind")).lower() == "reference_heading"
    ]
    first_reference = min(reference_positions) if reference_positions else None
    block_positions = {
        _clean_text(block.get("id")): index for index, block in enumerate(blocks)
    }
    counters = [0, 0, 0, 0]
    back_matter = False
    lettered_seen = False

    for entry in headings:
        level = entry.get("level")
        try:
            level = int(level)
        except (TypeError, ValueError):
            level = 1
        level = max(1, min(level, 4))
        text = _clean_text(entry.get("text"))
        source_text = _clean_text(entry.get("source_text"))
        number_hint = _clean_text(entry.get("number"))
        position = block_positions.get(_clean_text(entry.get("id")))

        # "Contents" is a front-matter label, not a numbered section: without
        # this, the auto counter turned it into "1 目录" in front of the TOC.
        if _CONTENTS_TITLE_RE.match(text) or _CONTENTS_TITLE_RE.match(source_text):
            entry["display_number"] = ""
            entry["text"] = text
            continue

        if first_reference is not None and position is not None and position > first_reference:
            back_matter = True
        if (
            _is_back_matter_title(text)
            or _is_back_matter_title(source_text)
            or _is_back_matter_title(number_hint)
        ):
            back_matter = True

        allow_single = back_matter or lettered_seen
        resolved = _split_heading_label(text, allow_single)
        if resolved is None and source_text and source_text != text:
            resolved = _split_heading_label(source_text, allow_single)
            if resolved is not None:
                # The label is only present in the source heading; strip it
                # from the translated text too so it is shown exactly once.
                resolved = (resolved[0], _strip_heading_label(text, resolved[0]))

        label = ""
        if resolved is not None:
            label, text = resolved
        elif number_hint:
            label = _valid_heading_label(number_hint, allow_single)
            if label:
                text = _strip_heading_label(text, label)

        if label and label[0].isalpha():
            lettered_seen = True
            back_matter = True

        if label:
            parts = re.split(r"[.\-]", label)
            for index, part in enumerate(parts[:4]):
                if index < 4 and part.isdigit():
                    counters[index] = int(part)
            entry["display_number"] = label
        elif back_matter or lettered_seen:
            entry["display_number"] = ""
        else:
            counters[level - 1] += 1
            for index in range(level, 4):
                counters[index] = 0
            entry["display_number"] = ".".join(str(c) for c in counters[:level])

        entry["text"] = text


def _join_paragraph_fragments(left: str, right: str) -> str:
    """Join two fragments of the same visual paragraph."""
    if not left:
        return right
    if not right:
        return left
    if left.endswith(("-", "‐", "–", "—")):
        return left + right
    if right.startswith(("，", "。", "、", "；", "：", "）", ")", "…", ",", ".", ";", ":")):
        return left + right
    if _CJK_RE.match(left[-1]) or _CJK_RE.match(right[0]):
        return left + right
    return left + " " + right


def _continues_paragraph(previous: dict | None, source_text: str, page, translated: bool) -> bool:
    """Heuristic: is this block a visual line-break continuation of ``previous``?

    Page 27-style extraction can still split one paragraph into per-line
    blocks.  The renderer only glues blocks that are unmistakably mid-sentence:
    same page, previous line not sentence-final, current line starting like a
    continuation (lowercase Latin, CJK, math) and not a numbered list item.
    """
    if not previous or previous.get("kind") != "paragraph":
        return False
    if not previous.get("translated") or not translated:
        return False
    previous_page = previous.get("page")
    if previous_page is not None and page is not None and previous_page != page:
        return False
    previous_source = previous.get("source_text") or ""
    if not previous_source or not source_text:
        return False
    if _TERMINAL_PUNCT_RE.search(previous_source):
        return False
    # A numbered name/list line is a complete item even without punctuation.
    if re.match(r"^\s*\d{1,3}[.)]\s", previous_source):
        return False
    # Footnotes ("(7)One volunteer ...", "\(2\)https://...") and numbered parts
    # are not continuations.
    if re.match(r"^\s*(?:\\\(\s*\d|\\\(\s*[（(]\s*\d|[（(]\s*\d{1,3}\s*[)）])", source_text):
        return False
    # Code listings are line-oriented; never glue them into prose.
    if re.match(
        r"^\s*(?:def |class |import |from |return |if |for |while |elif |else"
        r"|[a-z_][a-z0-9_]*\s*=)",
        source_text,
    ):
        return False
    if previous_source.rstrip().endswith(("=", "(", "[")) and _CJK_RE.search(source_text):
        return True
    if re.match(r"^[a-z0-9(]", source_text) or _CJK_RE.match(source_text):
        return True
    if source_text.startswith(("\\(", "\\[", "$", "\\begin")):
        return True
    return False


def _normalize_rows(rows):
    """Normalise translated/extracted table rows to list[list[str]] or None."""
    if not isinstance(rows, (list, tuple)) or not rows:
        return None
    normalised: list[list[str]] = []
    for row in rows:
        if not isinstance(row, (list, tuple)):
            return None
        normalised.append([_clean_text(cell) if cell is not None else "" for cell in row])
    if not normalised or not any(any(cell for cell in row) for row in normalised):
        return None
    width = max(len(row) for row in normalised)
    return [row + [""] * (width - len(row)) for row in normalised]


# ---------------------------------------------------------------------------
# LaTeX -> plain text approximation (PDF inline math / accessibility)
# ---------------------------------------------------------------------------
_GREEK = {
    "alpha": "α", "beta": "β", "gamma": "γ", "Gamma": "Γ", "delta": "δ",
    "Delta": "Δ", "epsilon": "ε", "varepsilon": "ε", "zeta": "ζ", "eta": "η",
    "theta": "θ", "Theta": "Θ", "iota": "ι", "kappa": "κ", "lambda": "λ",
    "Lambda": "Λ", "mu": "μ", "nu": "ν", "xi": "ξ", "Xi": "Ξ", "pi": "π",
    "Pi": "Π", "rho": "ρ", "sigma": "σ", "Sigma": "Σ", "tau": "τ",
    "upsilon": "υ", "phi": "φ", "varphi": "φ", "Phi": "Φ", "chi": "χ",
    "psi": "ψ", "Psi": "Ψ", "omega": "ω", "Omega": "Ω",
}
_MATH_SYMBOLS = {
    "times": "×", "cdot": "·", "pm": "±", "mp": "∓", "le": "≤", "leq": "≤",
    "ge": "≥", "geq": "≥", "neq": "≠", "ne": "≠", "approx": "≈", "sim": "∼",
    "simeq": "≃", "propto": "∝", "infty": "∞", "sum": "∑", "prod": "∏",
    "int": "∫", "partial": "∂", "nabla": "∇", "to": "→", "rightarrow": "→",
    "leftarrow": "←", "leftrightarrow": "↔", "Leftrightarrow": "⇔",
    "Rightarrow": "⇒", "in": "∈", "notin": "∉", "forall": "∀", "exists": "∃",
    "ldots": "…", "dots": "…", "cdots": "⋯", "vdots": "⋮", "quad": " ",
    "qquad": " ", "max": "max", "min": "min", "log": "log", "exp": "exp",
    "softmax": "softmax", "lim": "lim", "det": "det", "arg": "arg",
    "cdotp": "·", "mid": "|", "vert": "|", "Vert": "‖", "star": "⋆",
    "ast": "∗", "circ": "∘", "oplus": "⊕", "otimes": "⊗", "ell": "ℓ",
    "hbar": "ℏ", "Re": "ℜ", "Im": "ℑ", "aleph": "ℵ", "emptyset": "∅",
    "subset": "⊂", "subseteq": "⊆", "supset": "⊃", "cup": "∪", "cap": "∩",
    "angle": "∠", "perp": "⊥", "parallel": "∥", "langle": "⟨", "rangle": "⟩",
    "lceil": "⌈", "rceil": "⌉", "lfloor": "⌊", "rfloor": "⌋",
}
_DROP_MATH_WORDS = {
    "left", "right", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl",
    "Bigr", "displaystyle", "textstyle", "scriptstyle", "limits", "nolimits",
    "nonumber", "notag", "end", "begin", "label", "hspace", "vspace",
    "mathstrut", "strut", "allowbreak", "relax",
}
_WRAP_MATH_WORDS = {
    "text", "textrm", "textbf", "textit", "mathrm", "mathbf", "mathit",
    "mathsf", "mathtt", "mathcal", "mathbb", "operatorname", "mbox", "bm",
}


def _read_brace_group(text: str, pos: int):
    """Read a ``{...}`` group starting at ``text[pos] == '{'``; nested-aware."""
    if pos >= len(text) or text[pos] != "{":
        return "", pos
    depth = 0
    start = pos + 1
    while pos < len(text):
        char = text[pos]
        if char == "\\":
            pos += 2
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[start:pos], pos + 1
        pos += 1
    return text[start:], pos


def latex_to_plain(latex: str) -> str:
    """Very small best-effort LaTeX -> readable plain text converter."""
    text = str(latex or "")
    for delim in ("\\(", "\\)", "\\[", "\\]"):
        text = text.replace(delim, " ")
    text = text.replace("&", " ")
    out: list[str] = []
    pos = 0
    length = len(text)
    while pos < length:
        char = text[pos]
        if char == "\\":
            nxt = pos + 1
            if nxt >= length:
                pos += 1
                continue
            if text[nxt] == "\\":
                out.append(" ")
                pos = nxt + 1
                continue
            end = nxt
            while end < length and (text[end].isalpha() or text[end] == "*"):
                end += 1
            if end == nxt:  # escaped punctuation: \{, \}, \%, \_, etc.
                out.append(text[nxt])
                pos = nxt + 1
                continue
            command = text[nxt:end]
            while end < length and text[end] == " ":
                end += 1
            if command == "frac" and end < length and text[end] == "{":
                first, end = _read_brace_group(text, end)
                second, end = _read_brace_group(text, end)
                out.append("(" + latex_to_plain(first) + ")/(" + latex_to_plain(second) + ")")
                pos = end
                continue
            if command == "sqrt":
                if end < length and text[end] == "[":
                    _, end = _read_brace_group(text, end)  # drop the index
                if end < length and text[end] == "{":
                    body, end = _read_brace_group(text, end)
                    out.append("√(" + latex_to_plain(body) + ")")
                    pos = end
                    continue
            if command == "tag":
                if end < length and text[end] == "{":
                    body, end = _read_brace_group(text, end)
                    out.append(" (" + latex_to_plain(body) + ")")
                    pos = end
                    continue
            if command in _WRAP_MATH_WORDS:
                if end < length and text[end] == "{":
                    body, end = _read_brace_group(text, end)
                    out.append(latex_to_plain(body))
                    pos = end
                    continue
                out.append(" ")
                pos = end
                continue
            if command in _DROP_MATH_WORDS:
                pos = end
                continue
            if command in _GREEK:
                out.append(_GREEK[command])
                pos = end
                continue
            if command in _MATH_SYMBOLS:
                out.append(_MATH_SYMBOLS[command])
                pos = end
                continue
            out.append(" " + command + " ")
            pos = end
            continue
        if char in "{}":
            pos += 1
            continue
        if char in "\n\t":
            out.append(" ")
            pos += 1
            continue
        out.append(char)
        pos += 1
    plain = re.sub(r"[ \t]+", " ", "".join(out)).strip()
    return plain


_PDF_INLINE_MATH_RE = re.compile(r"\\\((.+?)\\\)|\\\[(.+?)\\\]", re.S)
# Bracketed numeric citation runs such as [11], [38, 2, 9], [2–4].
_CITATION_RE = re.compile(r"\[\d{1,3}(?:\s*[,，;；–—-]\s*\d{1,3})*\]")


def _citation_segment(text: str) -> str:
    """Escape a non-math text run and mark bracketed citations as superscript."""
    escaped = _esc(text)
    return _CITATION_RE.sub(
        lambda match: '<sup class="cite">' + match.group(0) + "</sup>",
        escaped,
    )


def _pdf_inline(text: str, model: "PaperModel", citations: bool = True) -> str:
    """HTML for a translated text run in the PDF build: math becomes italic text."""
    text = _expand_eq_markers(text, model)
    if not citations:
        return _esc(text)
    chunks: list[str] = []
    pos = 0
    for match in _PDF_INLINE_MATH_RE.finditer(text):
        chunks.append(_citation_segment(text[pos:match.start()]))
        latex = match.group(1) if match.group(1) is not None else match.group(2)
        plain = latex_to_plain(latex)
        chunks.append(
            '<span style="font-family: serif; font-style: italic;">'
            + _esc(plain)
            + "</span>"
        )
        pos = match.end()
    chunks.append(_citation_segment(text[pos:]))
    return "".join(chunks)


def _inline_math_only(text: str) -> bool:
    """True for a paragraph whose visible content is only inline maths/punctuation.

    Such derivation lines must stay in the text flow and render inline (the
    source PDFs do exactly that); they are not display equations and must not be
    pulled onto a line of their own.
    """
    value = str(text or "")
    if "\\(" not in value:
        return False
    remainder = _PDF_INLINE_MATH_RE.sub("", value)
    remainder = re.sub(r"[\s\u200b\u00a0]+", "", remainder)
    return len(remainder) <= 3


def _inline_html(text: str, model: "PaperModel", citations: bool = True) -> str:
    """HTML for a translated text run: escape, superscript citations, keep math."""
    text = _expand_eq_markers(text, model)
    if not citations:
        return _esc(text)
    chunks: list[str] = []
    pos = 0
    for match in _PDF_INLINE_MATH_RE.finditer(text):
        chunks.append(_citation_segment(text[pos:match.start()]))
        chunks.append(_esc(match.group(0)))
        # Adjacent inline-math runs otherwise form one unbreakable inline row;
        # a zero-width space gives the line breaker a legal break point without
        # changing the rendered content.
        if text[match.end():].lstrip().startswith("\\("):
            chunks.append("\u200b")
        pos = match.end()
    chunks.append(_citation_segment(text[pos:]))
    return "".join(chunks)


# ---------------------------------------------------------------------------
# document model
# ---------------------------------------------------------------------------
class PaperModel:
    def __init__(self):
        self.job_dir = ""
        self.job_id = ""
        self.extraction: dict = {}
        self.translations: dict = {}
        self.target_lang = "zh-CN"
        self.source_lang = "en"
        self.source_name = "paper.pdf"
        self.title = ""
        self.source_title = ""
        self.authors = ""
        self.abstract = ""
        self.abstract_source = ""
        self.abstract_translated = False
        self.abstract_block_id = ""
        self.entries: list[dict] = []
        self.front_matter: list[dict] = []
        self.glossary: list[dict] = []
        self.counts = {"blocks": 0, "figures": 0, "tables": 0, "equations": 0}
        self.rendered_blocks = 0
        self.translated_blocks = 0
        self.translated_blocks_rendered = 0
        self.translated_block_ids: list[str] = []
        self.missing_translations = 0
        self.warnings: list[str] = []
        self.marker_unresolved: set[str] = set()
        self.eq_map: dict[str, str] = {}
        self.stats: dict = {}
        self.assets_manifest: dict | None = None
        self.assets_used: list[dict] = []
        self.print_html = OUT_PRINT_HTML
        self.katex_local_dir = LOCAL_KATEX_DIR

    @property
    def is_zh(self) -> bool:
        return self.target_lang.lower().startswith("zh")

    @property
    def has_assets_manifest(self) -> bool:
        return bool(self.assets_manifest and self.assets_manifest.get("assets"))

    def visible_glossary(self) -> list[dict]:
        """Glossary rows with a real translation; untranslated rows are omitted."""
        return [item for item in self.glossary if _clean_text(item.get("translation"))]


def _first_block(blocks: list[dict], kind: str):
    for block in blocks:
        if _clean_text(block.get("kind")).lower() == kind:
            return block
    return None


def _equation_crop(job_dir: str, block_id: str, math: dict, warnings: list[str]):
    """Legacy equation crop for old jobs whose formula has no LaTeX yet.

    ``math.image`` is the contracted location; extraction used to write the
    crop next to it as ``assets/eq_<block-id>.png`` even when the field stayed
    empty, so that path is checked too.  New jobs always carry LaTeX and this
    crop is never displayed.
    """
    image = _safe_asset(math.get("image"), job_dir)
    if image and image.get("exists"):
        return image
    if image and not image.get("exists"):
        warnings.append(f"公式图片缺失：{image['rel']}（{block_id}）")
    if block_id:
        candidate = _safe_asset(f"assets/eq_{block_id}.png", job_dir)
        if candidate and candidate.get("exists"):
            return candidate
    return None


# Raw LaTeX that web-search result titles sometimes leak into the glossary
# ("\begin{document}$$ \mathrm{\mathbb{P}} ... \end{document}").  Contract §3
# says the appendix shows term/translation/domain/definition/usage/sources only;
# a raw command must never reach the HTML, so source/evidence labels are stripped
# of TeX environments/commands and control characters before HTML escaping.
_RAW_TEX_ENV_RE = re.compile(r"\\begin\s*\{[^{}]*\}.*?\\end\s*\{[^{}]*\}", re.S)
_RAW_TEX_CMD_RE = re.compile(r"\\[A-Za-z]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})*")
_RAW_TEX_DELIM_RE = re.compile(r"\\[()\[\]]")
_RAW_TEX_CHARS_RE = re.compile(r"[{}$^_]")
_GLOSSARY_LABEL_LIMIT = 180


def _clean_glossary_label(value, limit: int = _GLOSSARY_LABEL_LIMIT) -> str:
    """Plain-text glossary/evidence label: no TeX commands, no control chars."""
    text = _clean_text(value)
    if not text:
        return ""
    text = _RAW_TEX_ENV_RE.sub(" ", text)
    text = _RAW_TEX_CMD_RE.sub(" ", text)
    text = _RAW_TEX_DELIM_RE.sub(" ", text)
    text = _RAW_TEX_CHARS_RE.sub(" ", text)
    text = "".join(ch for ch in text if ch >= " " and ch != "\x7f")
    text = re.sub(r"\s+", " ", text).strip(" .,;:·—-")
    if len(text) > limit:
        text = text[: limit - 1].rstrip() + "…"
    return text


def _normalize_glossary_sources(raw) -> list[dict]:
    """Normalise host ``sources`` / legacy ``evidence`` into title+url pairs."""
    if isinstance(raw, dict):
        raw = [raw]
    if not isinstance(raw, list):
        return []
    sources: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        url = _safe_url(item.get("url")) or ""
        title = _clean_glossary_label(item.get("title"))
        if sum(1 for ch in title if ch.isalnum()) < 4:
            # A title that was mostly raw TeX ("( , )= ( |") is not a readable
            # label: fall back to the URL text (still no raw commands leak).
            title = ""
        title = title or url
        if not title and not url:
            continue
        sources.append({"title": title, "url": url})
    return sources


def _join_authors(value, joiner: str) -> str:
    if isinstance(value, (list, tuple)):
        cleaned = [_clean_text(v) for v in value]
        return joiner.join(v for v in cleaned if v)
    return _clean_text(value)


def build_model(job_dir: str, extraction: dict, translations: dict) -> PaperModel:
    """Merge extraction + translations into the render model."""
    model = PaperModel()
    model.job_dir = job_dir
    model.job_id = os.path.basename(os.path.normpath(job_dir)) or "job"
    model.extraction = extraction if isinstance(extraction, dict) else {}
    model.translations = translations if isinstance(translations, dict) else {}

    warnings = model.warnings
    source = model.extraction.get("source")
    source = source if isinstance(source, dict) else {}
    blocks = [b for b in (model.extraction.get("blocks") or []) if isinstance(b, dict)]

    tr_blocks = model.translations.get("blocks")
    tr_blocks = tr_blocks if isinstance(tr_blocks, dict) else {}
    tr_meta = model.translations.get("meta")
    tr_meta = tr_meta if isinstance(tr_meta, dict) else {}
    tr_tables = model.translations.get("tables")
    tr_tables = tr_tables if isinstance(tr_tables, dict) else {}

    model.target_lang = _clean_text(model.translations.get("target_lang")) or "zh-CN"
    model.source_lang = _clean_text(model.translations.get("source_lang")) or "en"
    stats = model.translations.get("stats")
    model.stats = stats if isinstance(stats, dict) else {}

    source_path = _clean_text(source.get("path"))
    if source_path:
        model.source_name = os.path.basename(source_path.replace("\\", "/")) or model.source_name

    model.counts["blocks"] = len(blocks)
    model.eq_map = _build_eq_map(blocks)

    by_id = {b.get("id"): b for b in blocks if b.get("id")}

    def tr_text(block_id):
        value = tr_blocks.get(block_id) if block_id else None
        if isinstance(value, str) and _clean_text(value):
            return _clean_text(value)
        return None

    # Every extraction block whose *translation* actually reaches the output is
    # recorded here; ``render-meta.translated_blocks`` is derived from it so the
    # count can never drift from the delivered HTML (the old implementation
    # counted model entries and reported 243 while 257 blocks were translated).
    used_translation_ids: set[str] = set()

    def mark_translated(block_id) -> None:
        key = _clean_text(block_id)
        if key:
            used_translation_ids.add(key)

    # --- title / authors / abstract (rendered as the paper header) ---------
    title_block = _first_block(blocks, "title")
    authors_block = _first_block(blocks, "authors")
    abstract_block = _first_block(blocks, "abstract")

    model.title = (
        _clean_text(tr_meta.get("title"))
        or (tr_text(title_block.get("id")) if title_block else None)
        or _clean_text(source.get("title"))
        or (_clean_text(title_block.get("text")) if title_block else "")
    )
    model.source_title = _clean_text(source.get("title")) or (
        _clean_text(title_block.get("text")) if title_block else ""
    )
    joiner = "、" if model.is_zh else ", "
    model.authors = (
        _clean_text(tr_meta.get("authors"))
        or (tr_text(authors_block.get("id")) if authors_block else None)
        or _join_authors(source.get("authors"), joiner)
        or (_clean_text(authors_block.get("text")) if authors_block else "")
    )
    # The abstract card may only carry a *translation*.  Falling back to the
    # English source text is a hard defect (zh deliverable showing English
    # abstract); when the abstract could not be translated the card is omitted
    # and the job contract reports it instead.
    model.abstract = (
        _clean_text(tr_meta.get("abstract"))
        or (tr_text(abstract_block.get("id")) if abstract_block else None)
        or ""
    )
    model.abstract_source = (
        _clean_text(source.get("abstract"))
        or (_clean_text(abstract_block.get("text")) if abstract_block else "")
    )
    model.abstract_translated = bool(model.abstract)
    model.abstract_block_id = _clean_text(abstract_block.get("id")) if abstract_block else ""
    if model.is_zh and model.abstract and not _CJK_RE.search(model.abstract):
        # A failed translation batch keeps the source text; an English abstract in
        # a zh deliverable is a hard defect, so the card is omitted and reported
        # instead of rendering the English fallback.
        model.abstract = ""
        model.abstract_translated = False
        model.warnings.append(
            "摘要译文缺失（或仍为英文），已省略摘要卡，不显示英文兜底"
        )
    if model.source_title == model.title:
        model.source_title = ""
    if model.title and (
        _clean_text(tr_meta.get("title"))
        or (title_block and tr_text(title_block.get("id")))
    ):
        mark_translated(title_block.get("id") if title_block else "")
    if model.abstract and (
        _clean_text(tr_meta.get("abstract"))
        or (abstract_block and tr_text(abstract_block.get("id")))
    ):
        mark_translated(abstract_block.get("id") if abstract_block else "")

    # --- defensive cleanup of common extraction artefacts ------------------
    # (a) split section numbers ("3.1" + "Encoder and Decoder Stacks")
    # (b) numbers/table cells mis-detected as headings ("28.4")
    injected_numbers: dict[str, str] = {}
    skip_block_ids: set[str] = set()
    merged_number_count = 0
    skipped_number_headings = 0
    for index, block in enumerate(blocks):
        if _clean_text(block.get("kind")).lower() != "heading":
            continue
        block_id = _clean_text(block.get("id"))
        source_heading = _clean_text(block.get("text"))
        if not _is_numeric_heading_text(source_heading) or block_id in skip_block_ids:
            continue
        run = [source_heading]
        cursor = index + 1
        while cursor < len(blocks):
            candidate = blocks[cursor]
            if _clean_text(candidate.get("kind")).lower() != "heading":
                break
            candidate_text = _clean_text(candidate.get("text"))
            if not _is_numeric_heading_text(candidate_text):
                break
            run.append(candidate_text)
            cursor += 1
        if (
            cursor < len(blocks)
            and _clean_text(blocks[cursor].get("kind")).lower() == "heading"
            and not _is_numeric_heading_text(_clean_text(blocks[cursor].get("text")))
        ):
            target_id = _clean_text(blocks[cursor].get("id"))
            if target_id:
                injected_numbers.setdefault(target_id, run[0])
            for position in range(index, cursor):
                skip_block_ids.add(_clean_text(blocks[position].get("id")))
            merged_number_count += 1
        else:
            for position in range(index, cursor):
                skip_block_ids.add(_clean_text(blocks[position].get("id")))
                skipped_number_headings += 1
    # (c) caption text that also survives as a paragraph block (duplicate)
    caption_texts: set[str] = set()
    for block in blocks:
        if _clean_text(block.get("kind")).lower() == "caption":
            normalized = _clean_text(block.get("text"))
            if normalized:
                caption_texts.add(normalized)
    duplicate_caption_paragraphs = 0
    # (d) leftover page numbers and equation numbers as paragraphs
    page_number_paragraphs = 0
    equation_number_paragraphs = 0

    # --- walk blocks in reading order --------------------------------------
    consumed_captions: set[str] = set()
    # Caption blocks may be emitted *before* their figure/table block, so
    # pre-consume every caption referenced by a container.  Otherwise a table
    # caption would also be rendered as an orphan paragraph before the table.
    for candidate in blocks:
        candidate_kind = _clean_text(candidate.get("kind")).lower()
        if candidate_kind not in ("figure", "table"):
            continue
        container = candidate.get(candidate_kind)
        if not isinstance(container, dict):
            continue
        caption_id = _clean_text(container.get("caption_block_id"))
        if caption_id and caption_id in by_id:
            consumed_captions.add(caption_id)
    missing_ids: list[str] = []
    headings_seen: list[dict] = []
    block_index = {_clean_text(b.get("id")): i for i, b in enumerate(blocks)}
    figure_ordinal = 0
    table_ordinal = 0

    # Original figure/table crops: the Host freezes them before render and
    # records index/orientation/rotation in assets/manifest.json.  The renderer
    # must insert those exact bytes by index and never rebuild a table.
    model.assets_manifest = load_asset_manifest(job_dir, warnings)

    def consume_caption(container: dict, block_id: str, label: str) -> str:
        caption_id = _clean_text(container.get("caption_block_id"))
        if caption_id and caption_id in by_id:
            consumed_captions.add(caption_id)
            translated = tr_text(caption_id)
            if translated:
                mark_translated(caption_id)
                return translated
            source_caption = _clean_text((by_id[caption_id] or {}).get("text"))
            if source_caption:
                return source_caption
        # Fallback: an adjacent caption block with the same Figure/Table label.
        container_caption = _clean_text(container.get("caption"))
        if not container_caption:
            # Caption-less container (e.g. an uncaptioned figure crop): there is
            # no printed label to match against, and the old code called
            # _caption_label("") -> NameError when the constant was missing.
            return ""
        wanted_label = _caption_label(container_caption)
        position = block_index.get(block_id)
        if position is not None:
            for delta in (-1, 1, -2, 2, -3, 3, -4, 4):
                neighbour_index = position + delta
                if not (0 <= neighbour_index < len(blocks)):
                    continue
                neighbour = blocks[neighbour_index]
                if _clean_text(neighbour.get("kind")).lower() != "caption":
                    continue
                neighbour_id = _clean_text(neighbour.get("id"))
                if not neighbour_id or neighbour_id in consumed_captions:
                    continue
                neighbour_text = _clean_text(neighbour.get("text"))
                if not neighbour_text:
                    continue
                matches = (
                    (container_caption and neighbour_text[:40] == container_caption[:40])
                    or (
                        wanted_label is not None
                        and _caption_label(neighbour_text) == wanted_label
                    )
                )
                if matches:
                    consumed_captions.add(neighbour_id)
                    translated_neighbour = tr_text(neighbour_id)
                    if translated_neighbour:
                        mark_translated(neighbour_id)
                        return translated_neighbour
                    return neighbour_text
        return container_caption

    for block in blocks:
        kind = _clean_text(block.get("kind")).lower() or "other"
        block_id = _clean_text(block.get("id")) or f"blk{len(model.entries) + 1:04d}"

        if kind in ("title", "authors", "abstract"):
            continue  # rendered in the paper header

        # Verbatim front matter (venue stamps, DOI/arXiv lines, copyright notes):
        # rendered as small header notes exactly as extracted, never translated.
        if kind == "front_matter":
            text = _clean_text(block.get("text"))
            if text:
                model.front_matter.append({
                    "id": block_id, "text": text,
                    "translated": False, "verbatim": True,
                })
            continue

        # page-1 "other" blocks are usually front matter (copyright note,
        # affiliations, conference line) — keep them as small header notes
        # instead of body paragraphs.
        if kind == "other":
            page = block.get("page")
            try:
                page_number = int(page)
            except (TypeError, ValueError):
                page_number = 0
            translated = tr_text(block_id)
            text = translated or _clean_text(block.get("text"))
            if page_number <= 1 and text:
                if translated:
                    mark_translated(block_id)
                model.front_matter.append({
                    "id": block_id, "text": text,
                    "translated": bool(translated),
                })
                continue

        if kind == "heading":
            if block_id in skip_block_ids:
                continue
            translated = tr_text(block_id)
            text = translated or _clean_text(block.get("text"))
            if not text:
                continue
            level = block.get("level")
            try:
                level = int(level)
            except (TypeError, ValueError):
                level = 1
            level = max(1, min(level, 4))
            number = _clean_text(block.get("number")) or injected_numbers.get(block_id, "")
            source_text = _clean_text(block.get("text"))
            # Peek at the effective label for the abstract/run-in heuristics;
            # the authoritative numbering (and label stripping) happens later
            # in ``_assign_heading_numbers`` once the whole document is known.
            preview = _split_heading_label(text, allow_single_letter=False)
            if preview is not None:
                preview_number, preview_text = preview
            else:
                preview_number = _valid_heading_label(number, True)
                preview_text = (
                    _strip_heading_label(text, preview_number) if preview_number else text
                )
            # The abstract is rendered as a card from translations.meta/source;
            # a leftover "Abstract" heading block must not become section 1.
            if not preview_number and preview_text.strip().lower().rstrip(".:：。") in (
                "abstract", "summary", "摘要",
            ):
                continue
            # Bold run-in labels such as "Encoder:" are not section headings.
            if (
                not preview_number
                and level >= 2
                and len(preview_text) <= 40
                and re.fullmatch(r"[^。．.!?？]{1,40}[:：]", preview_text)
            ):
                if translated:
                    mark_translated(block_id)
                model.entries.append(
                    {"kind": "runin", "id": block_id, "text": preview_text}
                )
                continue
            if translated:
                mark_translated(block_id)
            entry = {
                "kind": "heading", "id": block_id, "level": level,
                "number": number, "text": text,
                "source_text": source_text,
                "translated": bool(translated),
            }
            headings_seen.append(entry)
            model.entries.append(entry)
            continue

        if kind == "reference_heading":
            translated = tr_text(block_id)
            text = translated or _clean_text(block.get("text"))
            if model.is_zh and text.strip().lower() in (
                "references", "bibliography", "reference list", "works cited",
            ):
                text = "参考文献"  # localise the untranslated source heading
            if not text:
                text = "参考文献" if model.is_zh else "References"
            if translated:
                mark_translated(block_id)
            model.entries.append(
                {"kind": "reference_heading", "id": block_id, "text": text,
                 "translated": bool(translated)}
            )
            continue

        if kind == "reference":
            text = _clean_text(block.get("text"))
            if not text:
                continue
            model.entries.append({"kind": "reference", "id": block_id, "text": text})
            continue

        if kind == "code":
            # Code listings are never translated / paragraph-wrapped: keep the
            # original text byte-for-byte (newlines + indentation) in a <pre>.
            text = _raw_block_text(block.get("text"))
            if not text:
                continue
            model.entries.append({"kind": "code", "id": block_id, "text": text})
            continue

        if kind == "footnote":
            # Footnotes stay in the source language (marker + authors/URLs) and
            # are rendered as small print after the body blocks of their page.
            # Keep the per-line structure so each marker/URL is its own row.
            text = _raw_block_text(block.get("text"))
            if not text:
                continue
            model.entries.append({"kind": "footnote", "id": block_id, "text": text})
            continue

        if kind == "equation":
            math = block.get("math") if isinstance(block.get("math"), dict) else {}
            latex, tag_number = _strip_equation_number_from_latex(
                _clean_text(math.get("latex"))
            )
            source_text = (
                _clean_text(math.get("source_text")) or _clean_text(block.get("text"))
            )
            image = _equation_crop(job_dir, block_id, math, warnings)
            number = _parse_eq_number(block, tag_number)
            if not latex:
                if image:
                    warnings.append(
                        f"公式块 {block_id} 没有 LaTeX，回退显示旧版公式截图 assets/"
                        f"eq_{block_id}.png（新作业应由公式修复阶段补齐 LaTeX）"
                    )
                else:
                    warnings.append(
                        f"公式块 {block_id} 既无 LaTeX 也无旧版公式截图；"
                        "按契约不显示抽取残片，只显示占位提示"
                    )
            model.entries.append({
                "kind": "equation", "id": block_id, "latex": latex,
                "source_text": source_text, "image": image,
                "confidence": math.get("confidence"),
                "eq_number": number,
                "tag_number": tag_number,
            })
            model.counts["equations"] += 1
            continue

        if kind == "figure":
            figure = block.get("figure") if isinstance(block.get("figure"), dict) else {}
            figure_ordinal += 1
            asset = resolve_original_asset(
                job_dir, block, model.assets_manifest, "figure", figure_ordinal, warnings
            )
            if asset:
                model.assets_used.append(asset)
            else:
                warnings.append(f"图块 {block_id} 没有可用的原始裁剪图片，已跳过图片")
            caption = consume_caption(figure, block_id, "figure")
            model.entries.append({
                "kind": "figure", "id": block_id, "asset": asset,
                "caption": caption,
                "caption_translated": bool(
                    _clean_text(figure.get("caption_block_id")) in tr_blocks
                ),
            })
            model.counts["figures"] += 1
            continue

        if kind == "table":
            table = block.get("table") if isinstance(block.get("table"), dict) else {}
            table_ordinal += 1
            asset = resolve_original_asset(
                job_dir, block, model.assets_manifest, "table", table_ordinal, warnings
            )
            if asset:
                model.assets_used.append(asset)
            else:
                warnings.append(f"表格 {block_id} 没有可用的原始裁剪图片，已跳过图片")
            caption = consume_caption(table, block_id, "table")
            model.entries.append({
                "kind": "table", "id": block_id, "asset": asset,
                "caption": caption,
                # The translated cell rows are intentionally NOT rendered: the
                # contract is original table crop only (no reconstruction).
                "translated_cell_rows_ignored": bool(_normalize_rows(tr_tables.get(block_id))),
            })
            model.counts["tables"] += 1
            continue

        if kind == "caption":
            if block_id in consumed_captions:
                continue
            translated = tr_text(block_id)
            text = translated or _clean_text(block.get("text"))
            if not text:
                continue
            if translated:
                mark_translated(block_id)
            model.entries.append({"kind": "caption", "id": block_id, "text": text})
            continue

        if kind == "toc_entry":
            # Table-of-contents row: the title is translated, the structural
            # number and the printed page number are preserved verbatim so the
            # rendered TOC keeps its dot-leader layout instead of collapsing
            # into one unreadable translated paragraph.
            translated = tr_text(block_id)
            text = translated or _clean_text(block.get("text"))
            if not text:
                continue
            if translated:
                mark_translated(block_id)
            level = block.get("level")
            try:
                level = int(level)
            except (TypeError, ValueError):
                level = 1
            level = max(1, min(level, 4))
            model.entries.append({
                "kind": "toc_entry",
                "id": block_id,
                "level": level,
                "number": _clean_text(block.get("number")),
                "text": text,
                "toc_page": _clean_text(block.get("toc_page")),
                "translated": bool(translated),
            })
            continue

        # paragraph / other / unknown kinds -> body paragraph
        source_text = _clean_text(block.get("text"))
        translated = tr_text(block_id)
        if translated is None and source_text:
            model.missing_translations += 1
            missing_ids.append(block_id)
        text = translated or source_text
        if not text:
            continue
        stray_number = _equation_number_only(text) or _equation_number_only(source_text)
        if _is_equation_number_paragraph(text) or _is_equation_number_paragraph(source_text):
            # A standalone "(2)" paragraph is an equation number that escaped
            # extraction; attach it to the equation it belongs to instead of
            # rendering it as a paragraph of its own (it must never occupy a
            # separate line, let alone a page of its own).
            equation_number_paragraphs += 1
            if stray_number:
                for previous in reversed(model.entries):
                    if previous.get("kind") != "equation":
                        break
                    if not previous.get("eq_number"):
                        previous["eq_number"] = stray_number
                        stray_number = ""
                    break
            continue
        if re.fullmatch(r"\d{1,4}", text):
            page_number_paragraphs += 1
            continue
        if source_text in caption_texts or _clean_text(translated) in caption_texts:
            duplicate_caption_paragraphs += 1
            continue
        page = block.get("page")
        try:
            page = int(page)
        except (TypeError, ValueError):
            page = None
        previous_entry = model.entries[-1] if model.entries else None
        if _continues_paragraph(
            previous_entry, source_text, page, translated is not None
        ):
            # Same visual paragraph split into per-line blocks (extraction
            # artefact): keep it as one continuous paragraph instead of adding
            # a line break + paragraph spacing after every source line.
            previous_entry["text"] = _join_paragraph_fragments(
                previous_entry.get("text", ""), text
            )
            previous_entry["source_text"] = _join_paragraph_fragments(
                previous_entry.get("source_text") or "", source_text
            )
            if translated:
                mark_translated(block_id)
            continue
        if translated:
            mark_translated(block_id)
        model.entries.append({
            "kind": "paragraph", "id": block_id, "text": text,
            "translated": translated is not None,
            "source_text": source_text,
            "page": page,
            "source_lang_text": source_text if translated is None else "",
        })

    if model.missing_translations:
        sample = "、".join(missing_ids[:6]) + ("…" if len(missing_ids) > 6 else "")
        warnings.append(
            f"{model.missing_translations} 个正文块缺少译文，已回退显示原文（{sample}）"
        )
    if merged_number_count:
        warnings.append(
            f"已将 {merged_number_count} 个被拆分到独立块中的章节编号合并回标题"
        )
    if skipped_number_headings:
        warnings.append(
            f"跳过 {skipped_number_headings} 个纯数字标题块（疑似页码或表格单元格）"
        )
    if duplicate_caption_paragraphs:
        warnings.append(
            f"跳过 {duplicate_caption_paragraphs} 个与图注/表注文本重复的段落块"
        )
    if page_number_paragraphs:
        warnings.append(f"跳过 {page_number_paragraphs} 个疑似页码的纯数字段落块")
    if equation_number_paragraphs:
        warnings.append(
            f"合并/跳过 {equation_number_paragraphs} 个独立的公式编号段落块（公式编号随公式同行显示）"
        )

    # (e) D13: a fragmented/badly split translation can start a paragraph with
    # a lone sentence-final punctuation mark.  Attach it to the previous
    # paragraph (or drop it) instead of starting a line with "。" etc.
    leading_punct_fixed = 0
    cleaned_entries: list[dict] = []
    for entry in model.entries:
        if entry.get("kind") == "paragraph":
            text = entry.get("text") or ""
            if text and text[0] in "。，、；：！？":
                previous = cleaned_entries[-1] if cleaned_entries else None
                if previous is not None and previous.get("kind") == "paragraph":
                    body = (previous.get("text") or "").rstrip()
                    if body and body[-1] not in "。！？.!?":
                        previous["text"] = body + text[0]
                        text = text[1:].lstrip()
                    else:
                        text = text[1:].lstrip()
                else:
                    text = text[1:].lstrip()
                entry["text"] = text
                leading_punct_fixed += 1
                if not text:
                    continue
        cleaned_entries.append(entry)
    if leading_punct_fixed:
        model.entries = cleaned_entries
        warnings.append(f"清理 {leading_punct_fixed} 个段首孤立标点（疑似断句残留）")

    # --- heading numbering -------------------------------------------------
    _assign_heading_numbers(headings_seen, blocks)

    # --- glossary ----------------------------------------------------------
    glossary_raw = model.translations.get("glossary")
    if isinstance(glossary_raw, list):
        for item in glossary_raw:
            if not isinstance(item, dict):
                continue
            term = _clean_text(item.get("term"))
            if not term:
                continue
            # Host contract (§3): term/translation/domain/definition/usage/sources.
            # Older jobs carried note/evidence instead; fall back so both render.
            sources = _normalize_glossary_sources(item.get("sources"))
            if not sources:
                sources = _normalize_glossary_sources(item.get("evidence"))
            model.glossary.append({
                "term": term,
                "translation": _clean_text(item.get("translation")),
                "domain": _clean_text(item.get("domain")),
                "definition": _clean_glossary_label(item.get("definition")),
                "usage": _clean_glossary_label(item.get("usage")),
                "note": _clean_glossary_label(item.get("note")),
                "sources": sources,
            })

    if not model.glossary:
        # Never fall back to a table of untranslated extraction candidates:
        # the user rejected the 40-row "untranslated candidate" appendix.  If
        # the pipeline produced no translations, the whole section is omitted.
        candidates = model.extraction.get("glossary_candidates")
        candidate_count = (
            len([c for c in candidates if isinstance(c, dict)])
            if isinstance(candidates, list) else 0
        )
        if candidate_count:
            warnings.append(
                f"translations.json 未提供已翻译的术语表，已省略术语附录（不回退 "
                f"{candidate_count} 条未翻译候选词）"
            )
    elif not model.visible_glossary():
        warnings.append(
            f"translations.json 中 {len(model.glossary)} 条术语均无译文，"
            "已省略术语附录（不回退显示未翻译项）"
        )

    model.rendered_blocks = len(model.entries)
    model.translated_block_ids = sorted(used_translation_ids)
    model.translated_blocks_rendered = len(used_translation_ids)
    # Cross-stage contract (D8): ``translated_blocks`` uses the *pipeline*
    # definition — the number of text blocks the translation stage translated
    # successfully (translations.stats.translated_blocks / len(blocks)) — so it
    # matches ``result.counts.translated_blocks``.  The renderer-visible subset
    # is reported separately as ``translated_blocks_rendered`` (e.g. the
    # translated "Abstract" heading block is consumed by the abstract card and
    # therefore has no separate rendered element).
    succeeded = sum(
        1 for value in tr_blocks.values()
        if isinstance(value, str) and _clean_text(value)
    )
    pipeline_count = model.stats.get("translated_blocks") if isinstance(model.stats, dict) else None
    try:
        pipeline_count = int(pipeline_count)
    except (TypeError, ValueError):
        pipeline_count = 0
    model.translated_blocks = pipeline_count if pipeline_count > 0 else succeeded
    unavailable = sum(1 for entry in model.entries if entry.get("kind") == "equation" and not entry.get("latex"))
    if unavailable:
        warnings.append(
            f"{unavailable} 个公式没有 LaTeX（新作业必须为 0；旧作业可能回退公式截图或占位）"
        )
    return model


def _build_eq_map(blocks: list[dict]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for block in blocks:
        if _clean_text(block.get("kind")).lower() != "equation":
            continue
        math = block.get("math") if isinstance(block.get("math"), dict) else {}
        latex, tag_number = _strip_equation_number_from_latex(
            _clean_text(math.get("latex"))
        )
        if not latex:
            continue
        block_id = _clean_text(block.get("id"))
        if block_id:
            mapping[block_id] = latex
        number = _parse_eq_number(block, tag_number)
        if number:
            mapping.setdefault(number, latex)
    return mapping


# ---------------------------------------------------------------------------
# HTML rendering
# ---------------------------------------------------------------------------
# PT-07 A2-1: translated.html uses the same canonical stack as the reader
# (assets/doc-reader.css, assets/reader.html). The legacy Source Han serif entry
# resolved to the only installed Heavy cut on this machine and the legacy
# partial-coverage song face only covered a few glyphs, so the page rendered too
# bold / mixed. The installed Regular CJK face is "Noto Serif SC"; no network
# fonts are used.
_HTML_CSS = """
:root {
  color-scheme: light;
  --paper-bg: #f3f0e9;
  --paper-card: #fffefb;
  --ink: #1d1b18;
  --ink-soft: #45413a;
  --muted: #7b7468;
  --rule: #e3dccd;
  --rule-soft: #efe9dc;
  --accent: #8a4b2a;
  --accent-soft: #f7eee5;
  --link: #1f4f8a;
  /* PT-07 A2-1: canonical reader stack; see the comment above _HTML_CSS. */
  --font-cjk: "Noto Serif SC", "Noto Serif CJK SC", "Songti SC", SimSun, "Times New Roman", serif;
  --font-serif: "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, Georgia, "Noto Serif SC", "Noto Serif CJK SC", "Songti SC", SimSun, "Times New Roman", serif;
  --font-sans: "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", "Noto Sans", system-ui, sans-serif;
  --font-mono: "Cascadia Mono", Consolas, "SFMono-Regular", "Liberation Mono", monospace;
  --measure: 820px;
}

* { box-sizing: border-box; }

html { background: var(--paper-bg); }

body {
  margin: 0;
  padding: 40px 18px 64px;
  background: var(--paper-bg);
  color: var(--ink);
  font-family: var(--font-serif);
  font-size: 17px;
  line-height: 1.86;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

sup.cite {
  font-size: 0.68em;
  vertical-align: super;
  line-height: 0;
  letter-spacing: 0.01em;
}

/* ---------------------------------------------------------------- banner */
.doc-banner {
  max-width: var(--measure);
  margin: 0 auto 18px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 18px;
  padding: 10px 16px;
  border: 1px solid var(--rule);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.6);
  color: var(--muted);
  font-family: var(--font-sans);
  font-size: 12.5px;
  line-height: 1.6;
  letter-spacing: 0.02em;
}
.doc-banner .badge {
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
  font-weight: 700;
  font-size: 11.5px;
  letter-spacing: 0.04em;
}
.doc-banner .k { color: var(--ink-soft); margin-right: 5px; font-weight: 600; }
.doc-banner .job-id { margin-left: auto; font-family: var(--font-mono); font-size: 11.5px; }

/* ----------------------------------------------------------------- paper */
main.paper {
  max-width: var(--measure);
  margin: 0 auto;
  padding: 56px 64px 60px;
  background: var(--paper-card);
  border: 1px solid #ece6da;
  border-radius: 6px;
  box-shadow: 0 18px 48px rgba(64, 48, 22, 0.08), 0 2px 6px rgba(64, 48, 22, 0.05);
}

.paper-title-block {
  margin: 0 0 38px;
  padding-bottom: 28px;
  border-bottom: 1px solid var(--rule);
  text-align: center;
}
.paper-title {
  margin: 0 0 14px;
  font-family: var(--font-sans);
  font-size: 2.02rem;
  font-weight: 700;
  line-height: 1.36;
  letter-spacing: 0.01em;
}
.source-title {
  margin: -4px 0 16px;
  font-size: 0.98rem;
  font-style: italic;
  color: var(--muted);
  line-height: 1.6;
}
.paper-authors {
  margin: 0 0 10px;
  color: var(--ink-soft);
  font-size: 1.02rem;
  line-height: 1.7;
  letter-spacing: 0.02em;
}
.paper-provenance {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 12px;
  color: var(--muted);
  letter-spacing: 0.03em;
}

.front-matter {
  max-width: 690px;
  margin: 16px auto 0;
  padding: 0 8px;
  color: var(--muted);
  font-family: var(--font-sans);
  font-size: 0.72rem;
  line-height: 1.65;
  text-align: center;
}
.front-matter p { margin: 1px 0; }

.abstract-card {
  max-width: 690px;
  margin: 30px auto 0;
  padding: 18px 24px 19px;
  border-left: 3px solid var(--accent);
  border-radius: 0 6px 6px 0;
  background: var(--accent-soft);
  text-align: left;
}
.abstract-card .abstract-label {
  margin-bottom: 7px;
  font-family: var(--font-sans);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.16em;
  color: var(--accent);
}
.abstract-card p {
  margin: 0;
  font-size: 0.95rem;
  line-height: 1.82;
  color: var(--ink-soft);
  text-align: justify;
  text-justify: inter-ideograph;
}

/* --------------------------------------------------------------- headings */
h2.sec, h3.sec, h4.sec {
  font-family: var(--font-sans);
  color: var(--ink);
  line-height: 1.45;
  scroll-margin-top: 24px;
}
h2.sec {
  margin: 2.35em 0 0.9em;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--rule);
  font-size: 1.3rem;
  font-weight: 700;
}
h3.sec { margin: 1.85em 0 0.65em; font-size: 1.1rem; font-weight: 700; }
h4.sec { margin: 1.5em 0 0.5em; font-size: 1rem; font-weight: 700; color: var(--ink-soft); }
h2.sec:first-child, h3.sec:first-child { margin-top: 0; }
.paper-body > :first-child { margin-top: 0; }
.sec-num {
  margin-right: 0.55em;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.sec-title { letter-spacing: 0.01em; }
h2.sec.ref-heading { letter-spacing: 0.04em; }

/* ------------------------------------------------------- table of contents */
p.toc-entry {
  display: flex;
  align-items: baseline;
  gap: 0.5em;
  margin: 0.35em 0;
  text-align: left;
  font-family: var(--font-sans);
  break-inside: avoid;
}
p.toc-entry.toc-level-1 { margin-top: 1.05em; font-weight: 700; font-size: 1.02rem; }
p.toc-entry.toc-level-2 { padding-left: 1.6em; }
p.toc-entry.toc-level-3 { padding-left: 3.2em; font-size: 0.95rem; }
p.toc-entry.toc-level-4 { padding-left: 4.6em; font-size: 0.92rem; }
.toc-num {
  flex: 0 0 auto;
  min-width: 2.4em;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.toc-title { flex: 0 1 auto; }
.toc-leader {
  flex: 1 1 auto;
  min-width: 1.5em;
  border-bottom: 1px dotted var(--ink-soft);
  opacity: 0.55;
  transform: translateY(-0.18em);
}
.toc-page {
  flex: 0 0 auto;
  color: var(--ink-soft);
  font-variant-numeric: tabular-nums;
}

/* ------------------------------------------------------------- paragraphs */
p.para {
  margin: 0.72em 0;
  text-align: justify;
  text-justify: inter-ideograph;
  overflow-wrap: break-word;
}
p.para .katex { white-space: nowrap; }
/* Inline-math derivation lines stay in the text flow (never a display line). */
p.para.para-math-inline { text-align: left; }
p.para.para-math-inline .katex { margin: 0 0.06em; }
/* CJK presets: strict kinsoku breaks around inline maths, no word splitting. */
html[lang^="zh"] p.para,
body[data-target-lang^="zh"] p.para { line-break: strict; word-break: normal; }

p.para:first-child { margin-top: 0; }
p.runin-heading {
  margin: 1.35em 0 0.5em;
  font-family: var(--font-sans);
  font-weight: 700;
  font-size: 1.02rem;
  letter-spacing: 0.01em;
}

/* --------------------------------------------------------------- figures */
figure.figure {
  margin: 2.15em 0;
  text-align: center;
  break-inside: avoid;
}
/* Crop + caption stay one unit (see the print stylesheet for the paged-media
   atomic-inline trick that actually prevents Chromium from splitting them). */
.keep-block {
  display: block;
  max-width: 100%;
}
.figure-frame {
  display: inline-block;
  max-width: 100%;
  padding: 10px;
  border: 1px solid var(--rule-soft);
  border-radius: 4px;
  background: #fff;
}
figure.figure img,
.figure-frame img {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
}
figure.figure figcaption,
figcaption.figure-caption {
  max-width: 660px;
  margin: 0.7em auto 0;
  font-size: 0.86rem;
  line-height: 1.65;
  color: var(--muted);
  text-align: center;
}

/* ------------------------------------------------------------- equations */
figure.equation {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 1.6em 0;
  padding: 12px 16px;
  border: 1px solid var(--rule-soft);
  border-radius: 6px;
  background: #fbf8f2;
  break-inside: avoid;
}
.equation-main { flex: 1 1 auto; min-width: 0; text-align: center; overflow: visible; }
/* Never clip a display formula: the print HTML shrinks over-wide KaTeX output
   via JS (data-eq-scale) and overflow:visible is the last-resort guarantee that
   nothing is silently cut off. */
.eq-math { display: block; max-width: none; overflow: visible; }
.eq-math .katex-display { margin: 0; }
.eq-math .katex-display > .katex { max-width: none; white-space: nowrap; }
/* Multi-line aligned equations: one block per row, each fitted independently. */
.equation-lines { display: block; }
.eq-line { display: block; margin: 0.28em 0; }
.eq-line .katex-display { margin: 0; }
.eq-line .katex-display > .katex { max-width: none; white-space: nowrap; }
.eq-fallback {
  display: none;
  font-family: var(--font-serif);
  font-style: italic;
  color: var(--ink-soft);
  overflow-wrap: anywhere;
}
.equation.katex-failed .eq-fallback,
html.katex-unavailable .equation[data-latex] .eq-fallback { display: block; }
.eq-image { display: block; }
.eq-image img { max-width: 100%; height: auto; margin: 0 auto; }
.eq-missing {
  display: inline-block;
  padding: 6px 12px;
  border: 1px dashed var(--rule);
  border-radius: 4px;
  color: var(--muted);
  font-family: var(--font-sans);
  font-size: 0.85rem;
}
.eq-number {
  flex: 0 0 auto;
  align-self: center;
  padding-left: 8px;
  color: var(--muted);
  font-size: 0.9rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  text-align: right;
}

/* ---------------------------------------------------------------- tables */
figure.table-figure { margin: 2.1em 0; break-inside: avoid; }
figure.table-figure > figcaption,
.table-caption {
  margin: 0 auto 0.55em;
  max-width: 700px;
  font-size: 0.87rem;
  line-height: 1.65;
  color: var(--muted);
  text-align: center;
}
.table-wrap {
  overflow-x: auto;
  border: 1px solid #e5ddcd;
  border-radius: 6px;
  background: #fff;
}
table.data-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-serif);
  font-size: 0.9rem;
  line-height: 1.55;
}
table.data-table th,
table.data-table td {
  padding: 8px 12px;
  border-bottom: 1px solid #efe8da;
  border-right: 1px solid #f4efe4;
  text-align: left;
  vertical-align: top;
}
table.data-table th:last-child,
table.data-table td:last-child { border-right: 0; }
table.data-table tbody tr:last-child td { border-bottom: 0; }
table.data-table thead th {
  border-bottom: 1.5px solid #d8ceb9;
  background: #f3eee2;
  font-family: var(--font-sans);
  font-size: 0.84rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: #3a362c;
}
table.data-table tbody tr:nth-child(even) { background: #fdfbf7; }
.table-image { text-align: center; }
.table-image img { max-width: 100%; height: auto; }

/* ------------------------------------------------------------ references */
p.reference {
  margin: 0.42em 0;
  padding-left: 2.1em;
  text-indent: -2.1em;
  font-size: 0.845rem;
  line-height: 1.66;
  color: var(--ink-soft);
  overflow-wrap: break-word;
}
p.caption, p.caption-orphan {
  margin: 1.2em 0;
  font-size: 0.86rem;
  color: var(--muted);
  text-align: center;
}

/* --------------------------------------------------- code / footnotes */
pre.code-block {
  margin: 1.1em 0;
  padding: 10px 14px;
  border: 1px solid var(--rule-soft);
  border-radius: 5px;
  background: #f8f6f0;
  font-family: var(--font-mono);
  font-size: 0.8rem;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 4;
  break-inside: avoid;
}
pre.code-block code {
  font-family: inherit;
  font-size: inherit;
  white-space: pre-wrap;
  background: none;
  padding: 0;
}
.footnote-block {
  margin: 1em 0 0.4em;
  padding-top: 6px;
  border-top: 1px solid var(--rule-soft);
  font-size: 0.76rem;
  line-height: 1.6;
  color: var(--muted);
  text-align: left;
  overflow-wrap: anywhere;
  break-inside: avoid;
}

/* --------------------------------------------------------------- missing */
.asset-missing {
  display: inline-block;
  padding: 10px 16px;
  border: 1px dashed #d8cdb8;
  border-radius: 4px;
  background: #faf7f0;
  color: var(--muted);
  font-family: var(--font-sans);
  font-size: 0.82rem;
}

/* --------------------------------------------------------------- appendix */
section.appendix {
  margin-top: 3.2em;
  padding-top: 1.2em;
  border-top: 1px solid var(--rule);
}
.appendix .glossary-en {
  margin-left: 0.6em;
  color: var(--muted);
  font-size: 0.72em;
  font-weight: 500;
  letter-spacing: 0.06em;
}
table.glossary-table { font-size: 0.82rem; table-layout: fixed; }
table.glossary-table td { vertical-align: top; }
.glossary-term { font-weight: 600; }
.glossary-domain, .glossary-usage { color: var(--muted); }
.glossary-sources-cell { width: 22%; }
.glossary-sources summary {
  cursor: pointer;
  color: var(--link);
  font-size: 0.8rem;
}
.glossary-sources .evidence { margin-top: 4px; }
.glossary-missing { color: var(--muted); font-style: italic; }
.evidence { list-style: none; margin: 5px 0 0; padding: 0; }
.evidence li { margin: 4px 0; font-size: 0.78rem; line-height: 1.55; }
.evidence a {
  color: var(--link);
  text-decoration: none;
  border-bottom: 1px dotted #a9c0da;
  overflow-wrap: anywhere;
}
.evidence a:hover { border-bottom-style: solid; }
.evidence .snippet {
  display: block;
  margin-top: 1px;
  color: var(--muted);
  font-size: 0.95em;
}

/* ----------------------------------------------------------------- footer */
.doc-footer {
  max-width: var(--measure);
  margin: 18px auto 0;
  color: var(--muted);
  font-family: var(--font-sans);
  font-size: 12px;
  line-height: 1.7;
  text-align: center;
}
.doc-footer code { font-family: var(--font-mono); font-size: 0.92em; }

/* ------------------------------------------------------------------- misc */
.visually-hidden {
  position: absolute !important;
  width: 1px; height: 1px;
  padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0);
  white-space: nowrap; border: 0;
}
.katex { font-size: 1.04em; }
.katex-display { margin: 0.35em 0; }
::selection { background: #ead9c6; }

/* ---------------------------------------------------------------- responsive */
@media (max-width: 760px) {
  body { padding: 0 0 40px; }
  .doc-banner { border-radius: 0; border-left: 0; border-right: 0; margin-bottom: 0; }
  main.paper { padding: 34px 20px 44px; border-radius: 0; border-left: 0; border-right: 0; }
  .doc-banner .job-id { margin-left: 0; }
  .paper-title { font-size: 1.62rem; }
}

/* ------------------------------------------------------------------- print */
@page { size: A4; margin: 18mm 16mm 20mm; }

@media print {
  html, body { background: #fff !important; }
  body { padding: 0; font-size: 11.5pt; line-height: 1.7; }
  .doc-banner, .doc-footer { display: none !important; }
  main.paper {
    max-width: none;
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }
  .paper-title-block { margin-bottom: 20pt; }
  .paper-title { font-size: 20pt; }
  .abstract-card { break-inside: avoid; }
  h2.sec, h3.sec, h4.sec { break-after: avoid; }
  figure.figure, figure.equation, figure.table-figure, .table-wrap,
  .figure-frame, .abstract-card, img { break-inside: avoid; }
  p.reference { font-size: 9pt; }
  h2.refs-heading { break-before: page; }
  section.appendix { break-before: page; }
  a { color: inherit; text-decoration: none; }
  .evidence a { border-bottom: 0; }
  .evidence a::after { content: " (" attr(href) ")"; font-size: 8pt; color: #666; }
}

/* ------------------------------------------- original figure / table crops */
figure.asset-figure, figure.asset-table {
  margin: 2.15em 0;
  text-align: center;
  break-inside: avoid;
}
figure.asset-figure .figure-frame {
  display: inline-block;
  max-width: 100%;
  padding: 10px;
  border: 1px solid var(--rule-soft);
  border-radius: 4px;
  background: #fff;
}
figure.asset-figure img.asset-img,
figure.asset-table img.asset-img {
  display: block;
  max-width: 100%;
  height: auto;
  width: auto;
  margin: 0 auto;
}
figure.asset-table img.asset-img {
  border: 1px solid var(--rule-soft);
  border-radius: 4px;
  background: #fff;
  padding: 6px;
}
figure.asset-table figcaption.table-caption {
  margin: 0 auto 0.55em;
  max-width: 700px;
  font-size: 0.87rem;
  line-height: 1.65;
  color: var(--muted);
  text-align: center;
}
figure.asset-table { break-inside: avoid; }
figure.asset-figure.orientation-portrait img.asset-img,
figure.asset-table.orientation-portrait img.asset-img {
  max-height: 760px;
}
"""

_HTML_JS = r"""
(function () {
  "use strict";
  var docEl = document.documentElement;
  var equations = Array.prototype.slice.call(
    document.querySelectorAll('.equation[data-latex]')
  );
  var rendered = 0;
  var failed = 0;
  // Readability policy (review fix): wrap first, scale only as a last resort.
  // An over-wide formula is split at top-level operators into independent
  // `.eq-line` rows, each fitted on its own (LINE_MIN_SCALE).  Only rows that
  // cannot be split (matrices, gigantic fractions) may scale down to MIN_SCALE;
  // a row that still overflows at that floor is flagged `data-eq-degraded`.
  var MIN_SCALE = 0.80;
  var LINE_MIN_SCALE = 0.85;
  var WRAP_TRIGGER = 0.92;   // fitted scale below this -> try wrapping first
  var MAX_WRAP_ROWS = 4;
  var degradedCount = 0;
  var wrappedCount = 0;

  // The print stylesheet ships an A4 page with 15mm side margins, so the real
  // printed content width is 180mm = 680.31 CSS px.  Display-equation cards are
  // widened 6mm into the left side margin only (the equation number must stay
  // on-page), giving them 186mm of usable width.
  var PRINT_CONTENT_WIDTH_PX = 186 * 96 / 25.4; // 703.0

  function isPrintArtifact() {
    try {
      return !!(document.body && document.body.getAttribute("data-render-mode") === "print");
    } catch (error) { return false; }
  }

  function px(value) {
    var parsed = parseFloat(value);
    return isFinite(parsed) ? parsed : 0;
  }

  function printableWidth(equation) {
    var main = equation.querySelector(".equation-main");
    var mainWidth = main ? main.clientWidth : 0;
    if (!isPrintArtifact()) { return mainWidth || PRINT_CONTENT_WIDTH_PX; }
    var style = null;
    try { style = window.getComputedStyle(equation); } catch (error) { style = null; }
    var chrome = 0;
    if (style) {
      chrome += px(style.paddingLeft) + px(style.paddingRight);
      chrome += px(style.borderLeftWidth) + px(style.borderRightWidth);
      var gap = px(style.columnGap);
      if (!gap) { gap = px(style.gap); }
      var number = equation.querySelector(".eq-number");
      if (number) {
        chrome += number.getBoundingClientRect().width + (gap || 11.34);
      }
    }
    var width = PRINT_CONTENT_WIDTH_PX - chrome;
    // The same element is also used by the web preview; when the (screen)
    // container is actually narrower than the page, honour the smaller value.
    if (mainWidth > 0) { width = Math.min(width, mainWidth); }
    return width > 40 ? width : 40;
  }

  // Natural width of the widest rendered line: KaTeX multi-line `aligned`
  // output puts several `.mtr` rows in a table, and an outer scrollWidth can
  // miss the widest row, so measure the union of every descendant box.
  function naturalEquationWidth(target) {
    var root = target.querySelector(".katex-display") || target.firstElementChild;
    if (!root) { return 0; }
    var bounds = root.getBoundingClientRect();
    var left = bounds.left;
    var right = bounds.right;
    var nodes = root.querySelectorAll("*");
    for (var i = 0; i < nodes.length; i += 1) {
      var rect = nodes[i].getBoundingClientRect();
      if (!rect || (!rect.width && !rect.height)) { continue; }
      if (rect.left < left) { left = rect.left; }
      if (rect.right > right) { right = rect.right; }
    }
    var width = right - left;
    if (!width) {
      width = root.scrollWidth || 0;
    }
    return width;
  }

  function neededScale(target, equation) {
    target.style.fontSize = "";
    void target.offsetWidth;
    var available = printableWidth(equation);
    var needed = naturalEquationWidth(target);
    if (!available || !needed) { return 1; }
    return needed > available + 1 ? available / needed : 1;
  }

  // Split a single-line LaTeX at top-level binary operators so each row fits.
  // Brace depth and \left...\right pairs are tracked; nested environments abort
  // (they cannot render as independent rows).
  function splitLatexRows(latex, desiredRows) {
    if (!latex || latex.indexOf("\\begin{") >= 0) { return []; }
    var candidates = [];
    var depth = 0;
    var leftRight = 0;
    var index = 0;
    while (index < latex.length) {
      var ch = latex.charAt(index);
      if (ch === "\\") {
        if (latex.substr(index, 5) === "\\left") { leftRight += 1; index += 5; continue; }
        if (latex.substr(index, 6) === "\\right") { leftRight = Math.max(0, leftRight - 1); index += 6; continue; }
        var match = /^\\([a-zA-Z]+|.)/.exec(latex.substr(index));
        if (match) {
          var cmd = match[1];
          if (depth === 0 && leftRight === 0 && (cmd === "quad" || cmd === "qquad")) {
            candidates.push({ start: index });
          }
          index += match[0].length;
          continue;
        }
      }
      if (ch === "{") { depth += 1; }
      else if (ch === "}") { depth = Math.max(0, depth - 1); }
      else if (depth === 0 && leftRight === 0 && (ch === "+" || ch === "-" || ch === "=")) {
        var prev = latex.slice(0, index).replace(/\s+$/, "");
        var lastChar = prev ? prev.charAt(prev.length - 1) : "";
        // A leading unary sign is not a split point.
        if (index > 0 && !(ch === "-" && /[=+\-(,]$/.test(lastChar))) {
          candidates.push({ start: index });
        }
      }
      index += 1;
    }
    if (candidates.length === 0) { return []; }
    var rowsWanted = Math.max(2, Math.min(MAX_WRAP_ROWS, desiredRows || 2));
    var rows = [];
    var cursor = 0;
    var remaining = rowsWanted;
    for (var c = 0; c < candidates.length && remaining > 1; c += 1) {
      var candidate = candidates[c];
      var minPos = cursor + Math.max(8, Math.floor((latex.length - cursor) / (remaining * 2)));
      if (candidate.start < minPos) { continue; }
      rows.push(latex.slice(cursor, candidate.start));
      cursor = candidate.start;
      remaining -= 1;
    }
    rows.push(latex.slice(cursor));
    var cleaned = [];
    for (var r = 0; r < rows.length; r += 1) {
      var row = rows[r].trim();
      if (row) { cleaned.push(row); }
    }
    return cleaned.length > 1 ? cleaned : [];
  }

  function buildRowNode(latex) {
    var line = document.createElement("span");
    line.className = "eq-line";
    line.setAttribute("data-latex", latex);
    var target = document.createElement("span");
    target.className = "eq-math";
    target.setAttribute("aria-hidden", "true");
    line.appendChild(target);
    window.katex.render(latex, target, {
      displayMode: true, throwOnError: true, strict: "ignore", trust: false
    });
    return line;
  }

  function wrapSingleRow(equation, target) {
    var rows = splitLatexRows(equation.getAttribute("data-latex") || "", 2);
    if (rows.length < 2) { return false; }
    var main = equation.querySelector(".equation-main");
    if (!main) { return false; }
    var holder = document.createElement("div");
    holder.className = "equation-lines";
    try {
      for (var i = 0; i < rows.length; i += 1) { holder.appendChild(buildRowNode(rows[i])); }
    } catch (error) { return false; }
    main.insertBefore(holder, target);
    target.style.display = "none";
    wrappedCount += 1;
    equation.setAttribute("data-eq-wrapped", String(rows.length));
    return true;
  }

  function wrapRowElement(equation, rowEl) {
    var rows = splitLatexRows(rowEl.getAttribute("data-latex") || "", 2);
    if (rows.length < 2) { return false; }
    var parent = rowEl.parentNode;
    if (!parent) { return false; }
    var built = [];
    try {
      for (var i = 0; i < rows.length; i += 1) { built.push(buildRowNode(rows[i])); }
    } catch (error) { return false; }
    for (var b = 0; b < built.length; b += 1) { parent.insertBefore(built[b], rowEl); }
    parent.removeChild(rowEl);
    wrappedCount += 1;
    var previous = parseInt(equation.getAttribute("data-eq-wrapped"), 10) || 0;
    equation.setAttribute("data-eq-wrapped", String(previous + rows.length));
    return true;
  }

  function markDegraded(equation, target) {
    if (equation.hasAttribute("data-eq-degraded")) { return; }
    var available = printableWidth(equation);
    var needed = naturalEquationWidth(target);
    if (needed > available + 2) {
      equation.setAttribute("data-eq-degraded", "1");
      degradedCount += 1;
    }
  }

  function fitTarget(target, equation, minScale) {
    target.style.fontSize = "";
    void target.offsetWidth; // force layout at 100%
    var available = printableWidth(equation);
    var needed = naturalEquationWidth(target);
    if (!available || !needed) { return 1; }
    var scale = 1;
    if (needed > available + 1) {
      scale = Math.max(minScale, Math.min(1, available / needed));
      target.style.fontSize = (scale * 100).toFixed(2) + "%";
      // Refinement passes: fraction rounding and font metrics can still leave a
      // couple of pixels of overflow.
      for (var i = 0; i < 4; i += 1) {
        var measured = naturalEquationWidth(target);
        if (measured <= available + 1) { break; }
        scale = Math.max(minScale, scale * ((available / measured) * 0.995));
        target.style.fontSize = (scale * 100).toFixed(2) + "%";
      }
    }
    return scale;
  }

  // Fit one row, wrapping it first when it would otherwise be scaled below the
  // readability trigger.  Returns the list of fitted scales.
  function fitRowList(equation, rows, depth) {
    var lineScales = [];
    for (var i = 0; i < rows.length; i += 1) {
      var rowEl = rows[i];
      var lineTarget = rowEl.querySelector(".eq-math");
      if (!lineTarget || !lineTarget.querySelector(".katex")) { continue; }
      if (depth < 3 && rowEl.getAttribute("data-latex")) {
        var need = neededScale(lineTarget, equation);
        if (need < WRAP_TRIGGER && wrapRowElement(equation, rowEl)) {
          return fitRowList(equation, equation.querySelectorAll(".eq-line"), depth + 1);
        }
      }
      var scale = fitTarget(lineTarget, equation, LINE_MIN_SCALE);
      lineScales.push(scale);
      try {
        rowEl.setAttribute("data-eq-line-fit", scale < 0.999 ? "scaled" : "natural");
      } catch (error) { /* ignore */ }
      if (scale <= LINE_MIN_SCALE + 0.0001) { markDegraded(equation, lineTarget); }
    }
    return lineScales;
  }

  // Each row of a multi-line equation is fitted on its own: the widest row can
  // no longer shrink every other row (that is what made whole derivations tiny).
  function fitEquation(equation) {
    var rows = equation.querySelectorAll(".eq-line");
    if (!rows.length) {
      var target = equation.querySelector(".eq-math");
      if (!target || !target.querySelector(".katex")) { return; }
      var need = neededScale(target, equation);
      if (need < WRAP_TRIGGER && wrapSingleRow(equation, target)) {
        rows = equation.querySelectorAll(".eq-line");
      } else {
        var singleScale = fitTarget(target, equation, MIN_SCALE);
        equation.setAttribute("data-eq-fit", singleScale < 0.999 ? "scaled" : "natural");
        if (singleScale < 0.999) {
          equation.setAttribute("data-eq-scale", singleScale.toFixed(3));
        }
        if (singleScale <= MIN_SCALE + 0.0001) { markDegraded(equation, target); }
        return;
      }
    }
    var lineScales = fitRowList(equation, rows, 0);
    if (!lineScales.length) { return; }
    var scale = Math.min.apply(null, lineScales);
    equation.setAttribute("data-eq-fit", scale < 0.999 ? "scaled" : "natural");
    if (scale < 0.999) {
      equation.setAttribute("data-eq-scale", scale.toFixed(3));
    }
  }

  function fitInlineMath() {
    var scope = document.querySelector("main.paper") || document.body;
    if (!scope || !scope.querySelectorAll) { return; }
    var containers = scope.querySelectorAll("p, li, blockquote, figcaption, .table-caption");
    for (var c = 0; c < containers.length; c += 1) {
      var box = containers[c];
      var available = box.clientWidth;
      if (!available || available < 40) { continue; }
      var math = box.querySelectorAll(".katex");
      for (var m = 0; m < math.length; m += 1) {
        var node = math[m];
        if (node.closest && node.closest(".equation")) { continue; }
        var width = node.getBoundingClientRect ? node.getBoundingClientRect().width : node.offsetWidth;
        if (!width || width <= available * 0.995) { continue; }
        var scale = Math.max(0.72, Math.min(1, (available * 0.98) / width));
        node.style.fontSize = (scale * 100).toFixed(1) + "%";
        node.setAttribute("data-inline-fit", scale < 0.999 ? "scaled" : "natural");
        if (scale < 0.999) { box.setAttribute("data-inline-fit", "scaled"); }
      }
    }
    docEl.setAttribute("data-inline-math-fitted", "1");
  }

  function fitAllEquations() {
    for (var i = 0; i < equations.length; i += 1) {
      try { fitEquation(equations[i]); } catch (error) { /* never break the page */ }
    }
    try { fitInlineMath(); } catch (error) { /* inline fitting is best-effort */ }
    docEl.setAttribute("data-equations-fitted", "1");
    docEl.setAttribute("data-eq-wrapped", String(wrappedCount));
    docEl.setAttribute("data-eq-degraded-count", String(degradedCount));
  }

  if (!window.katex || typeof window.katex.render !== "function") {
    // KaTeX did not load (offline host, 404, CSP...): the CSS reveals the
    // readable plain-text fallback derived from the LaTeX source.
    docEl.classList.add("katex-unavailable");
  } else {
    equations.forEach(function (equation) {
      var rows = equation.querySelectorAll(".eq-line[data-latex]");
      if (rows.length) {
        var allOk = true;
        for (var rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
          var rowLatex = rows[rowIndex].getAttribute("data-latex");
          var rowTarget = rows[rowIndex].querySelector(".eq-math");
          if (!rowLatex || !rowLatex.trim() || !rowTarget) { allOk = false; continue; }
          try {
            window.katex.render(rowLatex, rowTarget, {
              displayMode: true,
              throwOnError: true,
              strict: "ignore",
              trust: false
            });
          } catch (rowError) { allOk = false; }
        }
        if (allOk) {
          equation.classList.add("katex-ok");
          rendered += 1;
        } else {
          equation.classList.remove("katex-ok");
          equation.classList.add("katex-failed");
          failed += 1;
        }
        return;
      }
      var latex = equation.getAttribute("data-latex");
      var target = equation.querySelector(".eq-math");
      if (!latex || !latex.trim() || !target) {
        equation.classList.add("katex-failed");
        failed += 1;
        return;
      }
      try {
        window.katex.render(latex, target, {
          displayMode: true,
          throwOnError: true,
          strict: "ignore",
          trust: false
        });
        equation.classList.add("katex-ok");
        rendered += 1;
      } catch (error) {
        // CSS reveals the plain-text fallback for this equation only.
        equation.classList.remove("katex-ok");
        equation.classList.add("katex-failed");
        failed += 1;
      }
    });

    if (typeof window.renderMathInElement === "function") {
      try {
        window.renderMathInElement(document.querySelector("main.paper") || document.body, {
          delimiters: [
            { left: "\\[", right: "\\]", display: true },
            { left: "\\(", right: "\\)", display: false }
          ],
          throwOnError: false,
          strict: "ignore",
          trust: false,
          errorColor: "#9a5b3a",
          ignoredTags: ["script", "noscript", "style", "textarea", "pre", "code"]
        });
      } catch (error) { /* inline math failure is non-fatal */ }
    }

    // Measure after rendering, then again once the KaTeX web fonts and images
    // have settled (font metrics change the natural width); Chromium prints
    // after the load event / virtual time budget, so the last pass wins.
    fitAllEquations();
    if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === "function") {
      document.fonts.ready.then(function () {
        fitAllEquations();
      }).catch(function () { /* fitting already ran synchronously */ });
    }
    window.addEventListener("load", fitAllEquations);
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(function () {
        fitAllEquations();
        window.requestAnimationFrame(fitAllEquations);
      });
    }
    window.setTimeout(fitAllEquations, 0);
    window.setTimeout(fitAllEquations, 80);
    window.setTimeout(fitAllEquations, 400);
  }
  docEl.setAttribute("data-equations-rendered", String(rendered));
  docEl.setAttribute("data-equations-fallback", String(failed));
  docEl.setAttribute("data-math-ready", "1");
})();
"""

# ---------------------------------------------------------------------------
# print stylesheet: A4 @page, no Chrome header/footer, real KaTeX math, and
# original figure/table crops scaled without rotation or cropping.
# PT-07 A2-1/A2-3: same canonical stack as translated.html and the reader, so
# the headless-Chromium print/PDF embeds the installed Regular CJK face
# ("Noto Serif SC") instead of the legacy heavy-only serif cut.
# ---------------------------------------------------------------------------
_PRINT_CSS = """
@page { size: A4; margin: 16mm 15mm 18mm; }

:root {
  color-scheme: light;
  --ink: #181613;
  --ink-soft: #3d3933;
  --muted: #5f584d;
  --rule: #d8d1c2;
  --accent: #8a4b2a;
  --accent-soft: #f7eee5;
  --link: #1f4f8a;
  /* PT-07 A2-1/A2-3: canonical reader/print stack; see the comment above _PRINT_CSS. */
  --font-cjk: "Noto Serif SC", "Noto Serif CJK SC", "Songti SC", SimSun, "Times New Roman", serif;
  --font-serif: "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, Georgia, "Noto Serif SC", "Noto Serif CJK SC", "Songti SC", SimSun, "Times New Roman", serif;
  --font-sans: "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", sans-serif;
  --font-mono: "Cascadia Mono", Consolas, monospace;
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  background: #fff;
  color: var(--ink);
  font-family: var(--font-serif);
  font-size: 10.5pt;
  line-height: 1.68;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
  text-rendering: optimizeLegibility;
}

sup.cite {
  font-size: 0.68em;
  vertical-align: super;
  line-height: 0;
  letter-spacing: 0.01em;
}

main.paper {
  max-width: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: #fff;
  box-shadow: none;
  border-radius: 0;
}

/* ------------------------------------------------------------- title block */
.paper-title-block {
  margin: 0 0 6mm;
  padding-bottom: 4mm;
  border-bottom: 0.6pt solid var(--rule);
  text-align: center;
  break-inside: avoid;
  page-break-inside: avoid;
}
.paper-title {
  margin: 0 0 2mm;
  font-family: var(--font-sans);
  font-size: 20pt;
  font-weight: 700;
  line-height: 1.32;
  letter-spacing: 0.01em;
}
.source-title {
  margin: 0 0 2mm;
  font-size: 9.6pt;
  font-style: italic;
  color: var(--muted);
}
.paper-authors {
  margin: 0 0 1.6mm;
  font-size: 10.5pt;
  line-height: 1.55;
  color: var(--ink-soft);
}
.paper-provenance {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 7.6pt;
  color: var(--muted);
  letter-spacing: 0.02em;
}
.front-matter {
  margin: 3mm auto 0;
  max-width: 160mm;
  color: var(--muted);
  font-family: var(--font-sans);
  font-size: 7.2pt;
  line-height: 1.5;
  text-align: center;
}
.front-matter p { margin: 0.6mm 0; }

.abstract-card {
  margin: 4.5mm auto 0;
  max-width: 100%;
  padding: 3.2mm 4.2mm;
  border-left: 2pt solid var(--accent);
  border-radius: 0 1.2mm 1.2mm 0;
  background: var(--accent-soft);
  text-align: left;
  break-inside: avoid;
  page-break-inside: avoid;
}
.abstract-card .abstract-label {
  margin-bottom: 1.2mm;
  font-family: var(--font-sans);
  font-size: 7.6pt;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: var(--accent);
}
.abstract-card p {
  margin: 0;
  font-size: 9.4pt;
  line-height: 1.62;
  color: var(--ink-soft);
  text-align: justify;
  text-justify: inter-ideograph;
}

/* ---------------------------------------------------------------- headings */
h2.sec, h3.sec, h4.sec {
  font-family: var(--font-sans);
  color: var(--ink);
  line-height: 1.4;
  break-after: avoid;
  page-break-after: avoid;
}
h2.sec {
  margin: 6.5mm 0 2.4mm;
  padding-bottom: 1.1mm;
  border-bottom: 0.6pt solid var(--rule);
  font-size: 13.5pt;
  font-weight: 700;
}
h3.sec { margin: 4.6mm 0 1.8mm; font-size: 11.4pt; font-weight: 700; }
h4.sec { margin: 3.6mm 0 1.4mm; font-size: 10.4pt; font-weight: 700; color: var(--ink-soft); }
h2.sec:first-child, h3.sec:first-child, h4.sec:first-child { margin-top: 0; }
.paper-body > :first-child { margin-top: 0; }
.sec-num {
  margin-right: 0.5em;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}

/* ------------------------------------------------------- table of contents */
p.toc-entry {
  display: flex;
  align-items: baseline;
  gap: 0.5em;
  margin: 1.1mm 0;
  text-align: left;
  font-size: 10pt;
  break-inside: avoid;
  page-break-inside: avoid;
}
p.toc-entry.toc-level-1 { margin-top: 3mm; font-weight: 700; font-size: 12pt; }
p.toc-entry.toc-level-2 { padding-left: 6mm; }
p.toc-entry.toc-level-3 { padding-left: 12mm; font-size: 9.5pt; }
p.toc-entry.toc-level-4 { padding-left: 17mm; font-size: 9pt; }
.toc-num {
  flex: 0 0 auto;
  min-width: 9mm;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.toc-title { flex: 0 1 auto; }
.toc-leader {
  flex: 1 1 auto;
  min-width: 6mm;
  border-bottom: 0.5pt dotted var(--ink-soft);
  opacity: 0.55;
  transform: translateY(-0.6mm);
}
.toc-page {
  flex: 0 0 auto;
  color: var(--ink-soft);
  font-variant-numeric: tabular-nums;
}

/* -------------------------------------------------------------- paragraphs */
p.para {
  margin: 1.8mm 0;
  text-align: justify;
  text-justify: inter-ideograph;
  overflow-wrap: break-word;
  orphans: 2;
  widows: 2;
}
p.para .katex { white-space: nowrap; }
/* Inline-math derivation lines stay in the text flow (never a display line). */
p.para.para-math-inline { text-align: left; }
p.para.para-math-inline .katex { margin: 0 0.06em; }
/* CJK presets: strict kinsoku breaks around inline maths, no word splitting. */
html[lang^="zh"] p.para,
body[data-target-lang^="zh"] p.para { line-break: strict; word-break: normal; }

p.runin-heading {
  margin: 3.2mm 0 1.4mm;
  font-family: var(--font-sans);
  font-weight: 700;
  font-size: 10.4pt;
}

/* ------------------------------------------------- original figures/tables */
figure.asset-figure, figure.asset-table {
  margin: 4.6mm 0;
  text-align: center;
  break-inside: avoid;
  page-break-inside: avoid;
}
/* Chromium ignores break-inside:avoid on these figures when the remaining page
   space is too small for the crop (observed: caption bottom-of-page + crop on
   the next page for tables 5/7/10).  An atomic inline box cannot be fragmented
   by the page breaker, so the crop and its caption always move together.  The
   image width is pre-capped (PRINT_FIGURE_MAX_HEIGHT_PT) so the unit fits one
   A4 content box. */
.keep-block {
  display: inline-block;
  max-width: 100%;
  vertical-align: top;
  break-inside: avoid;
  page-break-inside: avoid;
}
.keep-block figcaption {
  break-inside: avoid;
  page-break-inside: avoid;
}
figure.asset-figure .figure-frame {
  display: block;
  padding: 0;
  border: 0;
  background: none;
  text-align: center;
}
figure.asset-figure img.asset-img,
figure.asset-table img.asset-img {
  display: block;
  width: auto;
  height: auto;
  max-width: 100%;
  margin: 0 auto;
  border: 0;
  page-break-inside: avoid;
}
/* Portrait crops may be taller than one A4 page at full content width; scale
   down by height only, preserving aspect ratio. Landscape crops use width. */
figure.asset-figure.orientation-portrait img.asset-img,
figure.asset-table.orientation-portrait img.asset-img {
  max-height: 224mm;
}
figure.asset-table.orientation-landscape img.asset-img,
figure.asset-figure.orientation-landscape img.asset-img {
  max-width: 100%;
}
figure.asset-figure figcaption,
figure.asset-table figcaption {
  max-width: 165mm;
  margin: 1.6mm auto 0;
  font-size: 8.6pt;
  line-height: 1.5;
  color: var(--muted);
  text-align: center;
  break-before: avoid;
  page-break-before: avoid;
}
figure.asset-table figcaption.table-caption { margin: 0 auto 1.6mm; }

/* -------------------------------------------------------------- equations */
figure.equation {
  display: flex;
  align-items: center;
  gap: 3mm;
  margin: 3.2mm 0;
  padding: 2mm 3mm;
  border: 0.5pt solid var(--rule);
  border-radius: 1mm;
  background: #fbf8f2;
  break-inside: avoid;
  page-break-inside: avoid;
}
.equation-main { flex: 1 1 auto; min-width: 0; text-align: center; overflow: visible; }
/* Widen equation cards into the LEFT A4 side margin only, so the formula keeps a
   readable font size while the equation number stays inside the page. */
figure.equation { margin-left: -6mm; margin-right: 0; padding: 1.5mm 1.5mm 1.5mm 2mm; }
/* Never clip a display formula (D10/D11): no overflow:hidden / max-width chain.
   The inline script wraps an over-wide formula at top-level operators (each row
   is fitted independently); font-size scaling is only the fallback when a row
   cannot be split. */
.eq-math { display: block; max-width: none; overflow: visible; }
.eq-math .katex-display { margin: 0; }
.eq-math .katex-display > .katex { max-width: none; white-space: nowrap; }
/* One independently fitted block per aligned row (readability: a long row in a
   multi-line derivation no longer shrinks the whole formula). */
.equation-lines { display: block; }
.eq-line { display: block; margin: 0.3mm 0; }
.eq-line .katex-display { margin: 0; }
.eq-line .katex-display > .katex { max-width: none; white-space: nowrap; }
.eq-fallback {
  display: none;
  font-family: var(--font-serif);
  font-style: italic;
  color: var(--ink-soft);
  overflow-wrap: anywhere;
  font-size: 9pt;
}
.equation.katex-failed .eq-fallback,
html.katex-unavailable .equation[data-latex] .eq-fallback { display: block; }
.eq-image { display: block; }
.eq-image img { max-width: 100%; height: auto; margin: 0 auto; }
.eq-missing {
  display: inline-block;
  padding: 1.2mm 2.4mm;
  border: 0.5pt dashed var(--rule);
  border-radius: 1mm;
  color: var(--muted);
  font-family: var(--font-sans);
  font-size: 8.5pt;
}
.eq-number {
  flex: 0 0 auto;
  align-self: center;
  padding-left: 2.5mm;
  color: var(--muted);
  font-size: 8.8pt;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  text-align: right;
}
.katex-display { margin: 0.8mm 0; }
.katex { font-size: 1.08em; }

/* ------------------------------------------------------------- references */
p.reference {
  margin: 1.1mm 0;
  padding-left: 5mm;
  text-indent: -5mm;
  font-size: 8.3pt;
  line-height: 1.45;
  color: var(--ink-soft);
  overflow-wrap: break-word;
  orphans: 2;
  widows: 2;
}
p.caption, p.caption-orphan {
  margin: 3mm 0;
  font-size: 8.6pt;
  color: var(--muted);
  text-align: center;
}

/* --------------------------------------------------- code / footnotes */
pre.code-block {
  margin: 2.6mm 0;
  padding: 1.8mm 2.6mm;
  border: 0.5pt solid var(--rule);
  border-radius: 0.8mm;
  background: #f8f6f0;
  font-family: var(--font-mono);
  font-size: 7.6pt;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 4;
  break-inside: avoid;
  page-break-inside: avoid;
}
pre.code-block code {
  font-family: inherit;
  font-size: inherit;
  white-space: pre-wrap;
  background: none;
  padding: 0;
}
.footnote-block {
  margin: 2.2mm 0 1mm;
  padding-top: 1.2mm;
  border-top: 0.4pt solid var(--rule);
  font-size: 7.4pt;
  line-height: 1.45;
  color: var(--muted);
  text-align: left;
  overflow-wrap: anywhere;
  break-inside: avoid;
  page-break-inside: avoid;
}

/* --------------------------------------------------------------- appendix */
section.appendix { margin-top: 7mm; }
section.appendix h2.sec { margin-top: 0; }
.appendix .glossary-en { margin-left: 0.5em; color: var(--muted); font-size: 0.7em; font-weight: 500; }
table.data-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-serif);
  font-size: 8.1pt;
  line-height: 1.4;
}
table.data-table th, table.data-table td {
  padding: 1.2mm 1.6mm;
  border: 0.5pt solid #cfc7b7;
  text-align: left;
  vertical-align: top;
}
table.data-table thead th {
  background: #efe9dc;
  font-family: var(--font-sans);
  font-size: 7.8pt;
  font-weight: 700;
}
table.data-table tbody tr:nth-child(even) { background: #fbf9f4; }
.glossary-term { font-weight: 600; }
.glossary-domain, .glossary-usage { color: var(--muted); }
.glossary-sources-cell { width: 20%; }
.glossary-sources summary { color: var(--link); font-size: 7.2pt; }
.glossary-sources .evidence { margin-top: 0.4mm; }
.glossary-missing { color: var(--muted); font-style: italic; }
.glossary-meta { font-size: 7.6pt; color: var(--muted); }
.evidence { list-style: none; margin: 0.8mm 0 0; padding: 0; }
.evidence li { margin: 0.5mm 0; font-size: 7.2pt; line-height: 1.4; }
.evidence a { color: inherit; text-decoration: none; border-bottom: 0.3pt dotted #a9c0da; }
.evidence .snippet { display: block; color: var(--muted); font-size: 0.94em; }
.evidence a[href]::after { content: " (" attr(href) ")"; font-size: 0.9em; color: var(--muted); overflow-wrap: anywhere; }

/* ------------------------------------------------------------------- misc */
.asset-missing {
  display: inline-block;
  padding: 2mm 4mm;
  border: 0.5pt dashed #c9bfae;
  color: var(--muted);
  font-family: var(--font-sans);
  font-size: 8pt;
}
.doc-banner, .doc-footer { display: none !important; }
a { color: inherit; text-decoration: none; }
img { page-break-inside: avoid; }
.visually-hidden { display: none; }
"""


_ALIGNED_ENV_RE = re.compile(
    r"^\s*\\begin\{(aligned|align|split|gathered)\}(.*)\\end\{\1\}\s*$", re.S
)


def _split_aligned_rows(latex: str) -> list[str]:
    """Split a top-level aligned environment into its rows.

    Rendering every row as its own block-level line lets the print script fit
    each line independently, so a single long row in a multi-line derivation no
    longer forces the whole formula to a tiny font size.  Row content is kept
    verbatim (minus the alignment tabs/ampersands) and every row is a complete
    KaTeX expression.
    """
    match = _ALIGNED_ENV_RE.match(latex or "")
    if not match:
        return []
    body = match.group(2)
    rows: list[str] = []
    current: list[str] = []
    depth = 0
    index = 0
    while index < len(body):
        char = body[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth = max(0, depth - 1)
        if char == "\\" and body.startswith("\\\\", index) and depth == 0:
            rows.append("".join(current))
            current = []
            index += 2
            continue
        current.append(char)
        index += 1
    rows.append("".join(current))
    cleaned: list[str] = []
    for row in rows:
        row = row.strip()
        if row.startswith("&"):
            row = row[1:].lstrip()
        if row.endswith("&"):
            row = row[:-1].rstrip()
        row = row.replace("&", "\\quad ")
        if row:
            cleaned.append(row)
    if len(cleaned) < 2:
        return []
    # Only split structurally simple rows; a nested environment would not render
    # on its own and must stay in the original single KaTeX call.
    for row in cleaned:
        if "\\begin{" in row or "\\end{" in row:
            return []
    return cleaned


def _html_equation(entry: dict, model: PaperModel) -> str:
    safe_id = _safe_id(entry.get("id"))
    latex = (entry.get("latex") or "").strip()
    number = entry.get("eq_number")
    is_zh = model.is_zh
    attrs = ""
    number_html = (
        f'<span class="eq-number" data-eq-number="{_esc_attr(number)}">({_esc(number)})</span>'
        if number else ""
    )
    if latex:
        # Contract P1: a formula with LaTeX is never rendered from `eq-raw`
        # extraction text and never from a screenshot.  The hidden
        # `.eq-fallback` only becomes visible if KaTeX itself fails at runtime,
        # so a broken LaTeX can never produce a blank equation.
        attrs = f' data-latex="{_esc_attr(latex)}" data-katex="on"'
        confidence = entry.get("confidence")
        if confidence is not None:
            attrs += f' data-latex-confidence="{_esc_attr(confidence)}"'
        fallback_text = latex_to_plain(latex)
        aligned_rows = _split_aligned_rows(latex)
        if len(aligned_rows) > 1:
            line_html = "".join(
                f'<span class="eq-line" data-latex="{_esc_attr(row)}">'
                f'<span class="eq-math" aria-hidden="true"></span></span>'
                for row in aligned_rows
            )
            body = (
                f'<div class="equation-lines">{line_html}</div>'
                f'<span class="eq-fallback" aria-hidden="true">{_esc(fallback_text)}</span>'
            )
        else:
            body = (
                '<span class="eq-math" aria-hidden="true"></span>'
                f'<span class="eq-fallback" aria-hidden="true">{_esc(fallback_text)}</span>'
            )
    else:
        image = entry.get("image")
        if image and image.get("exists"):
            # Legacy job only (new jobs always carry LaTeX): fall back to the
            # original crop instead of showing extracted text fragments.
            image_size = (
                _png_intrinsic_size(image.get("abs", "")) if image.get("abs") else None
            )
            image_style = _image_pt_style(
                image_size[0] if image_size else 0,
                image_size[1] if image_size else 0,
                300,
                max_height_pt=PRINT_FIGURE_MAX_HEIGHT_PT,
            )
            label = "公式图片（旧版作业回退）" if is_zh else "Equation image (legacy fallback)"
            body = (
                '<span class="eq-image">'
                f'<img src="{_esc_attr(image["rel"])}" style="{image_style}"'
                f' alt="{_esc_attr(label)}" decoding="sync"></span>'
            )
            attrs = ' data-legacy-crop="1"'
        else:
            # Neither LaTeX nor a crop: show an honest placeholder.  The
            # extraction source text is *not* a formula and must never leak.
            message = (
                "公式未能重建（无可用 LaTeX），请核对原文"
                if is_zh else "Equation could not be rebuilt (no LaTeX available)"
            )
            body = f'<span class="eq-missing" role="note">{_esc(message)}</span>'
            attrs = ' data-equation-missing="1"'
    return (
        f'<figure class="equation" id="eq-{safe_id}"{attrs}>'
        f'<div class="equation-main">{body}</div>'
        f"{number_html}</figure>"
    )


_FIGURE_LABEL_RE = re.compile(
    r"^\s*((?:Figure|Fig\.?|图|表|Table|插图|图表)\s*[\dA-Za-z][\dA-Za-z.\-]*|插图|图表)",
    re.IGNORECASE,
)


def _asset_alt(caption: str, model: PaperModel, kind: str = "figure") -> str:
    """Short alt text (e.g. ``图 1``) so a failed image never shows the caption twice."""
    match = _FIGURE_LABEL_RE.match(_clean_text(caption))
    if match:
        return match.group(1).strip()
    if kind == "table":
        return "表格" if model.is_zh else "table"
    return "插图" if model.is_zh else "figure"


def _asset_data_attrs(asset: dict | None) -> str:
    """``data-*`` bookkeeping recorded on both the wrapper and the <img>."""
    if not asset:
        return ""
    return (
        f' data-asset-index="{asset["index"]}"'
        f' data-asset-id="{_esc_attr(asset["id"])}"'
        f' data-asset-kind="{_esc_attr(asset["kind"])}"'
        f' data-orientation="{_esc_attr(asset["orientation"])}"'
        f' data-rotation="{asset["rotation"]}"'
    )


def _asset_img_html(asset: dict, caption: str, model: PaperModel, kind: str) -> str:
    """The original crop, inserted by index; intrinsic orientation is preserved.

    ``_image_pt_style`` maps 300-dpi pixels to physical points so a large crop
    is not silently upscaled by the browser's 96-dpi CSS pixel assumption.
    """
    style = _image_pt_style(
        asset.get("width"), asset.get("height"), asset.get("dpi", 300),
        max_height_pt=PRINT_FIGURE_MAX_HEIGHT_PT,
    )
    return (
        f'<img class="asset-img" src="{_esc_attr(asset["rel"])}"'
        f' alt="{_esc_attr(_asset_alt(caption, model, kind))}"'
        f' width="{asset["width"]}" height="{asset["height"]}"'
        f' style="{style}"'
        f"{_asset_data_attrs(asset)}"
        ' decoding="sync">'
    )


def _html_figure(entry: dict, model: PaperModel) -> str:
    safe_id = _safe_id(entry.get("id"))
    caption = entry.get("caption") or ""
    asset = entry.get("asset")
    classes = "figure asset-figure"
    if asset:
        classes += f' orientation-{asset["orientation"]}'
    caption_html = (
        f'<figcaption class="figure-caption">{_inline_html(caption, model)}</figcaption>'
        if caption else ""
    )
    if asset:
        frame = (
            '<div class="figure-frame">'
            f"{_asset_img_html(asset, caption, model, 'figure')}</div>"
        )
    else:
        frame = '<div class="asset-missing">原始插图缺失</div>'
    # ``keep-block`` is an atomic inline box in print media: Chromium must move
    # the whole crop+caption to the next page instead of splitting them.
    return (
        f'<figure class="{classes}" id="fig-{safe_id}"{_asset_data_attrs(asset)}>'
        f'<div class="keep-block">{frame}{caption_html}</div></figure>'
    )


def _html_table_figure(entry: dict, model: PaperModel) -> str:
    safe_id = _safe_id(entry.get("id"))
    caption = entry.get("caption") or ""
    asset = entry.get("asset")
    classes = "table-figure asset-table"
    if asset:
        classes += f' orientation-{asset["orientation"]}'
    caption_html = (
        f'<figcaption class="table-caption">{_inline_html(caption, model)}</figcaption>'
        if caption else ""
    )
    if asset:
        image_html = _asset_img_html(asset, caption, model, "table")
    else:
        image_html = '<div class="asset-missing">原始表格裁剪缺失</div>'
    return (
        f'<figure class="{classes}" id="tab-{safe_id}"{_asset_data_attrs(asset)}>'
        f'<div class="keep-block">{caption_html}{image_html}</div></figure>'
    )


def _html_code_block(entry: dict, model: PaperModel) -> str:
    """Verbatim code listing: monospace, preserved whitespace, never translated."""
    safe_id = _safe_id(entry.get("id"))
    text = entry.get("text") or ""
    return (
        f'<pre class="code-block" id="blk-{safe_id}">'
        f"<code>{_esc(text)}</code></pre>"
    )


def _html_footnote_block(entry: dict, model: PaperModel) -> str:
    """Small-print footnote (marker + authors/URLs kept in the source language)."""
    safe_id = _safe_id(entry.get("id"))
    raw = str(entry.get("text") or "")
    rows: list[str] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        match = re.match(r"^(\d{1,3})\s*(.*)$", line)
        marker = match.group(1) if match else ""
        body = match.group(2) if match else line
        marker_html = (
            f'<span class="fn-marker" style="font-weight:600;margin-right:4px">[{marker}]</span>'
            if marker
            else ""
        )
        rows.append(
            f'<div class="fn-line" style="margin:0 0 2px 0">'
            f"{marker_html}{_esc(body)}</div>"
        )
    if not rows:
        rows.append('<div class="fn-line"></div>')
    return (
        f'<aside class="footnote-block" id="blk-{safe_id}" role="doc-footnote">'
        f'{"".join(rows)}</aside>'
    )


def _glossary_sources_html(sources, is_zh: bool, collapsible: bool = True) -> str:
    """Source list (title + url) for one glossary row; collapsible on the web."""
    items = []
    for source in sources or []:
        if not isinstance(source, dict):
            continue
        url = _safe_url(source.get("url")) or ""
        title = _clean_glossary_label(source.get("title")) or url
        label = title or ("来源" if is_zh else "source")
        if url:
            link = (
                f'<a href="{_esc_attr(url)}" target="_blank" rel="noreferrer">'
                f"{_esc(label)}</a>"
            )
        else:
            link = f"<span>{_esc(label)}</span>"
        items.append(f"<li>{link}</li>")
    if not items:
        return '<span class="glossary-missing">—</span>'
    if not collapsible:
        # Print HTML: <details> is collapsed when Chromium prints; render the
        # source list inline so the PDF appendix actually shows its evidence.
        return f'<ul class="evidence">{"".join(items)}</ul>'
    summary = f"来源（{len(items)}）" if is_zh else f"Sources ({len(items)})"
    return (
        '<details class="glossary-sources">'
        f"<summary>{_esc(summary)}</summary>"
        f'<ul class="evidence">{"".join(items)}</ul></details>'
    )


def _glossary_html(model: PaperModel, mode: str = "web") -> str:
    """Appendix glossary table (contract §3: no status/confidence column)."""
    items = model.visible_glossary()
    if not items:
        return ""
    is_zh = model.is_zh
    collapsible = mode != "print"
    heading = "附录 · 术语对照表" if is_zh else "Appendix · Glossary"
    headers = (
        ("术语", "译名", "领域", "定义/性质", "常用方向", "来源")
        if is_zh
        else ("Term", "Translation", "Domain", "Definition", "Usage", "Sources")
    )
    empty = '<span class="glossary-missing">—</span>'
    rows = []
    for item in items:
        # Legacy jobs only had a free-form note: show it as the definition.
        definition = item.get("definition") or item.get("note") or ""
        definition_html = _esc(definition) if definition else empty
        usage = item.get("usage") or ""
        usage_html = _esc(usage) if usage else empty
        domain = item.get("domain") or ""
        domain_html = _esc(domain) if domain else empty
        rows.append(
            "<tr>"
            f'<td class="glossary-term">{_esc(item.get("term"))}</td>'
            f'<td><span class="term-translation">{_esc(item.get("translation"))}</span></td>'
            f'<td class="glossary-domain">{domain_html}</td>'
            f'<td class="glossary-definition">{definition_html}</td>'
            f'<td class="glossary-usage">{usage_html}</td>'
            f'<td class="glossary-sources-cell">'
            f'{_glossary_sources_html(item.get("sources"), is_zh, collapsible)}</td>'
            "</tr>"
        )
    count_note = (
        f'<p class="glossary-meta">共 {len(items)} 条术语；来源可展开查看。</p>'
        if is_zh else
        f'<p class="glossary-meta">{len(items)} terms; sources are collapsible.</p>'
    )
    header_html = "".join(f'<th scope="col">{_esc(header)}</th>' for header in headers)
    return (
        '<section class="appendix" id="glossary" aria-labelledby="glossary-heading">'
        f'<h2 class="sec level-1 ref-heading" id="glossary-heading">{heading}'
        '<span class="glossary-en">Glossary</span></h2>'
        '<div class="table-wrap"><table class="data-table glossary-table">'
        f"<thead><tr>{header_html}</tr></thead>"
        f'<tbody>{"".join(rows)}</tbody></table></div>'
        f"{count_note}</section>"
    )


def _katex_urls(katex_base: str, mode: str):
    """URLs for the KaTeX assets: served by the plugin (web) or job-local (print)."""
    if mode == "print":
        prefix = LOCAL_KATEX_DIR.strip("/") + "/"
        return (
            prefix + "katex.min.css",
            prefix + "katex.min.js",
            prefix + "contrib/auto-render.min.js",
        )
    return (
        _katex_url(katex_base, "katex.min.css"),
        _katex_url(katex_base, "katex.min.js"),
        _katex_url(katex_base, "contrib/auto-render.min.js"),
    )


def render_html(model: PaperModel, katex_base: str, mode: str = "web") -> str:
    """Render the translated paper.

    ``mode="web"`` is the plugin preview served at
    ``/paper-translator/api/file?name=translated.html`` (KaTeX served by the
    plugin).  ``mode="print"`` is ``translated.print.html`` for
    ``file://`` + headless Chromium printing: job-local ``katex/`` assets,
    A4 print CSS, no interactive chrome, and real KaTeX formulas.
    """
    mode = "print" if mode == "print" else "web"
    katex_css, katex_js, katex_autorender = _katex_urls(katex_base, mode)
    lang = model.target_lang or "zh-CN"
    title = model.title or ("未命名论文" if model.is_zh else "Untitled paper")

    body_blocks: list[str] = []
    for entry in model.entries:
        kind = entry.get("kind")
        if kind == "heading":
            level = entry.get("level", 1)
            tag = "h2" if level <= 1 else ("h3" if level == 2 else "h4")
            number = entry.get("display_number")
            number_html = (
                f'<span class="sec-num">{_esc(number)}</span>' if number else ""
            )
            body_blocks.append(
                f'<{tag} class="sec level-{level}" id="blk-{_safe_id(entry.get("id"))}">'
                f'{number_html}<span class="sec-title">{_inline_html(entry.get("text", ""), model)}</span>'
                f"</{tag}>"
            )
        elif kind == "reference_heading":
            body_blocks.append(
                f'<h2 class="sec level-1 ref-heading refs-heading" id="blk-{_safe_id(entry.get("id"))}">'
                f'<span class="sec-title">{_inline_html(entry.get("text", ""), model)}</span></h2>'
            )
        elif kind == "reference":
            body_blocks.append(
                f'<p class="reference" id="blk-{_safe_id(entry.get("id"))}">'
                f'{_inline_html(entry.get("text", ""), model, citations=False)}</p>'
            )
        elif kind == "code":
            body_blocks.append(_html_code_block(entry, model))
        elif kind == "footnote":
            body_blocks.append(_html_footnote_block(entry, model))
        elif kind == "equation":
            body_blocks.append(_html_equation(entry, model))
        elif kind == "figure":
            body_blocks.append(_html_figure(entry, model))
        elif kind == "table":
            body_blocks.append(_html_table_figure(entry, model))
        elif kind == "caption":
            body_blocks.append(
                f'<p class="caption caption-orphan">{_inline_html(entry.get("text", ""), model)}</p>'
            )
        elif kind == "toc_entry":
            level = int(entry.get("level", 1) or 1)
            level = max(1, min(level, 4))
            number = _clean_text(entry.get("number"))
            toc_page = _clean_text(entry.get("toc_page"))
            number_html = (
                f'<span class="toc-num">{_esc(number)}</span>' if number else ""
            )
            page_html = (
                f'<span class="toc-page">{_esc(toc_page)}</span>' if toc_page else ""
            )
            body_blocks.append(
                f'<p class="toc-entry toc-level-{level}"'
                f' id="blk-{_safe_id(entry.get("id"))}">'
                f'{number_html}'
                f'<span class="toc-title">{_inline_html(entry.get("text", ""), model)}</span>'
                f'<span class="toc-leader" aria-hidden="true"></span>'
                f"{page_html}</p>"
            )
        elif kind == "runin":
            body_blocks.append(
                f'<p class="para runin-heading" id="blk-{_safe_id(entry.get("id"))}">'
                f'{_inline_html(entry.get("text", ""), model)}</p>'
            )
        else:  # paragraph
            source_lang_text = entry.get("source_lang_text")
            class_attr = "para para-source" if source_lang_text else "para"
            if _inline_math_only(entry.get("text", "")):
                class_attr += " para-math-inline"
            source_attr = ' data-fallback="source"' if source_lang_text else ""
            body_blocks.append(
                f'<p class="{class_attr}"{source_attr} id="blk-{_safe_id(entry.get("id"))}">'
                f'{_inline_html(entry.get("text", ""), model)}</p>'
            )

    counts = model.counts
    counts_text = (
        f"{counts['blocks']} 块 · {counts['figures']} 图 · "
        f"{counts['tables']} 表 · {counts['equations']} 公式"
    )
    abstract_label = "摘要" if model.is_zh else "Abstract"
    front_matter_html = ""
    if model.front_matter:
        front_lines = "".join(
            f"<p>{_esc(item.get('text', '')) if item.get('verbatim') else _inline_html(item.get('text', ''), model)}</p>"
            for item in model.front_matter
        )
        front_matter_html = (
            '<div class="front-matter" aria-label="front matter">'
            f"{front_lines}</div>"
        )
    abstract_html = ""
    if model.abstract:
        abstract_html = (
            '<aside class="abstract-card" aria-label="abstract" '
            'data-abstract-translated="true">'
            f'<div class="abstract-label">{abstract_label}</div>'
            f"<p>{_inline_html(model.abstract, model)}</p></aside>"
        )
    source_title_html = ""
    if model.source_title:
        source_title_html = (
            f'<p class="source-title" lang="{_esc_attr(model.source_lang)}">'
            f"{_esc(model.source_title)}</p>"
        )
    authors_html = (
        f'<p class="paper-authors">{_inline_html(model.authors, model)}</p>'
        if model.authors else ""
    )
    provenance = _esc(
        f"翻译自 {model.source_name} · {model.source_lang} → {model.target_lang} · "
        f"{model.translated_blocks}/{model.rendered_blocks} 个内容块已翻译"
    )
    glossary_html = _glossary_html(model, mode)
    body_html = "\n".join(body_blocks)
    footnote = (
        "由 DSH Paper Translator 生成 · 公式由 KaTeX 排版，原 PDF 图片裁剪作为兜底 · "
        f"<code>{_esc(RENDERER_ID)}/{RENDERER_VERSION}</code>"
    )

    banner = (
        '<div class="doc-banner" role="note">'
        '<span class="badge">DSH Paper Translator</span>'
        f'<span><span class="k">源文件</span>{_esc(model.source_name)}</span>'
        f'<span><span class="k">目标语言</span>{_esc(model.target_lang)}</span>'
        f'<span><span class="k">规模</span>{_esc(counts_text)}</span>'
        f'<span class="job-id">job: {_esc(model.job_id)}</span>'
        "</div>"
    )

    css = _PRINT_CSS if mode == "print" else _HTML_CSS
    head_lines = [
        "<head>",
        '<meta charset="utf-8">',
        '<meta name="color-scheme" content="light">',
    ]
    if mode == "web":
        head_lines.append('<meta name="viewport" content="width=device-width, initial-scale=1">')
    head_lines.extend([
        f"<title>{_esc(title)}</title>",
        f'<meta name="generator" content="{_esc_attr(RENDERER_ID)} {RENDERER_VERSION}">',
        f'<meta name="translation-target" content="{_esc_attr(model.target_lang)}">',
        f'<meta name="render-mode" content="{mode}">',
        f'<link rel="stylesheet" href="{_esc_attr(katex_css)}">',
        "<style>",
        css,
        "</style>",
        "</head>",
    ])
    parts = [
        "<!doctype html>",
        f'<html lang="{_esc_attr(lang)}">',
        *head_lines,
        f'<body data-job="{_esc_attr(model.job_id)}" data-target-lang="{_esc_attr(model.target_lang)}"'
        f' data-source-lang="{_esc_attr(model.source_lang)}" data-render-mode="{mode}">',
    ]
    if mode == "web":
        parts.append(banner)
    parts.extend([
        '<main class="paper" id="paper">',
        '<article class="paper-inner">',
        '<header class="paper-title-block">',
        f'<h1 class="paper-title">{_inline_html(title, model)}</h1>',
        source_title_html,
        authors_html,
        f'<p class="paper-provenance">{provenance}</p>',
        front_matter_html,
        abstract_html,
        "</header>",
        '<div class="paper-body">',
        body_html,
        "</div>",
        glossary_html,
        "</article>",
        "</main>",
    ])
    if mode == "web":
        parts.append(f'<footer class="doc-footer"><p>{footnote}</p></footer>')
    parts.extend([
        f'<script src="{_esc_attr(katex_js)}"></script>',
        f'<script src="{_esc_attr(katex_autorender)}"></script>',
        "<script>",
        _HTML_JS,
        "</script>",
        "</body>",
        "</html>",
        "",
    ])
    return "\n".join(parts)


# ---------------------------------------------------------------------------
# Markdown rendering
# ---------------------------------------------------------------------------
def _md_escape(value) -> str:
    """Escape HTML-significant characters so Markdown output can never carry raw HTML."""
    return str(value or "").replace("<", "&lt;").replace(">", "&gt;")


def _md_cell(value: str) -> str:
    cell = _md_escape(value).replace("|", "\\|").replace("\n", " ").strip()
    return cell or " "


def _md_table(rows) -> list[str]:
    if not rows:
        return []
    width = max(len(row) for row in rows)
    padded = [list(row) + [""] * (width - len(row)) for row in rows]
    lines = ["| " + " | ".join(_md_cell(cell) for cell in padded[0]) + " |"]
    lines.append("| " + " | ".join("---" for _ in range(width)) + " |")
    for row in padded[1:]:
        lines.append("| " + " | ".join(_md_cell(cell) for cell in row) + " |")
    return lines


def render_markdown(model: PaperModel) -> str:
    lines: list[str] = []
    title = model.title or "Untitled paper"
    lines.append(f"# {_md_escape(title)}")
    lines.append("")
    if model.source_title:
        lines.append(f"*{_md_escape(model.source_title)}*")
        lines.append("")
    if model.authors:
        lines.append(f"**{_md_escape(model.authors)}**")
        lines.append("")
    if model.abstract:
        label = "摘要" if model.is_zh else "Abstract"
        lines.append(f"> **{label}**：{_md_escape(model.abstract)}")
        lines.append("")
    if model.front_matter:
        for item in model.front_matter:
            lines.append(f"*{_md_escape(item.get('text', ''))}*")
        lines.append("")
    lines.append(
        f"<!-- source: {model.source_name} | {model.source_lang} -> "
        f"{model.target_lang} | generated by {RENDERER_ID}/{RENDERER_VERSION} -->"
    )
    lines.append("")

    for entry in model.entries:
        kind = entry.get("kind")
        if kind == "heading":
            level = min(int(entry.get("level", 1)) + 1, 6)
            number = entry.get("display_number")
            prefix = f"{number} " if number else ""
            lines.append(f'{"#" * level} {prefix}{_md_escape(entry.get("text", ""))}')
            lines.append("")
        elif kind == "reference_heading":
            lines.append(f"## {_md_escape(entry.get('text', ''))}")
            lines.append("")
        elif kind == "reference":
            lines.append(_md_escape(entry.get("text", "")))
            lines.append("")
        elif kind == "code":
            lines.append("```")
            lines.extend((entry.get("text") or "").split("\n"))
            lines.append("```")
            lines.append("")
        elif kind == "footnote":
            lines.append(f"> {_md_escape(entry.get('text', ''))}")
            lines.append("")
        elif kind == "equation":
            latex = (entry.get("latex") or "").strip()
            number = entry.get("eq_number")
            if latex:
                # The stored LaTeX never carries \tag; the Markdown form adds it
                # so a KaTeX-capable Markdown renderer still shows the number.
                tex = latex + (f" \\tag{{{number}}}" if number else "")
                lines.append("$$")
                lines.append(tex)
                lines.append("$$")
            elif entry.get("image"):
                alt = f"公式 {number}" if number else "公式"
                lines.append(f"![{alt}]({entry['image']['rel']})")
            else:
                lines.append("*(公式未能重建：无可用 LaTeX)*")
            lines.append("")
        elif kind == "figure":
            caption = entry.get("caption") or "插图"
            asset = entry.get("asset")
            if asset:
                lines.append(f"![{_md_escape(caption)}]({asset['rel']})")
            else:
                lines.append(f"*{_md_escape(caption)}*")
            lines.append("")
        elif kind == "table":
            # Original table crop only — the Markdown fallback never rebuilds
            # a table from translated cell rows (that is unreadable by design).
            caption = entry.get("caption") or ""
            asset = entry.get("asset")
            if caption:
                lines.append(f"**{_md_escape(caption)}**")
                lines.append("")
            if asset:
                lines.append(f"![{_md_escape(caption or '表格')}]({asset['rel']})")
                lines.append("")
            else:
                lines.append("*(原始表格裁剪缺失)*")
                lines.append("")
        elif kind == "caption":
            lines.append(f"*{_md_escape(entry.get('text', ''))}*")
            lines.append("")
        elif kind == "toc_entry":
            level = int(entry.get("level", 1) or 1)
            level = max(1, min(level, 4))
            number = _clean_text(entry.get("number"))
            toc_page = _clean_text(entry.get("toc_page"))
            indent = "  " * (level - 1)
            prefix = f"{number} " if number else ""
            suffix = f" ........ {toc_page}" if toc_page else ""
            lines.append(
                f"{indent}- {prefix}{_md_escape(entry.get('text', ''))}{suffix}"
            )
        elif kind == "runin":
            lines.append(f"**{_md_escape(entry.get('text', ''))}**")
            lines.append("")
        else:
            lines.append(_md_escape(entry.get("text", "")))
            lines.append("")

    glossary_items = model.visible_glossary()
    if glossary_items:
        is_zh = model.is_zh
        lines.append("## 术语对照表 / Glossary" if is_zh else "## Glossary")
        lines.append("")
        rows = [[
            "术语" if is_zh else "Term",
            "译名" if is_zh else "Translation",
            "领域" if is_zh else "Domain",
            "定义/性质" if is_zh else "Definition",
            "常用方向" if is_zh else "Usage",
            "来源" if is_zh else "Sources",
        ]]
        for item in glossary_items:
            source_bits = []
            for source in item.get("sources") or []:
                if not isinstance(source, dict):
                    continue
                url = _safe_url(source.get("url"))
                label = _clean_glossary_label(source.get("title")) or url or ""
                if url:
                    source_bits.append(f"[{_md_escape(label)}]({url})")
                elif label:
                    source_bits.append(_md_escape(label))
            definition = item.get("definition") or item.get("note") or ""
            rows.append([
                _md_escape(item.get("term") or ""),
                _md_escape(item.get("translation") or ""),
                _md_escape(item.get("domain") or ""),
                _md_escape(definition),
                _md_escape(item.get("usage") or ""),
                "；".join(source_bits),
            ])
        lines.extend(_md_table(rows))
        lines.append("")

    return "\n".join(lines).strip() + "\n"


# ---------------------------------------------------------------------------
# PDF rendering (PyMuPDF Story)
# ---------------------------------------------------------------------------
def _font_dirs() -> list[str]:
    """Font directories of the *running* platform (detected, never assumed).

    Windows paths are only built on Windows; macOS keeps its CJK faces in
    /System/Library/Fonts *and* /System/Library/Fonts/Supplemental (Songti.ttc,
    Arial Unicode.ttf), and Homebrew installs land under the Homebrew prefix.
    """
    dirs: list[str] = []
    if sys.platform == "win32":
        windir = os.environ.get("WINDIR") or r"C:\Windows"
        dirs.append(os.path.join(windir, "Fonts"))
        local_appdata = os.environ.get("LOCALAPPDATA")
        if local_appdata:
            dirs.append(os.path.join(local_appdata, "Microsoft", "Windows", "Fonts"))
    dirs.extend([
        "/usr/share/fonts/opentype/noto",
        "/usr/share/fonts/truetype/noto",
        "/usr/share/fonts/noto-cjk",
        "/usr/share/fonts/truetype/arphic",
        "/System/Library/Fonts",
        "/System/Library/Fonts/Supplemental",
        "/Library/Fonts",
        "/opt/homebrew/share/fonts",
        "/usr/local/share/fonts",
        os.path.expanduser("~/Library/Fonts"),
        os.path.expanduser("~/.fonts"),
        os.path.expanduser("~/.local/share/fonts"),
    ])
    return dirs


def _load_font(names: list[str], warnings: list[str], role: str, override: str | None = None):
    """Return (bytes, family_name, path) for the first readable candidate."""
    candidates: list[str] = []
    if override:
        candidates.append(override)
    dirs = _font_dirs()
    for name in names:
        if os.path.isabs(name):
            candidates.append(name)
            continue
        for directory in dirs:
            candidates.append(os.path.join(directory, name))
    for path in candidates:
        try:
            if not os.path.isfile(path):
                continue
            # PT-07 A2-3: never embed a heavy/black cut, not even via --pdf-font.
            if _HEAVY_FONT_FILE_RE.search(os.path.basename(path)):
                warnings.append(f"跳过 Heavy 字重的 {role} 字体文件，避免 PDF 文本过粗：{os.path.basename(path)}")
                continue
            size = os.path.getsize(path)
            # macOS ships its CJK faces as large collections (Songti.ttc is
            # ~64 MB); the old 60 MB ceiling silently skipped every one of them.
            if size < 200_000 or size > 96 * 1024 * 1024:
                continue
            with open(path, "rb") as fh:
                data = fh.read()
            if not data:
                continue
            # Some system collections are readable files that PyMuPDF still
            # cannot embed (macOS Songti.ttc raises FzErrorUnsupported). Probe
            # the face here so the next candidate is used instead of failing
            # later during rendering.
            try:
                fitz.Font(fontbuffer=data)
            except Exception as exc:  # noqa: BLE001 - try the next candidate
                warnings.append(
                    f"跳过 PyMuPDF 无法嵌入的 {role} 字体文件：{os.path.basename(path)}（{exc}）"
                )
                continue
            return data, os.path.basename(path), path
        except OSError:
            continue
    warnings.append(f"未找到可用的 {role} 字体文件，PDF 将使用 PyMuPDF 内置回退字体")
    return None, "", ""


# PT-07 A2-3: the fallback PyMuPDF PDF must embed a *Regular* CJK face so it
# matches the reader/print stack: static Noto Serif SC Regular first (when a
# static cut is installed), then simsun.ttc / Songti.ttc as deterministic
# fallbacks. The Windows variable font NotoSerifSC-VF.ttf is deliberately NOT
# listed: its default variation instance is wght=200 (ExtraLight), so PyMuPDF
# Story would embed a too-thin face, not Regular. Never list a Heavy cut.
_PDF_BODY_FONTS = [
    "NotoSerifSC-Regular.otf", "NotoSerifSC-Regular.ttf",
    "NotoSerifCJKsc-Regular.otf", "NotoSerifCJK-Regular.ttc",
    # macOS ships CJK faces only as system files. Hiragino Sans GB and Arial
    # Unicode are the two that PyMuPDF can embed on a stock macOS install;
    # Songti.ttc is kept last because PyMuPDF rejects this collection build.
    "Hiragino Sans GB.ttc", "Arial Unicode.ttf",
    "simsun.ttc", "Songti.ttc",
]
# Headings use the same Regular serif faces: the report asked for Regular CJK
# body *and* headings, never the Heavy/Black cut.
_PDF_HEAD_FONTS = [
    "NotoSerifSC-Regular.otf", "NotoSerifSC-Regular.ttf",
    "NotoSerifCJKsc-Regular.otf", "NotoSerifCJK-Regular.ttc",
    "Hiragino Sans GB.ttc", "Arial Unicode.ttf",
    "simsun.ttc", "Songti.ttc",
]
# Filename guard: even a CLI override must never select a heavy/black cut.
_HEAVY_FONT_FILE_RE = re.compile(r"heavy|black|ultrabold", re.IGNORECASE)


def _pdf_image_pt(image: dict, content_width: float = PDF_CONTENT_WIDTH):
    """Display size (w, h) in PDF points for an extracted ~300 dpi crop."""
    if not image:
        return None
    size = _image_size(image.get("abs"))
    if not size:
        return None
    width_pt = size[0] * PDF_IMG_PT_PER_PX
    height_pt = size[1] * PDF_IMG_PT_PER_PX
    if width_pt <= 0 or height_pt <= 0:
        return None
    scale = min(1.0, content_width / width_pt, 380.0 / height_pt)
    # tiny crops (rare) are up-scaled a little so they stay legible
    if width_pt < 90:
        scale = min(2.0, 90.0 / width_pt, content_width / width_pt)
    width_pt *= scale
    height_pt *= scale
    return round(width_pt, 2), round(height_pt, 2)


def _pdf_css(body_family: str, head_family: str) -> str:
    body = body_family or "serif"
    head = head_family or body
    faces = ""
    if body_family:
        faces += (
            "@font-face { font-family: PaperBody; src: url(_dsh_fonts/body.ttf); }\n"
            "@font-face { font-family: PaperHead; src: url(_dsh_fonts/head.ttf); }\n"
        )
        if body_family == head_family:
            head = "PaperHead"
        body = "PaperBody"
    return f"""
{faces}
body {{ font-family: {body}; font-size: 10pt; color: #1b1a17; }}
h1 {{ font-family: {head}; font-size: 17pt; line-height: 1.3; text-align: center;
      margin: 0 0 5pt 0; color: #14120f; }}
h2 {{ font-family: {head}; font-size: 13pt; margin: 15pt 0 6pt 0; color: #14120f; }}
h3 {{ font-family: {head}; font-size: 11pt; margin: 11pt 0 4pt 0; color: #2a2621; }}
p {{ font-size: 10pt; line-height: 1.55; margin: 4pt 0; text-align: justify; }}
.source-title {{ text-align: center; font-size: 9.5pt; color: #666666; font-style: italic;
                 margin: 0 0 4pt 0; }}
.authors {{ text-align: center; font-size: 10.5pt; color: #3f3a33; margin: 2pt 0 12pt 0; }}
.provenance {{ text-align: center; font-size: 8pt; color: #7a7468; margin: 0 0 10pt 0; }}
.front-matter {{ text-align: center; font-size: 7.5pt; color: #7a7468; margin: 0 0 8pt 0; }}
.front-matter p {{ text-align: center; margin: 1pt 0; font-size: 7.5pt; color: #7a7468; }}
.abstract {{ margin: 8pt 0 14pt 0; padding: 7pt 9pt; background-color: #f7eee5;
             border-left: 2pt solid #8a4b2a; font-size: 9pt; color: #3f3a33; }}
.abstract .label {{ font-size: 8pt; color: #8a4b2a; margin-bottom: 3pt; }}
.equation-line {{ text-align: center; margin: 8pt 0; }}
.equation-image {{ text-align: center; margin: 8pt 0 2pt 0; }}
.equation-number {{ float: right; font-size: 8pt; color: #777777; }}
.figure-image {{ text-align: center; margin: 10pt 0 2pt 0; }}
.caption {{ text-align: center; font-size: 8.5pt; color: #5f5a51; margin: 3pt 0 12pt 0; }}
.table-caption {{ font-size: 8.5pt; color: #5f5a51; margin: 8pt 0 3pt 0; }}
table {{ border: 0.7pt solid #8f8a80; border-collapse: collapse; width: 100%;
         margin: 3pt 0 12pt 0; }}
th {{ border: 0.5pt solid #a9a49a; padding: 2.5pt 4pt; font-size: 8.5pt;
      background-color: #eee9df; text-align: left; }}
td {{ border: 0.5pt solid #a9a49a; padding: 2.5pt 4pt; font-size: 8.5pt;
      vertical-align: top; }}
.reference {{ font-size: 8.5pt; line-height: 1.45; color: #33302b; margin: 3pt 0;
              padding-left: 12pt; }}
.glossary {{ margin-top: 8pt; }}
.runin {{ font-family: {head}; font-size: 10pt; margin: 8pt 0 2pt 0; }}
pre.code-block {{ font-family: monospace; font-size: 7.4pt; line-height: 1.4;
                  white-space: pre-wrap; background-color: #f4f2ec;
                  padding: 4pt 5pt; margin: 6pt 0; }}
.footnote-block {{ font-size: 7.6pt; line-height: 1.4; color: #5a544b;
                   border-top: 0.5pt solid #cfc8ba; padding-top: 2pt; margin: 4pt 0; }}
.missing {{ color: #7a7468; font-style: italic; font-size: 8.5pt; }}
"""


def _pdf_html(model: PaperModel) -> str:
    parts: list[str] = ["<html><body>"]
    if model.title:
        parts.append(f'<h1>{_pdf_inline(model.title, model)}</h1>')
    if model.source_title:
        parts.append(f'<p class="source-title">{_esc(model.source_title)}</p>')
    if model.authors:
        parts.append(f'<p class="authors">{_pdf_inline(model.authors, model)}</p>')
    parts.append(
        f'<p class="provenance">{_esc(model.source_name)} · {_esc(model.source_lang)} → '
        f"{_esc(model.target_lang)} · DSH Paper Translator</p>"
    )
    if model.front_matter:
        parts.append('<div class="front-matter">')
        for item in model.front_matter:
            text_html = (
                _esc(item.get("text", ""))
                if item.get("verbatim")
                else _pdf_inline(item.get("text", ""), model)
            )
            parts.append(f"<p>{text_html}</p>")
        parts.append("</div>")
    if model.abstract:
        label = "摘要" if model.is_zh else "Abstract"
        parts.append(
            f'<div class="abstract"><div class="label">{label}</div>'
            f"<p>{_pdf_inline(model.abstract, model)}</p></div>"
        )

    for entry in model.entries:
        kind = entry.get("kind")
        if kind == "heading":
            level = int(entry.get("level", 1))
            tag = "h2" if level <= 1 else "h3"
            number = entry.get("display_number")
            prefix = f"{_esc(number)} " if number else ""
            parts.append(
                f"<{tag}>{prefix}{_pdf_inline(entry.get('text', ''), model)}</{tag}>"
            )
        elif kind == "reference_heading":
            parts.append(f"<h2>{_pdf_inline(entry.get('text', ''), model)}</h2>")
        elif kind == "reference":
            parts.append(f'<p class="reference">{_pdf_inline(entry.get("text", ""), model, citations=False)}</p>')
        elif kind == "code":
            parts.append(
                f'<div style="{_KEEP_TOGETHER}"><pre class="code-block">'
                f'{_esc(entry.get("text", ""))}</pre></div>'
            )
        elif kind == "footnote":
            parts.append(
                f'<p class="footnote-block">{_esc(entry.get("text", ""))}</p>'
            )
        elif kind == "equation":
            _pdf_equation(entry, model, parts)
        elif kind == "figure":
            _pdf_figure(entry, model, parts)
        elif kind == "table":
            _pdf_table(entry, model, parts)
        elif kind == "caption":
            parts.append(f'<p class="caption">{_pdf_inline(entry.get("text", ""), model)}</p>')
        elif kind == "toc_entry":
            level = int(entry.get("level", 1) or 1)
            level = max(1, min(level, 4))
            number = _clean_text(entry.get("number"))
            toc_page = _clean_text(entry.get("toc_page"))
            prefix = f"{_esc(number)} " if number else ""
            # PyMuPDF's story engine ignores dotted-leader pseudo elements; the
            # literal leader keeps the fallback PDF TOC readable.
            suffix = f" {'.' * 3} {_esc(toc_page)}" if toc_page else ""
            parts.append(
                f'<p class="toc toc-{level}">{prefix}'
                f"{_pdf_inline(entry.get('text', ''), model)}{suffix}</p>"
            )
        elif kind == "runin":
            parts.append(f'<p class="runin">{_pdf_inline(entry.get("text", ""), model)}</p>')
        else:
            parts.append(f"<p>{_pdf_inline(entry.get('text', ''), model)}</p>")

    glossary_items = model.visible_glossary()
    if glossary_items:
        is_zh = model.is_zh
        parts.append(f"<h2>{'术语对照表 / Glossary' if is_zh else 'Glossary'}</h2>")
        header = (
            "<tr><th>术语</th><th>译名</th><th>领域</th><th>定义/性质</th>"
            "<th>常用方向</th><th>来源</th></tr>"
            if is_zh else
            "<tr><th>Term</th><th>Translation</th><th>Domain</th>"
            "<th>Definition</th><th>Usage</th><th>Sources</th></tr>"
        )
        parts.append(f"<table>{header}")
        for item in glossary_items:
            source_bits = []
            for source in item.get("sources") or []:
                if not isinstance(source, dict):
                    continue
                url = _safe_url(source.get("url"))
                label = _clean_glossary_label(source.get("title")) or url or ""
                if url:
                    source_bits.append(
                        f'<a href="{_esc_attr(url)}">{_esc(label)}</a>'
                    )
                elif label:
                    source_bits.append(_esc(label))
            definition = item.get("definition") or item.get("note") or ""
            parts.append(
                "<tr>"
                f"<td>{_esc(item.get('term'))}</td>"
                f"<td>{_esc(item.get('translation'))}</td>"
                f"<td>{_esc(item.get('domain'))}</td>"
                f"<td>{_esc(definition)}</td>"
                f"<td>{_esc(item.get('usage'))}</td>"
                f"<td>{'<br/>'.join(source_bits)}</td>"
                "</tr>"
            )
        parts.append("</table>")

    parts.append("</body></html>")
    return "".join(parts)


_KEEP_TOGETHER = "page-break-inside: avoid; break-inside: avoid;"


def _pdf_equation(entry: dict, model: PaperModel, parts: list[str]) -> None:
    latex = (entry.get("latex") or "").strip()
    image = entry.get("image")
    size = _pdf_image_pt(image) if image else None
    number = entry.get("eq_number")
    inner: list[str] = []
    if latex:
        # PyMuPDF Story cannot typeset KaTeX: show a readable linearisation of
        # the *LaTeX* (never the raw extraction text) with the number on the
        # same line.  The Chromium pass replaces this fallback PDF anyway.
        plain = latex_to_plain(latex)
        number_html = (
            f'<span class="equation-number">({_esc(number)})</span>' if number else ""
        )
        inner.append(
            '<p class="equation-line">'
            f'<span style="font-family: serif; font-style: italic;">{_esc(plain)}</span>'
            f"{number_html}</p>"
        )
    elif size and image:
        width_pt = size[0]
        inner.append(
            f'<div class="equation-image"><img src="{_esc_attr(image["rel"])}" '
            f'style="width:{width_pt}pt;" /></div>'
        )
        if number:
            inner.append(f'<p class="equation-number">({_esc(number)})</p>')
    else:
        inner.append('<p class="missing" style="text-align:center;">（公式缺失）</p>')
    parts.append(f'<div style="{_KEEP_TOGETHER}">{"".join(inner)}</div>')


def _pdf_figure(entry: dict, model: PaperModel, parts: list[str]) -> None:
    """Optional PyMuPDF Story fallback: original crop + translated caption."""
    asset = entry.get("asset")
    size = _pdf_image_pt(asset)
    caption = entry.get("caption") or ""
    inner: list[str] = []
    if size and asset:
        inner.append(
            f'<div class="figure-image"><img src="{_esc_attr(asset["rel"])}" '
            f'style="width:{size[0]}pt;" /></div>'
        )
    else:
        inner.append('<p class="missing" style="text-align:center;">（插图缺失）</p>')
    if caption:
        inner.append(f'<p class="caption">{_pdf_inline(caption, model)}</p>')
    # Caption and crop are one unbreakable unit: Story honours
    # page-break-inside:avoid on this wrapper, so they can never land on
    # different pages (same requirement as the Chromium print path).
    parts.append(f'<div style="{_KEEP_TOGETHER}">{"".join(inner)}</div>')


def _pdf_table(entry: dict, model: PaperModel, parts: list[str]) -> None:
    """Optional PyMuPDF Story fallback: original table crop only (never rebuilt)."""
    caption = entry.get("caption") or ""
    asset = entry.get("asset")
    size = _pdf_image_pt(asset)
    inner: list[str] = []
    if caption:
        inner.append(f'<p class="table-caption">{_pdf_inline(caption, model)}</p>')
    if size and asset:
        inner.append(
            f'<div class="figure-image"><img src="{_esc_attr(asset["rel"])}" '
            f'style="width:{size[0]}pt;" /></div>'
        )
    else:
        inner.append('<p class="missing">（原始表格裁剪缺失）</p>')
    parts.append(f'<div style="{_KEEP_TOGETHER}">{"".join(inner)}</div>')


def _run_story(html_text: str, css: str, archive, path: str) -> int:
    story = fitz.Story(html=html_text, user_css=css, archive=archive)
    writer = fitz.DocumentWriter(path)
    mediabox = fitz.paper_rect(PDF_PAGE)
    where = fitz.Rect(
        PDF_MARGIN_X,
        PDF_MARGIN_TOP,
        mediabox.width - PDF_MARGIN_X,
        mediabox.height - PDF_MARGIN_BOTTOM,
    )
    more = 1
    pages = 0
    try:
        while more:
            device = writer.begin_page(mediabox)
            more, _ = story.place(where)
            story.draw(device)
            writer.end_page()
            pages += 1
            if pages > 400:
                raise RuntimeError("Story pagination exceeded 400 pages")
    finally:
        writer.close()
    if pages == 0:
        raise RuntimeError("Story produced no pages")
    return pages


def _add_page_numbers(doc) -> None:
    total = doc.page_count
    for index, page in enumerate(doc):
        rect = page.rect
        label = f"{index + 1} / {total}"
        page.insert_text(
            fitz.Point(rect.width / 2 - 14, rect.height - 34),
            label,
            fontsize=8,
            fontname="helv",
            color=(0.42, 0.40, 0.36),
        )


def render_pdf(model: PaperModel, out_path: str, warnings: list[str],
               body_override: str | None = None,
               head_override: str | None = None):
    """Best-effort PDF. Returns {"pages": N, "fonts": [...]} or raises."""
    job_dir = model.job_dir
    tmp_path = out_path + ".tmp"
    body_bytes, body_name, body_path = _load_font(
        _PDF_BODY_FONTS, warnings, "正文 CJK", body_override
    )
    head_bytes, head_name, head_path = _load_font(
        _PDF_HEAD_FONTS, warnings, "标题 CJK", head_override
    )
    if body_bytes and head_bytes and body_path == head_path:
        head_bytes = None  # same file -> reuse body face
    if head_bytes is None and body_bytes is not None:
        head_bytes = body_bytes

    html_text = _pdf_html(model)
    attempts = []
    if body_bytes:
        attempts.append("custom")
    attempts.append("builtin")
    last_error = None
    for mode in attempts:
        try:
            archive = fitz.Archive(job_dir)
            body_family = head_family = ""
            if mode == "custom" and body_bytes:
                archive.add(body_bytes, "_dsh_fonts/body.ttf")
                body_family = "PaperBody"
                if head_bytes:
                    archive.add(head_bytes, "_dsh_fonts/head.ttf")
                    head_family = "PaperHead"
            css = _pdf_css(body_family, head_family)
            pages = _run_story(html_text, css, archive, tmp_path)
            doc = fitz.open(tmp_path)
            try:
                if doc.page_count != pages:
                    warnings.append(
                        f"PDF 页数与 Story 分页计数不一致（{doc.page_count} vs {pages}）"
                    )
                _add_page_numbers(doc)
                doc.set_metadata({
                    "title": model.title or "Translated paper",
                    "author": model.authors or "DSH Paper Translator",
                    "subject": f"Translated paper ({model.target_lang}) — "
                               f"{model.source_name}",
                    "keywords": "paper translation, DSH Paper Translator, KaTeX, "
                                "PyMuPDF Story",
                    "creator": f"{RENDERER_ID} {RENDERER_VERSION}",
                    "producer": "PyMuPDF Story",
                })
                used_fonts = []
                if doc.page_count:
                    try:
                        used_fonts = sorted({f[3] for f in doc[0].get_fonts()})
                    except Exception:  # noqa: BLE001
                        used_fonts = []
                try:
                    doc.subset_fonts()
                except Exception as exc:  # noqa: BLE001
                    warnings.append(
                        f"PDF 字体子集化失败（{type(exc).__name__}: {exc}），保留完整字体"
                    )
                doc.save(out_path, garbage=4, deflate=True)
            finally:
                doc.close()
            if not os.path.isfile(out_path) or os.path.getsize(out_path) <= 0:
                raise RuntimeError("PDF 文件为空")
            _silent_remove(tmp_path)
            return {
                "pages": pages,
                "fonts": used_fonts,
                "body_font": body_name if mode == "custom" else "",
                "heading_font": head_name if mode == "custom" and head_bytes else "",
                "bytes": os.path.getsize(out_path),
            }
        except Exception as exc:  # noqa: BLE001 - retry with built-in fonts
            last_error = exc
            _silent_remove(tmp_path)
            if mode == "custom":
                warnings.append(
                    f"嵌入系统 CJK 字体的 PDF 渲染失败（{type(exc).__name__}: {exc}），"
                    "改用内置回退字体重试"
                )
                continue
            raise
    raise last_error if last_error else RuntimeError("PDF rendering failed")


def _silent_remove(path: str) -> None:
    try:
        if os.path.isfile(path):
            os.remove(path)
    except OSError:
        pass


# ---------------------------------------------------------------------------
# job-local KaTeX assets for file:// printing by headless Chromium
# ---------------------------------------------------------------------------
def find_katex_source(explicit: str | None = None) -> str | None:
    """Locate a vendored KaTeX directory to copy into ``<job>/katex/``."""
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    env_value = os.environ.get("DSH_PAPER_TRANSLATOR_KATEX")
    if env_value:
        candidates.append(env_value)
    here = os.path.dirname(os.path.abspath(__file__))
    candidates.extend([
        # installed plugin layout: <plugin>/python/render_paper.py -> <plugin>/assets/katex
        os.path.join(here, "..", "assets", "katex"),
        os.path.join(here, "..", "..", "assets", "katex"),
        # dev repo layout: <workspace>/dsh-paper-translator-v8/python/render_paper.py
        os.path.join(os.path.dirname(here), "dsh-paper-translator", "assets", "katex"),
        os.path.join(here, "..", "dsh-paper-translator", "assets", "katex"),
    ])
    for candidate in candidates:
        if not candidate:
            continue
        root = os.path.abspath(candidate)
        if (os.path.isfile(os.path.join(root, "katex.min.css"))
                and os.path.isfile(os.path.join(root, "katex.min.js"))):
            return root
    return None


def _copy_if_needed(source: str, target: str) -> int:
    """Copy ``source`` to ``target`` unless an identical-size copy exists."""
    try:
        if os.path.isfile(target) and os.path.getsize(target) == os.path.getsize(source):
            return 0
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copy2(source, target)
        return 1
    except OSError:
        return -1


def install_local_katex(job_dir: str, source: str, warnings: list[str]) -> bool:
    """Copy the vendored KaTeX bundle into ``<job>/katex/`` for ``file://`` use."""
    dest_root = os.path.join(job_dir, LOCAL_KATEX_DIR)
    required = ["katex.min.css", "katex.min.js", "contrib/auto-render.min.js"]
    copied = 0
    failed = 0
    try:
        os.makedirs(dest_root, exist_ok=True)
        for rel in required:
            source_path = os.path.join(source, *rel.split("/"))
            if not os.path.isfile(source_path):
                warnings.append(f"local KaTeX 资源缺失：{source_path}")
                failed += 1
                continue
            result = _copy_if_needed(source_path, os.path.join(dest_root, *rel.split("/")))
            if result < 0:
                failed += 1
            else:
                copied += result
        fonts_source = os.path.join(source, "fonts")
        if os.path.isdir(fonts_source):
            for name in sorted(os.listdir(fonts_source)):
                if not name.lower().endswith((".woff2", ".woff", ".ttf", ".otf")):
                    continue
                result = _copy_if_needed(
                    os.path.join(fonts_source, name),
                    os.path.join(dest_root, "fonts", name),
                )
                if result < 0:
                    failed += 1
                else:
                    copied += result
    except OSError as exc:
        warnings.append(f"复制本地 KaTeX 资源失败：{type(exc).__name__}: {exc}")
        return False
    if failed:
        warnings.append(
            f"{failed} 个本地 KaTeX 文件不可用，translated.print.html 可能无法排版公式"
        )
        return False
    return copied >= 0


# ---------------------------------------------------------------------------
# post-Chromium render-meta finalisation
# ---------------------------------------------------------------------------
# Warnings the renderer emits while the PyMuPDF fallback PDF is only temporary.
_PROVISIONAL_PDF_WARNING_RE = re.compile(
    r"(PyMuPDF 回退版本|已按 --no-pdf|回退 PDF 生成失败)"
)


def _pdf_pages_and_fonts(pdf_path: str):
    """Return ``(page_count, font_names, producer)`` for an existing PDF file."""
    doc = fitz.open(pdf_path)
    try:
        pages = int(doc.page_count)
        fonts: list[str] = []
        seen: set[str] = set()
        for page in doc:
            try:
                page_fonts = page.get_fonts()
            except Exception:  # noqa: BLE001 - a weird page must not fail finalisation
                continue
            for item in page_fonts or ():
                name = ""
                if isinstance(item, (list, tuple)) and len(item) > 3:
                    name = str(item[3] or "").strip()
                if not name:
                    continue
                # Embedded subsets are reported as "ABCDEF+Font-Name"; the
                # report should carry the real family name.
                name = re.sub(r"^[A-Z]{6}\+", "", name)
                if name not in seen:
                    seen.add(name)
                    fonts.append(name)
        producer = ""
        try:
            metadata = doc.metadata or {}
            producer = _clean_text(metadata.get("producer"))
        except Exception:  # noqa: BLE001
            producer = ""
        return pages, sorted(fonts), producer
    finally:
        doc.close()


def finalize_pdf_meta(job_dir: str, quiet: bool = False) -> int:
    """Rewrite the PDF fields of ``render-meta.json`` for the final PDF.

    The Host replaces the renderer's fallback PDF with the headless-Chromium
    KaTeX PDF; this mode is a self-contained post-step that makes
    ``pdf_pages``/``pdf_fonts``/``pdf_bytes``/``pdf_engine`` describe the file
    that actually ships, and drops the provisional fallback warnings.  It never
    re-renders HTML/PDF and never touches other meta fields.
    """
    meta_path = os.path.join(job_dir, OUT_META)
    meta, error = _read_json(meta_path)
    if meta is None:
        print(f"[render] ERROR: cannot read {meta_path}: {error}", file=sys.stderr)
        return 1
    if not isinstance(meta, dict):
        print(f"[render] ERROR: {meta_path} root must be an object", file=sys.stderr)
        return 1
    pdf_path = os.path.join(job_dir, OUT_PDF)
    if not os.path.isfile(pdf_path):
        print(f"[render] ERROR: final PDF not found: {pdf_path}", file=sys.stderr)
        return 1
    try:
        pages, fonts, producer = _pdf_pages_and_fonts(pdf_path)
    except Exception as exc:  # noqa: BLE001
        print(
            f"[render] ERROR: cannot inspect {pdf_path}: {type(exc).__name__}: {exc}",
            file=sys.stderr,
        )
        return 1
    if pages <= 0:
        print(f"[render] ERROR: {pdf_path} has no pages", file=sys.stderr)
        return 1

    updated = dict(meta)
    updated["pdf"] = OUT_PDF
    # The Host calls this only after its headless-Chromium print succeeded, so
    # the shipped PDF is the Chromium/KaTeX one; keep the label honest if the
    # command is ever pointed at a PyMuPDF Story file.
    updated["pdf_engine"] = (
        "pymupdf-story-fallback" if "pymupdf" in producer.lower()
        else "chromium-headless-katex"
    )
    updated["pdf_pages"] = pages
    updated["pdf_fonts"] = fonts
    updated["pdf_bytes"] = os.path.getsize(pdf_path)
    if producer:
        updated["pdf_producer"] = producer
    for stale_key in ("pdf_body_font", "pdf_heading_font", "pdf_error", "pdf_provisional"):
        updated.pop(stale_key, None)
    warnings = updated.get("warnings")
    if isinstance(warnings, list):
        updated["warnings"] = [
            warning for warning in warnings
            if not (
                isinstance(warning, str)
                and _PROVISIONAL_PDF_WARNING_RE.search(warning)
            )
        ]
    updated["pdf_finalized_at"] = _dt.datetime.now(_dt.timezone.utc).isoformat(
        timespec="seconds"
    )

    transient = meta_path + ".tmp"
    try:
        _write_json(transient, updated)
        os.replace(transient, meta_path)
    except OSError as exc:
        _silent_remove(transient)
        print(f"[render] ERROR: cannot write {meta_path}: {exc}", file=sys.stderr)
        return 1
    _log(
        quiet,
        f"{OUT_META}: pdf_pages={pages}, {len(fonts)} fonts, engine={updated['pdf_engine']}",
    )
    return 0


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="render_paper.py",
        description="Render extraction.json + translations.json into "
                    "translated.html / translated.print.html (local KaTeX, for "
                    "headless-Chromium PDF) / translated.md / render-meta.json.",
    )
    parser.add_argument("job_dir", help="job directory (contains extraction.json)")
    parser.add_argument(
        "--katex-base", default=DEFAULT_KATEX_BASE,
        help=f"URL prefix serving KaTeX assets for the web preview "
             f"(default: {DEFAULT_KATEX_BASE})",
    )
    parser.add_argument(
        "--katex-source", default=None,
        help="directory containing katex.min.css/js to copy into <job>/katex/ "
             "(auto-detected from the plugin layout by default)",
    )
    parser.add_argument(
        "--fallback-pdf", action="store_true",
        help="also emit a PyMuPDF Story fallback translated.pdf (the Host's "
             "headless Chromium step normally replaces it with the KaTeX PDF)",
    )
    parser.add_argument(
        "--no-pdf", action="store_true",
        help="never emit a fallback translated.pdf (Chromium owns the PDF)",
    )
    parser.add_argument("--quiet", action="store_true", help="suppress progress output")
    parser.add_argument(
        "--pdf-font", default=None,
        help="optional absolute path to a CJK body font for the fallback PDF",
    )
    parser.add_argument(
        "--pdf-heading-font", default=None,
        help="optional absolute path to a CJK heading font for the fallback PDF",
    )
    parser.add_argument(
        "--katex-min-confidence", type=float, default=DEFAULT_KATEX_MIN_CONFIDENCE,
        help="deprecated: display equations with LaTeX are always typeset with "
             "KaTeX now (kept for CLI backwards compatibility; no effect)",
    )
    parser.add_argument(
        "--finalize-pdf-meta", action="store_true",
        help="maintenance mode: do not render anything; read the final "
             "translated.pdf and rewrite render-meta.json pdf_pages/pdf_fonts/"
             "pdf_bytes/pdf_engine for the Host's Chromium PDF",
    )
    return parser


def _log(quiet: bool, message: str) -> None:
    if not quiet:
        try:
            print(f"[render] {message}", flush=True)
        except UnicodeEncodeError:  # pragma: no cover - exotic consoles
            print(f"[render] {message.encode('ascii', 'replace').decode('ascii')}", flush=True)


def _asset_meta_list(model: PaperModel) -> list[dict]:
    items = []
    seen = set()
    for asset in model.assets_used:
        key = asset.get("index")
        if key in seen:
            continue
        seen.add(key)
        items.append({
            "index": asset.get("index"),
            "id": asset.get("id"),
            "blockId": asset.get("block_id"),
            "kind": asset.get("kind"),
            "file": asset.get("rel"),
            "width": asset.get("width"),
            "height": asset.get("height"),
            "orientation": asset.get("orientation"),
            "rotation": asset.get("rotation"),
            "sha256": asset.get("sha256"),
            "fromManifest": bool(asset.get("from_manifest")),
        })
    return items


def main(argv: list[str] | None = None) -> int:
    # The Host plugin captures our stdout/stderr and logs it as UTF-8; make
    # sure Chinese progress lines never depend on the Windows console codepage.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, OSError, ValueError):
            pass
    parser = _build_parser()
    args = parser.parse_args(argv)
    quiet = args.quiet

    job_dir = os.path.abspath(args.job_dir)
    if not os.path.isdir(job_dir):
        print(f"[render] ERROR: job directory not found: {job_dir}", file=sys.stderr)
        return 2

    # Maintenance mode: the Host has replaced translated.pdf with the headless
    # Chromium KaTeX PDF; only the PDF-related render-meta fields are rewritten.
    if args.finalize_pdf_meta:
        return finalize_pdf_meta(job_dir, quiet=quiet)

    extraction_path = os.path.join(job_dir, "extraction.json")
    extraction, error = _read_json(extraction_path)
    if extraction is None:
        print(f"[render] ERROR: cannot read {extraction_path}: {error}", file=sys.stderr)
        return 1
    if not isinstance(extraction, dict):
        print("[render] ERROR: extraction.json root must be an object", file=sys.stderr)
        return 1

    translations_path = os.path.join(job_dir, "translations.json")
    translations, tr_error = _read_json(translations_path)
    extra_warnings: list[str] = []
    if translations is None:
        translations = {}
        extra_warnings.append(
            f"translations.json 不可用（{tr_error}），已仅渲染源文本"
        )
    elif not isinstance(translations, dict):
        translations = {}
        extra_warnings.append("translations.json 根节点不是对象，已仅渲染源文本")

    _log(quiet, f"job: {job_dir}")
    try:
        model = build_model(job_dir, extraction, translations)
    except Exception:  # noqa: BLE001 - malformed extraction must not crash oddly
        print("[render] ERROR: failed to build document model", file=sys.stderr)
        traceback.print_exc()
        return 1

    model.warnings = extra_warnings + model.warnings
    katex_base = _safe_katex_base(args.katex_base, model.warnings)
    pages = len(extraction.get("pages") or []) if isinstance(extraction.get("pages"), list) else 0
    manifest_info = model.assets_manifest
    _log(
        quiet,
        f"extraction: {model.counts['blocks']} blocks / {pages} pages · "
        f"translations: {len(translations.get('blocks') or {})} blocks, "
        f"{len(model.glossary)} glossary terms",
    )
    if manifest_info:
        _log(
            quiet,
            f"original assets: manifest with {len(manifest_info['assets'])} locked "
            f"figure/table crops ({len(model.assets_used)} inserted by index)",
        )
    else:
        _log(
            quiet,
            "original assets: no assets/manifest.json (legacy job) — using the "
            "extraction figure/table images as-is",
        )

    warnings = list(model.warnings)

    # ---- web preview HTML --------------------------------------------------
    try:
        html_text = render_html(model, katex_base, mode="web")
    except Exception:  # noqa: BLE001
        print("[render] ERROR: HTML rendering failed", file=sys.stderr)
        traceback.print_exc()
        return 1
    html_path = os.path.join(job_dir, OUT_HTML)
    try:
        _write_text(html_path, html_text)
    except OSError as exc:
        print(f"[render] ERROR: cannot write {html_path}: {exc}", file=sys.stderr)
        return 1
    _log(quiet, f"wrote {OUT_HTML} ({_human_size(os.path.getsize(html_path))})")

    # ---- print HTML with job-local KaTeX (headless Chromium -> PDF) --------
    print_path = os.path.join(job_dir, OUT_PRINT_HTML)
    print_ready = False
    katex_source = find_katex_source(args.katex_source)
    if katex_source is None:
        warnings.append(
            "未找到可复制的 KaTeX 资源（--katex-source / DSH_PAPER_TRANSLATOR_KATEX / "
            "插件 assets/katex）；未生成 translated.print.html"
        )
        _silent_remove(print_path)
    else:
        katex_ok = install_local_katex(job_dir, katex_source, warnings)
        if katex_ok:
            try:
                print_html = render_html(model, katex_base, mode="print")
                _write_text(print_path, print_html)
                print_ready = True
                _log(
                    quiet,
                    f"wrote {OUT_PRINT_HTML} ({_human_size(os.path.getsize(print_path))}, "
                    f"local KaTeX from {katex_source})",
                )
            except OSError as exc:
                warnings.append(f"无法写入 {OUT_PRINT_HTML}：{exc}")
                _silent_remove(print_path)
        else:
            warnings.append("本地 KaTeX 复制不完整，未生成 translated.print.html")
            _silent_remove(print_path)

    # ---- Markdown ---------------------------------------------------------
    try:
        markdown = render_markdown(model)
        md_path = os.path.join(job_dir, OUT_MD)
        _write_text(md_path, markdown)
        _log(quiet, f"wrote {OUT_MD} ({_human_size(os.path.getsize(md_path))})")
    except OSError as exc:
        print(f"[render] ERROR: cannot write {OUT_MD}: {exc}", file=sys.stderr)
        return 1

    # ---- PDF --------------------------------------------------------------
    # The Host always prefers the headless-Chromium PDF (built from
    # translated.print.html).  This renderer only produces a PyMuPDF Story
    # fallback when explicitly requested, or when the print HTML could not be
    # produced at all (missing KaTeX) so a job still yields a PDF.
    pdf_path = os.path.join(job_dir, OUT_PDF)
    pdf_info = None
    pdf_error = None
    want_fallback_pdf = args.fallback_pdf or not print_ready
    if args.no_pdf:
        _silent_remove(pdf_path)
        warnings.append("已按 --no-pdf 跳过回退 PDF 生成")
    elif not want_fallback_pdf:
        # Do not leave a stale PDF from a previous run in place; Chromium's
        # output is authoritative and the Host overwrites this file.
        _silent_remove(pdf_path)
        _log(quiet, "translated.pdf: delegated to headless Chromium (print HTML ready)")
    else:
        _silent_remove(pdf_path)
        try:
            pdf_info = render_pdf(
                model, pdf_path, warnings,
                body_override=args.pdf_font,
                head_override=args.pdf_heading_font,
            )
            warnings.append(
                "translated.pdf 为 PyMuPDF 回退版本；Host 会用 Chromium 的 KaTeX PDF 覆盖它"
            )
            _log(
                quiet,
                f"wrote fallback {OUT_PDF} ({pdf_info['pages']} pages, "
                f"{_human_size(pdf_info['bytes'])})",
            )
        except Exception as exc:  # noqa: BLE001 - HTML/print HTML remain the deliverable
            pdf_error = f"{type(exc).__name__}: {exc}"
            _silent_remove(pdf_path)
            _silent_remove(pdf_path + ".tmp")
            warnings.append(f"回退 PDF 生成失败，已省略 translated.pdf：{pdf_error}")
            if not quiet:
                print(f"[render] WARN: fallback PDF skipped: {pdf_error}", file=sys.stderr)
    _silent_remove(pdf_path + ".tmp")  # never leave transient files behind

    # ---- marker warnings collected while rendering ------------------------
    for marker in sorted(model.marker_unresolved):
        warnings.append(f"无法解析的公式标记 {marker}，已按原文保留")

    # ---- render-meta.json -------------------------------------------------
    counts = dict(model.counts)
    equation_entries = [e for e in model.entries if e.get("kind") == "equation"]
    equations_with_latex = sum(
        1 for e in equation_entries if (e.get("latex") or "").strip()
    )
    meta = {
        "html": OUT_HTML,
        "print_html": OUT_PRINT_HTML if print_ready else None,
        "pdf": OUT_PDF if pdf_info else None,
        "md": OUT_MD,
        "katex_base": katex_base,
        "katex_local": f"{LOCAL_KATEX_DIR}/" if print_ready else None,
        "counts": counts,
        "warnings": warnings,
        "job": model.job_id,
        "source": model.source_name,
        "source_lang": model.source_lang,
        "target_lang": model.target_lang,
        "title": model.title,
        "rendered_blocks": model.rendered_blocks,
        "translated_blocks": model.translated_blocks,
        "translated_blocks_rendered": model.translated_blocks_rendered,
        "translation_block_total": len(
            model.translations.get("blocks")
            if isinstance(model.translations.get("blocks"), dict)
            else {}
        ),
        # Machine-readable metric definitions: D8 (verifier-1) found
        # render-meta.translated_blocks and result.counts.translated_blocks
        # disagreeing because they counted different things.
        "metric_definitions": {
            "translated_blocks": "成功翻译的内容块数，与 pipeline stats / result.counts.translated_blocks 同口径",
            "translated_blocks_rendered": "其译文实际出现在 translated.html/md 中的译文块数（renderer 视角）",
            "rendered_blocks": "渲染进 translated.html 的正文条目数（标题/公式/图表/段落等）",
            "counts.blocks": "extraction.json 的块总数",
            "counts.equations": "渲染出的 display 公式数（应等于 HTML figure.equation 数）",
        },
        "glossary_terms": len(model.visible_glossary()),
        "abstract": {
            "source": bool(model.abstract_source),
            "translated": bool(model.abstract_translated),
            "block_id": model.abstract_block_id,
            "rendered": bool(model.abstract),
            "target_lang": model.target_lang,
        },
        "renderer": f"{RENDERER_ID} {RENDERER_VERSION}",
        "generated_at": _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds"),
        "math": {
            "display_equations": len(equation_entries),
            "with_latex": equations_with_latex,
            "without_latex": len(equation_entries) - equations_with_latex,
            "with_number": sum(1 for e in equation_entries if e.get("eq_number")),
            "numbers_recovered_from_latex": sum(
                1 for e in equation_entries if e.get("tag_number")
            ),
            "inline_markers_unresolved": len(model.marker_unresolved),
            "engine": "katex",
        },
        "assets": {
            "manifest": bool(manifest_info),
            "manifest_count": len(manifest_info["assets"]) if manifest_info else 0,
            "inserted": len(_asset_meta_list(model)),
            "policy": (manifest_info or {}).get("policy", ""),
            "items": _asset_meta_list(model),
        },
        "print": ({
            "engine": "chromium-headless-katex",
            "file": OUT_PRINT_HTML,
            "format": "A4",
            "katex": f"{LOCAL_KATEX_DIR}/",
            "katex_source": katex_source or "",
        } if print_ready else None),
    }
    if pdf_info:
        meta["pdf_pages"] = pdf_info["pages"]
        meta["pdf_fonts"] = pdf_info.get("fonts") or []
        meta["pdf_engine"] = "pymupdf-story-fallback"
        if print_ready:
            # Provisional: the Host replaces this PDF with the Chromium one and
            # then runs ``--finalize-pdf-meta`` to refresh the fields below.
            meta["pdf_provisional"] = True
        if pdf_info.get("body_font"):
            meta["pdf_body_font"] = pdf_info["body_font"]
        if pdf_info.get("heading_font"):
            meta["pdf_heading_font"] = pdf_info["heading_font"]
    if pdf_error:
        meta["pdf_error"] = pdf_error
    try:
        _write_json(os.path.join(job_dir, OUT_META), meta)
        _log(quiet, f"wrote {OUT_META}")
    except OSError as exc:
        print(f"[render] ERROR: cannot write {OUT_META}: {exc}", file=sys.stderr)
        return 1

    for warning in warnings:
        _log(quiet, f"WARN: {warning}")
    _log(
        quiet,
        f"done: {counts['blocks']} blocks, {counts['figures']} figures, "
        f"{counts['tables']} tables, {counts['equations']} equations · "
        f"print HTML {'ready' if print_ready else 'NOT ready'}",
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
