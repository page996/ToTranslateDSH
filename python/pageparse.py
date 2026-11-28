"""Page-level parsing: spans/lines extraction, running headers, column layout."""

from __future__ import annotations

import math
import re
import statistics
from collections import Counter
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

import fitz

import mathconv as mc
from mathconv import line_metrics, pieces_from_spans

EDGE_FRAC = 0.10
EDGE_BOTTOM_FRAC = 0.90
PAGE_NUMBER_RE = re.compile(r"^\s*(?:page\s*)?\d{1,4}(?:\s*(?:/|of)\s*\d{1,4})?\s*$", re.I)
HEADER_STRIP_RE = re.compile(r"\s+")
DIGIT_RE = re.compile(r"\d")


@dataclass
class Span:
    text: str
    font: str
    size: float
    flags: int
    bbox: Tuple[float, float, float, float]
    origin: Tuple[float, float]
    chars: Tuple = ()


@dataclass
class Line:
    page_no: int
    block_no: int
    bbox: Tuple[float, float, float, float]
    dir: Tuple[float, float]
    spans: List[Span]

    @property
    def x0(self) -> float:
        return self.bbox[0]

    @property
    def y0(self) -> float:
        return self.bbox[1]

    @property
    def x1(self) -> float:
        return self.bbox[2]

    @property
    def y1(self) -> float:
        return self.bbox[3]

    @property
    def width(self) -> float:
        return self.bbox[2] - self.bbox[0]

    @property
    def height(self) -> float:
        return self.bbox[3] - self.bbox[1]

    @property
    def center_x(self) -> float:
        return (self.bbox[0] + self.bbox[2]) / 2.0

    @property
    def center_y(self) -> float:
        return (self.bbox[1] + self.bbox[3]) / 2.0

    @property
    def is_rotated(self) -> bool:
        return abs(self.dir[0] - 1.0) > 0.15

    @property
    def baseline(self) -> float:
        origins = sorted(span.origin[1] for span in self.spans if span.text.strip())
        if not origins:
            return self.bbox[3]
        return origins[len(origins) // 2]

    @property
    def text(self) -> str:
        return join_span_text(self.spans)

    @property
    def norm_text(self) -> str:
        return normalize_text(self.text)

    def metrics(self):
        return line_metrics(pieces_from_spans(self.spans))


def join_span_text(spans: Sequence[Span]) -> str:
    parts: List[str] = []
    prev: Optional[Span] = None
    for span in spans:
        text = span.text
        if not text:
            continue
        if prev is not None and parts:
            gap = span.bbox[0] - prev.bbox[2]
            if (
                gap > 0.10 * max(span.size, 1.0)
                and not parts[-1].endswith((" ",))
                and not text.startswith((" ",))
            ):
                parts.append(" ")
        parts.append(text)
        prev = span
    return re.sub(r"[ \t]+", " ", "".join(parts)).strip()


def normalize_text(text: str) -> str:
    text = HEADER_STRIP_RE.sub(" ", text.strip().lower())
    return DIGIT_RE.sub("#", text)


@dataclass
class ImageBlock:
    block_no: int
    bbox: Tuple[float, float, float, float]


@dataclass
class PageData:
    number: int
    width: float
    height: float
    lines: List[Line]
    images: List[ImageBlock]
    drawings: List[Tuple[float, float, float, float]]
    block_text_len: Dict[int, int] = field(default_factory=dict)
    rotation: int = 0
    display_width: float = 0.0
    display_height: float = 0.0
    rotation_matrix: Tuple[float, float, float, float, float, float] = (
        1.0, 0.0, 0.0, 1.0, 0.0, 0.0,
    )
    drawing_details: List[dict] = field(default_factory=list)

    @property
    def rect(self) -> Tuple[float, float, float, float]:
        return (0.0, 0.0, self.display_width, self.display_height)

    def display_bbox(
        self, rect: Tuple[float, float, float, float]
    ) -> Tuple[float, float, float, float]:
        """Map an unrotated (text-space) rectangle into display coordinates."""
        if not self.rotation:
            return tuple(rect)  # type: ignore[return-value]
        a, b, c, d, e, f = self.rotation_matrix
        xs: List[float] = []
        ys: List[float] = []
        for x, y in (
            (rect[0], rect[1]),
            (rect[2], rect[1]),
            (rect[0], rect[3]),
            (rect[2], rect[3]),
        ):
            xs.append(a * x + c * y + e)
            ys.append(b * x + d * y + f)
        return (min(xs), min(ys), max(xs), max(ys))

    def in_top_edge(self, line: Line, frac: float = EDGE_FRAC) -> bool:
        _x0, _y0, _x1, y1 = self.display_bbox(line.bbox)
        return y1 < frac * self.display_height

    def in_bottom_edge(self, line: Line, frac: float = EDGE_FRAC) -> bool:
        _x0, y0, _x1, _y1 = self.display_bbox(line.bbox)
        return y0 > (1.0 - frac) * self.display_height

    def in_edge(self, line: Line, frac: float = EDGE_FRAC) -> bool:
        return self.in_top_edge(line, frac) or self.in_bottom_edge(line, frac)


def parse_page(doc: "fitz.Document", page_no: int, decoder=None) -> PageData:
    page = doc[page_no]
    rect = page.rect
    mediabox = page.mediabox
    data = PageData(
        number=page_no + 1,
        width=float(mediabox.width),
        height=float(mediabox.height),
        lines=[],
        images=[],
        drawings=[],
        rotation=int(page.rotation) % 360,
        display_width=float(rect.width),
        display_height=float(rect.height),
        rotation_matrix=tuple(float(v) for v in page.rotation_matrix),
    )
    if decoder is None:
        try:
            decoder = mc.FontDecoder(doc)
        except Exception:  # noqa: BLE001 - font decoding is best effort
            decoder = None
    try:
        page_dict = page.get_text("rawdict")
    except Exception:  # noqa: BLE001 - malformed page
        page_dict = {"blocks": []}
    for block_no, block in enumerate(page_dict.get("blocks", [])):
        btype = block.get("type")
        if btype == 1:
            data.images.append(ImageBlock(block_no, tuple(float(v) for v in block["bbox"])))
            continue
        if btype != 0:
            continue
        block_chars = 0
        for raw_line in block.get("lines", []):
            spans: List[Span] = []
            for raw_span in raw_line.get("spans", []):
                raw_chars = raw_span.get("chars") or []
                if not raw_chars:
                    continue
                font = str(raw_span.get("font", ""))
                if decoder is not None:
                    try:
                        text, glyphs = decoder.decode_span(font, raw_chars)
                    except Exception:  # noqa: BLE001 - keep raw text on failure
                        text = "".join(char.get("c", "") for char in raw_chars)
                        glyphs = []
                else:
                    text = "".join(char.get("c", "") for char in raw_chars)
                    glyphs = []
                if not text.strip():
                    continue
                spans.append(
                    Span(
                        text=text,
                        font=font,
                        size=float(raw_span.get("size", 10.0)),
                        flags=int(raw_span.get("flags", 0)),
                        bbox=tuple(float(v) for v in raw_span["bbox"]),
                        origin=tuple(float(v) for v in raw_span.get("origin", (0.0, 0.0))),
                        chars=tuple(glyphs),
                    )
                )
                block_chars += len(text.strip())
            if not spans:
                continue
            line = Line(
                page_no=data.number,
                block_no=block_no,
                bbox=tuple(float(v) for v in raw_line["bbox"]),
                dir=tuple(float(v) for v in raw_line.get("dir", (1.0, 0.0))),
                spans=spans,
            )
            data.lines.append(line)
        data.block_text_len[block_no] = block_chars
    try:
        for drawing in page.get_drawings():
            drawing_rect = tuple(float(v) for v in drawing["rect"])
            data.drawings.append(drawing_rect)
            data.drawing_details.append(
                {
                    "rect": drawing_rect,
                    "filled": drawing.get("fill") is not None,
                    "width": float(drawing.get("width") or 0.0),
                }
            )
    except Exception:  # noqa: BLE001
        data.drawings = []
        data.drawing_details = []
    return data


def parse_pages(doc: "fitz.Document") -> List[PageData]:
    try:
        decoder = mc.FontDecoder(doc)
    except Exception:  # noqa: BLE001 - never fail extraction on font decoding
        decoder = None
    return [parse_page(doc, pno, decoder) for pno in range(doc.page_count)]


def page_number_like(text: str) -> bool:
    return bool(PAGE_NUMBER_RE.match(text))


def find_repeated_edge_texts(pages: Sequence[PageData]) -> Dict[str, int]:
    """Normalized edge text -> number of pages where it appears."""
    counts: Counter = Counter()
    for page in pages:
        seen = set()
        for line in page.lines:
            if line.is_rotated:
                continue
            if not page.in_edge(line):
                continue
            norm = line.norm_text
            if not norm or len(norm) > 90:
                continue
            seen.add(norm)
        for norm in seen:
            counts[norm] += 1
    if not pages:
        return {}
    threshold = max(3, int(math.ceil(0.30 * len(pages))))
    return {norm: cnt for norm, cnt in counts.items() if cnt >= threshold}


@dataclass
class ColumnLayout:
    columns: List[Tuple[float, float]]
    gap: Optional[Tuple[float, float]]
    content: Tuple[float, float]

    @property
    def is_multi(self) -> bool:
        return len(self.columns) > 1


def detect_columns(lines: Sequence[Line], page_width: float) -> ColumnLayout:
    content_lines = [l for l in lines if l.text.strip() and not l.is_rotated]
    if len(content_lines) < 4:
        if content_lines:
            x0 = min(l.x0 for l in content_lines)
            x1 = max(l.x1 for l in content_lines)
        else:
            x0, x1 = 0.0, page_width
        return ColumnLayout([(x0, x1)], None, (x0, x1))
    min_x = min(l.x0 for l in content_lines)
    max_x = max(l.x1 for l in content_lines)
    if max_x - min_x < 0.25 * page_width:
        return ColumnLayout([(min_x, max_x)], None, (min_x, max_x))
    bins = int(math.ceil(page_width)) + 2
    coverage = [0] * bins
    for line in content_lines:
        a = max(0, int(math.floor(line.x0)))
        b = min(bins - 1, int(math.ceil(line.x1)))
        for k in range(a, b + 1):
            coverage[k] += 1
    gaps: List[Tuple[int, int]] = []
    start: Optional[int] = None
    lo = int(math.floor(min_x)) + 1
    hi = int(math.ceil(max_x))
    for k in range(lo, hi):
        if coverage[k] == 0:
            if start is None:
                start = k
        else:
            if start is not None:
                gaps.append((start, k))
                start = None
    if start is not None:
        gaps.append((start, hi))
    candidates: List[Tuple[int, int]] = []
    for g0, g1 in gaps:
        if g1 - g0 < 12:
            continue
        left = [l for l in content_lines if l.x1 <= g0 + 1.5]
        right = [l for l in content_lines if l.x0 >= g1 - 1.5]
        if len(left) < 3 or len(right) < 3:
            continue
        if len(left) < 0.06 * len(content_lines) or len(right) < 0.06 * len(content_lines):
            continue
        candidates.append((g0, g1))
    if not candidates:
        return ColumnLayout([(min_x, max_x)], None, (min_x, max_x))
    # widest qualifying gap wins
    gap = max(candidates, key=lambda g: g[1] - g[0])
    left_range = (min_x, float(gap[0]))
    right_range = (float(gap[1]), max_x)
    # recurse into each side once (max depth 2)
    def refine(x0: float, x1: float, subset: List[Line]) -> List[Tuple[float, float]]:
        if len(subset) < 8:
            return [(x0, x1)]
        width = x1 - x0
        if width < 0.2 * page_width:
            return [(x0, x1)]
        local = detect_columns(subset, page_width)
        if local.is_multi and len(local.columns) == 2:
            return local.columns
        # re-check a gap strictly inside this range
        return [(x0, x1)]

    left_lines = [l for l in content_lines if l.center_x < gap[0]]
    right_lines = [l for l in content_lines if l.center_x > gap[1]]
    left_cols = refine(left_range[0], left_range[1], left_lines)
    right_cols = refine(right_range[0], right_range[1], right_lines)
    columns = left_cols + right_cols
    return ColumnLayout(columns, (float(gap[0]), float(gap[1])), (min_x, max_x))


def assign_columns(lines: Sequence[Line], layout: ColumnLayout) -> Tuple[List[List[Line]], List[Line]]:
    """Split lines into per-column flows plus full-width lines."""
    if not layout.is_multi:
        return [sorted(lines, key=lambda l: (l.y0, l.x0))], []
    flows: List[List[Line]] = [[] for _ in layout.columns]
    full: List[Line] = []
    gap = layout.gap
    for line in lines:
        if gap is not None and line.x0 < gap[0] - 2 and line.x1 > gap[1] + 2:
            full.append(line)
            continue
        best_idx = 0
        best_overlap = -1.0
        for idx, (c0, c1) in enumerate(layout.columns):
            overlap = max(0.0, min(line.x1, c1) - max(line.x0, c0))
            if overlap > best_overlap:
                best_overlap = overlap
                best_idx = idx
        flows[best_idx].append(line)
    for flow in flows:
        flow.sort(key=lambda l: (l.y0, l.x0))
    full.sort(key=lambda l: (l.y0, l.x0))
    return flows, full


def reading_flows(lines: Sequence[Line], layout: ColumnLayout) -> List[List[Line]]:
    """Return reading-order flows (column bands / full-width insertion)."""
    flows, full = assign_columns(lines, layout)
    if not layout.is_multi:
        base = flows[0] if flows else []
        if not full:
            return [base]
        ordered: List[List[Line]] = []
        remaining = sorted(base + full, key=lambda l: (l.y0, l.x0))
        ordered.append(remaining)
        return ordered
    if not full:
        return [flow for flow in flows if flow]
    # Mixed layout: two-column text with full-width inserts (title, wide figures,
    # full-width display equations).  Consecutive full-width lines form one flow
    # so a multi-line display equation is never split into single-line flows.
    full_sorted = sorted(full, key=lambda l: (l.y0, l.x0))
    all_col = sorted([l for flow in flows for l in flow], key=lambda l: (l.y0, l.x0))
    result: List[List[Line]] = []
    remaining = list(all_col)
    full_group: List[Line] = []

    def flush_full() -> None:
        nonlocal full_group
        if full_group:
            result.append(sorted(full_group, key=lambda l: (l.y0, l.x0)))
            full_group = []

    for line in full_sorted:
        above = [l for l in remaining if l.y0 < line.y0]
        if above:
            flush_full()
            result.append(sorted(above, key=lambda l: (l.y0, l.x0)))
            remaining = [l for l in remaining if l.y0 >= line.y0]
        full_group.append(line)
    flush_full()
    if remaining:
        result.append(sorted(remaining, key=lambda l: (l.y0, l.x0)))
    return result


def estimate_body_stats(lines: Sequence[Line]) -> Tuple[float, float]:
    """Return (body_font_size, body_leading) estimates for a page.

    The estimate must stay usable on mixed text+figure pages (e.g. a text
    column beside a screenshot): only near-identical left edges and matching
    font sizes count as a same-column line pair, so figure captions, large
    headings and isolated fragments cannot drag ``leading`` away.
    """
    sizes: Counter = Counter()
    for line in lines:
        for span in line.spans:
            if span.size <= 0:
                continue
            if span.text.strip():
                sizes[round(span.size * 2) / 2] += len(span.text.strip())
    if not sizes:
        return 10.0, 12.0
    body_size = max(sizes, key=lambda s: sizes[s])
    leaders: List[float] = []
    ordered = sorted(lines, key=lambda l: (l.y0, l.x0))
    for prev, nxt in zip(ordered, ordered[1:]):
        if abs(prev.x0 - nxt.x0) > 12:
            continue
        prev_size = prev.metrics().base_size
        next_size = nxt.metrics().base_size
        if abs(prev_size - next_size) > 0.20 * body_size:
            continue
        diff = nxt.y0 - prev.y0
        if 0.6 * body_size < diff < 2.6 * body_size:
            leaders.append(diff)
    leading = statistics.median(leaders) if leaders else 1.25 * body_size
    if leading < 1.05 * body_size:
        leading = 1.25 * body_size
    return float(body_size), float(leading)


def merge_row_lines_with_members(
    lines: Sequence[Line],
) -> List[Tuple[Line, List[Line]]]:
    """Like :func:`merge_row_lines` but keep track of the source lines."""
    ordered = sorted(lines, key=lambda l: (math.floor(l.y0), l.x0))
    groups: List[List[Line]] = []
    for line in ordered:
        if line.is_rotated:
            groups.append([line])
            continue
        placed = False
        for group in groups:
            last = group[-1]
            min_h = min(last.height, line.height)
            if min_h <= 0:
                continue
            y_overlap = min(last.y1, line.y1) - max(last.y0, line.y0)
            if y_overlap < 0.55 * min_h:
                continue
            size_a = last.metrics().base_size
            size_b = line.metrics().base_size
            max_size = max(size_a, size_b)
            if abs(last.baseline - line.baseline) > 0.9 * max_size:
                continue
            gap = line.x0 - last.x1
            if gap > 2.6 * max_size:
                continue
            size_similar = abs(size_a - size_b) <= 0.25 * max_size
            fragment = min(size_a, size_b) < 0.85 * max_size and y_overlap >= 0.70 * min_h
            if not size_similar and not fragment:
                continue
            group.append(line)
            placed = True
            break
        if not placed:
            groups.append([line])
    result: List[Tuple[Line, List[Line]]] = []
    for group in groups:
        merged = _merge_line_group(group)
        result.append((merged, list(group)))
    result.sort(key=lambda pair: (pair[0].y0, pair[0].x0))
    return result


def _merge_line_group(group: Sequence[Line]) -> Line:
    if len(group) == 1:
        return group[0]
    spans: List[Span] = []
    for line in group:
        spans.extend(line.spans)
    spans.sort(key=lambda s: s.bbox[0])
    return Line(
        page_no=group[0].page_no,
        block_no=group[0].block_no,
        bbox=tuple(
            [
                min(l.x0 for l in group),
                min(l.y0 for l in group),
                max(l.x1 for l in group),
                max(l.y1 for l in group),
            ]
        ),
        dir=group[0].dir,
        spans=spans,
    )


def merge_row_lines(lines: Sequence[Line]) -> List[Line]:
    """Merge collinear line fragments that visually belong to one text line.

    Many PDFs split a heading, a display equation or a footnote into several
    PyMuPDF "lines" that share the same baseline.  Joining them before
    classification avoids spurious headings/equations.
    """
    return [merged for merged, _members in merge_row_lines_with_members(lines)]


def median_span_size(line: Line) -> float:
    sizes = sorted(span.size for span in line.spans if span.text.strip())
    if not sizes:
        return 0.0
    return sizes[len(sizes) // 2]
