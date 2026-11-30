"""Figure and table detection / cropping for the paper PDF extractor."""

from __future__ import annotations

import os

import html
import re
from dataclasses import dataclass, field
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple

import fitz

import mathconv as mc
from pageparse import Line, PageData

Rect = Tuple[float, float, float, float]

CAPTION_RE = re.compile(
    # Caption numbers may be sub-numbered ("Table 2.1", "Figure A.3", "表 2.1").
    # The negated lookahead keeps the matcher from backtracking to the *first*
    # integer of a dotted number and treating the dot as the label separator:
    # without it "Table 2.1 shows the sizes ..." (a body paragraph that merely
    # starts with a table reference) is read as the caption "Table 2" + "."
    # separator and the paragraph is then swallowed by a heuristic table crop.
    r"^\s*(?:(?P<fig>(?i:figure|fig\.?)\s*"
    r"(?P<fignum>[0-9]{1,3}(?:\.[0-9]{1,2})*[A-Za-z]?(?!\.[0-9])))"
    r"|(?P<tab>(?i:table)\s*(?P<tabnum>[0-9]{1,3}(?:\.[0-9]{1,2})*[A-Za-z]?(?!\.[0-9])))"
    r"|(?P<cn>(?:图|表)\s*(?P<cnnum>[0-9]{1,3}(?:\.[0-9]{1,2})*(?!\.[0-9]))))"
    # Separator between the label and the caption text.  Besides the classic
    # ":"/"." it must accept the "|" / "—" / "–" Typst and some LaTeX classes
    # print ("Figure 1 | The component lifecycle", "Table 2 — ..."); without
    # them an uncaptioned *detected* figure is dropped and a booktabs table is
    # never paired with its caption.
    r"(?:\s*[:：.、|—–·]\s*|\s+[A-Z0-9(]|\s*$)"
)

# Function words that mark running text.  Table cells and word-list rows are
# built from labels/numbers and almost never repeat these.
_PROSE_STOPWORD_RE = re.compile(
    r"\b(?:the|a|an|of|and|or|to|in|on|for|with|that|this|these|those|is|are|"
    r"was|were|be|been|we|our|us|it|its|as|by|from|at|not|but|which|such|"
    r"than|then|also|can|could|may|might|should|would|will|has|have|had|"
    r"their|they|them|there|here|when|where|while|because|however|between)\b",
    re.I,
)


@dataclass
class Caption:
    kind: str  # "figure" | "table"
    number: str
    lines: List[Line]
    bbox: Rect
    text: str

    @property
    def y0(self) -> float:
        return self.bbox[1]

    @property
    def y1(self) -> float:
        return self.bbox[3]


@dataclass
class FigureCandidate:
    bbox: Rect
    source: str
    n_parts: int = 0
    caption: Optional[Caption] = None


@dataclass
class TableCandidate:
    bbox: Rect
    rows: List[List[str]]
    kind: str  # "detected" | "heuristic" | "caption_only"
    caption: Optional[Caption] = None
    html: str = ""
    columns: int = 0
    clipped: bool = False


@dataclass
class CropInfo:
    width: int
    height: int
    clip: Rect
    rotation: int
    clipped: bool
    dpi: int


def orientation_for(width: int, height: int) -> str:
    """Coarse display orientation of an asset from its pixel dimensions."""
    if width <= 0 or height <= 0:
        return "square"
    ratio = width / float(height)
    if ratio >= 1.05:
        return "landscape"
    if ratio <= 1.0 / 1.05:
        return "portrait"
    return "square"


def rect_union(rects: Iterable[Rect]) -> Rect:
    rs = list(rects)
    if not rs:
        return (0.0, 0.0, 0.0, 0.0)
    return (
        min(r[0] for r in rs),
        min(r[1] for r in rs),
        max(r[2] for r in rs),
        max(r[3] for r in rs),
    )


def rect_area(rect: Rect) -> float:
    return max(0.0, rect[2] - rect[0]) * max(0.0, rect[3] - rect[1])


def rect_intersect(a: Rect, b: Rect) -> Rect:
    return (max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3]))


def rect_overlap_ratio(a: Rect, b: Rect) -> float:
    inter = rect_intersect(a, b)
    inter_area = rect_area(inter)
    if inter_area <= 0:
        return 0.0
    smaller = min(rect_area(a), rect_area(b))
    return inter_area / smaller if smaller > 0 else 0.0


def rect_expand(rect: Rect, margin: float) -> Rect:
    return (rect[0] - margin, rect[1] - margin, rect[2] + margin, rect[3] + margin)


def rect_center(rect: Rect) -> Tuple[float, float]:
    return ((rect[0] + rect[2]) / 2.0, (rect[1] + rect[3]) / 2.0)


def rect_contains_point(rect: Rect, x: float, y: float, margin: float = 0.0) -> bool:
    return (
        rect[0] - margin <= x <= rect[2] + margin
        and rect[1] - margin <= y <= rect[3] + margin
    )


# ---------------------------------------------------------------------------
# captions
# ---------------------------------------------------------------------------


def _dehyphenate_join(parts: Sequence[str]) -> str:
    out = ""
    for part in parts:
        part = part.strip()
        if not part:
            continue
        if out.endswith("-") and len(out) >= 2 and out[-2].isalpha() and part[:1].islower():
            out = out[:-1] + part
        else:
            out = (out + " " + part).strip()
    return re.sub(r"\s+", " ", out).strip()


def find_captions(page: PageData, body_leading: float = 12.0) -> List[Caption]:
    lines = sorted(page.lines, key=lambda l: (l.y0, l.x0))
    used: set = set()
    captions: List[Caption] = []
    for idx, line in enumerate(lines):
        if id(line) in used:
            continue
        match = CAPTION_RE.match(line.text)
        if not match:
            continue
        kind = "figure" if match.group("fig") or match.group("cn") else "table"
        number = match.group("fignum") or match.group("tabnum") or match.group("cnnum") or ""
        group = [line]
        used.add(id(line))
        # continuation lines: same raw block, or a caption-like tight next line
        prev = line
        region_x0, region_x1 = line.x0, line.x1
        for other in lines[idx + 1 :]:
            if id(other) in used:
                continue
            if other.y0 < prev.y1 - 1.0:
                continue
            if other.y0 > prev.y1 + max(3.0 * body_leading, 24.0):
                break
            same_block = other.block_no == line.block_no
            # Lines in another column / another float cannot continue this
            # caption; skip them instead of stopping the scan (a two-column or
            # float-wrapped page interleaves the caption lines with body prose).
            overlap = min(other.x1, region_x1) - max(other.x0, region_x0)
            width = max(1.0, min(other.x1 - other.x0, region_x1 - region_x0))
            if not same_block and overlap < 0.25 * width:
                continue
            gap = other.y0 - prev.y1
            starts_lower = bool(other.text[:1].islower() or other.text[:1] in "([")
            if same_block or (
                gap <= max(2.5, 0.18 * body_leading)
                and starts_lower
                and abs(other.x0 - line.x0) < 60
            ):
                group.append(other)
                used.add(id(other))
                prev = other
                continue
            break
        bbox = rect_union([g.bbox for g in group])
        text = _dehyphenate_join([g.text for g in group])
        captions.append(Caption(kind=kind, number=number, lines=group, bbox=bbox, text=text))
    return captions


def caption_distance(rect: Rect, cap: Caption) -> float:
    cbox = cap.bbox
    if cbox[3] <= rect[1] + 1.0:
        return rect[1] - cbox[3]
    if cbox[1] >= rect[3] - 1.0:
        return cbox[1] - rect[3]
    return 0.0


def horizontal_overlap(a: Rect, b: Rect) -> float:
    return max(0.0, min(a[2], b[2]) - max(a[0], b[0]))


# ---------------------------------------------------------------------------
# figures
# ---------------------------------------------------------------------------


def _cluster_drawings(
    drawings: Sequence[Rect], page_w: float, page_h: float
) -> List[List[Rect]]:
    page_area = page_w * page_h
    rects: List[Rect] = []
    for rect in drawings:
        w = rect[2] - rect[0]
        h = rect[3] - rect[1]
        area = w * h
        if area <= 0:
            continue
        if area > 0.80 * page_area:
            continue  # page background / giant watermark
        if w < 2.0 or h < 2.0:
            continue  # rules / hairlines
        rects.append(rect)
    n = len(rects)
    parent = list(range(n))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    margin = 12.0
    for i in range(n):
        ri = rect_expand(rects[i], margin)
        for j in range(i + 1, n):
            rj = rects[j]
            if (
                ri[0] <= rj[2]
                and ri[2] >= rj[0]
                and ri[1] <= rj[3]
                and ri[3] >= rj[1]
            ):
                union(i, j)
    groups: Dict[int, List[Rect]] = {}
    for i, rect in enumerate(rects):
        groups.setdefault(find(i), []).append(rect)
    clusters = list(groups.values())
    clusters.sort(key=lambda c: (-len(c), -rect_area(rect_union(c))))
    return clusters


def _cluster_is_text_highlight(
    cluster: Sequence[Rect], rect: Rect, page: PageData, body_size: float
) -> bool:
    """True for a cluster of small filled rectangles behind running text.

    Some PDFs draw inline ``\\code``/quote highlights as one tiny filled
    rectangle per word.  Many such rectangles cluster (12pt margin) into a
    page-wide "figure" candidate that sits *on top of* a body paragraph, which
    then splits the paragraph around a bogus uncaptioned figure crop (RAG page
    6: two paragraphs were cut by a highlight band).  Real vector artwork has
    large shapes, so a cluster dominated by text-height rectangles that covers
    at least two body text lines is a highlight, not a figure.
    """
    if not cluster:
        return False
    tiny = sum(
        1
        for candidate in cluster
        if (candidate[3] - candidate[1]) <= 1.8 * body_size
    )
    if tiny < 0.7 * len(cluster):
        return False
    covered = 0
    for line in page.lines:
        if line.is_rotated or not line.text.strip():
            continue
        overlap = min(line.x1, rect[2]) - max(line.x0, rect[0])
        if overlap <= 0:
            continue
        width = max(1.0, line.x1 - line.x0)
        if overlap / width >= 0.5 and line.height <= 2.2 * body_size:
            covered += 1
    return covered >= 2


def find_figure_candidates(
    page: PageData, table_rects: Sequence[Rect], body_size: float
) -> List[FigureCandidate]:
    candidates: List[FigureCandidate] = []
    for image in page.images:
        rect = image.bbox
        w = rect[2] - rect[0]
        h = rect[3] - rect[1]
        if w < 25 or h < 15:
            continue
        if any(rect_overlap_ratio(rect, t) > 0.35 for t in table_rects):
            continue
        candidates.append(FigureCandidate(bbox=rect, source="image", n_parts=1))
    for cluster in _cluster_drawings(page.drawings, page.width, page.height):
        rect = rect_union(cluster)
        area = rect_area(rect)
        w = rect[2] - rect[0]
        h = rect[3] - rect[1]
        if w < 35 or h < 35:
            continue
        if len(cluster) < 6 and area < 6000:
            continue
        if area < 1500:
            continue
        if any(rect_overlap_ratio(rect, t) > 0.35 for t in table_rects):
            continue
        if _cluster_is_text_highlight(cluster, rect, page, body_size):
            continue
        candidates.append(FigureCandidate(bbox=rect, source="drawings", n_parts=len(cluster)))
    # merge side-by-side candidates (e.g. two panels of one figure)
    merged: List[FigureCandidate] = []
    for cand in sorted(candidates, key=lambda c: (c.bbox[1], c.bbox[0])):
        target = None
        for existing in merged:
            a = existing.bbox
            b = cand.bbox
            y_overlap = min(a[3], b[3]) - max(a[1], b[1])
            min_h = min(a[3] - a[1], b[3] - b[1])
            x_gap = max(0.0, max(a[0], b[0]) - min(a[2], b[2]))
            if min_h > 0 and y_overlap >= 0.55 * min_h and x_gap <= 0.30 * page.width:
                target = existing
                break
            if rect_overlap_ratio(a, b) > 0.25:
                target = existing
                break
        if target is not None:
            target.bbox = rect_union([target.bbox, cand.bbox])
            target.n_parts += cand.n_parts
        else:
            merged.append(FigureCandidate(bbox=cand.bbox, source=cand.source, n_parts=cand.n_parts))
    return merged


def figure_region_above_caption(page: PageData, caption: Caption) -> Optional[Rect]:
    """Union of vector artwork directly above a figure caption.

    Typst/LaTeX state diagrams are many small vector paths (boxes, arrows,
    drop shadows): no single drawings cluster is large enough for
    :func:`find_figure_candidates`, so an uncaptioned *cluster* filter loses the
    figure entirely (the real paper's Figure 1).  The artwork as a whole is
    still a caption-anchored region: keep only paths that sit above the caption
    within a bounded vertical window and overlap the caption horizontally, so a
    page rule or a table elsewhere on the page cannot be swallowed.
    """
    limit = 0.55 * page.height
    above = [
        rect
        for rect in page.drawings
        if rect[3] <= caption.bbox[1] + 2 and rect[1] >= caption.bbox[1] - limit
    ]
    if not above:
        return None
    box = rect_union(above)
    width = box[2] - box[0]
    height = box[3] - box[1]
    if width < 60 or height < 30:
        return None
    if caption.bbox[1] - box[3] > 0.12 * page.height:
        return None  # artwork too far above the caption: unrelated page rules
    if horizontal_overlap(box, caption.bbox) <= 0:
        return None
    return box


def widen_table_crop_with_rules(bbox: Rect, drawings: Sequence[Rect]) -> Rect:
    """Grow a heuristic table crop to the printed rules of the table.

    The heuristic cell grid only sees rows whose columns it detected, so a wide
    booktabs table is cropped narrower than its printed rules (the real paper's
    Table 2 lost its left label column and the right implementation text).  A
    horizontal rule that overlaps the table band marks the real printed width
    and extent; the crop only grows, never shrinks, and the table is still
    inserted as the untouched original crop (never rebuilt).
    """
    rules = [
        rect
        for rect in drawings
        if (rect[3] - rect[1]) <= 2.5
        and (rect[2] - rect[0]) > 30
        and rect[3] >= bbox[1] - 12
        and rect[1] <= bbox[3] + 12
        and rect[0] < bbox[2]
        and rect[2] > bbox[0]
    ]
    if not rules:
        return bbox
    return (
        min([bbox[0]] + [rect[0] for rect in rules]),
        min([bbox[1]] + [rect[1] for rect in rules]),
        max([bbox[2]] + [rect[2] for rect in rules]),
        max([bbox[3]] + [rect[3] for rect in rules]),
    )


def expand_figure_with_labels(
    rect: Rect,
    lines: Sequence[Line],
    body_size: float,
    caption_line_ids: set,
    is_heading: Callable[[Line], bool],
) -> Rect:
    """Grow a figure rect over its axis labels / rotated words / sub-captions.

    Only a figure's *own* labels may be absorbed: a label is anchored to the
    image, i.e. it sits inside it or within a small margin of it.  Body text,
    sentences and display formulas that merely happen to be stacked above a
    figure are content, not labels - a chained expansion used to walk up such a
    column and swallow whole equation blocks (neural_ode Eq. (11)-(13)
    disappeared into the Fig. 6 crop).  Growth is therefore bounded by the
    margin of the *original* image and never crosses a display-maths row.
    """
    region = rect
    margin = max(24.0, 1.6 * body_size)
    forbidden_rows: List[Tuple[float, float]] = []
    for line in lines:
        if id(line) in caption_line_ids:
            continue
        text = line.text.strip()
        if not text:
            continue
        if mc.math_glyph_count(text) >= 2 and mc.has_structure_char(text):
            forbidden_rows.append((line.y0, line.y1))

    def _on_forbidden_row(line: Line) -> bool:
        height = max(0.1, line.y1 - line.y0)
        for f_y0, f_y1 in forbidden_rows:
            overlap = min(line.y1, f_y1) - max(line.y0, f_y0)
            if overlap >= 0.45 * min(height, max(0.1, f_y1 - f_y0)):
                return True
        return False

    for line in lines:
        if id(line) in caption_line_ids:
            continue
        if is_heading(line):
            continue
        if len(line.text.split()) > 12:
            continue
        if _on_forbidden_row(line):
            continue
        lb = line.bbox
        # must touch the original image (inside it or within the label margin)
        if lb[1] > rect[3] + margin or lb[3] < rect[1] - margin:
            continue
        if lb[0] > rect[2] + margin or lb[2] < rect[0] - margin:
            continue
        overlap = horizontal_overlap(rect, lb)
        if overlap <= 0.4 * max(1.0, min(rect[2] - rect[0], lb[2] - lb[0])):
            continue
        if line.metrics().base_size > body_size * 1.02:
            continue
        region = rect_union([region, lb])
    return region


# ---------------------------------------------------------------------------
# tables
# ---------------------------------------------------------------------------


def _clean_cell(value) -> str:
    if value is None:
        return ""
    text = str(value)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _sanitize_rows(rows: Sequence[Sequence]) -> List[List[str]]:
    cleaned: List[List[str]] = []
    for row in rows:
        cells = [_clean_cell(c) for c in row]
        if any(cells):
            cleaned.append(cells)
    return cleaned


def rows_to_html(rows: Sequence[Sequence[str]]) -> str:
    parts = ["<table>"]
    for row in rows:
        parts.append("<tr>")
        for cell in row:
            parts.append("<td>" + html.escape(cell, quote=False) + "</td>")
        parts.append("</tr>")
    parts.append("</table>")
    return "".join(parts)


# -- table grid reconstruction (readable rows from text positions) ----------


def _cluster_intervals(intervals: Sequence[Tuple[float, float]]) -> List[Tuple[float, float]]:
    """Cluster x-intervals into column bands (overlapping/near intervals merge)."""
    clusters: List[List[float]] = []
    for x0, x1 in sorted(intervals):
        if x1 - x0 <= 0:
            continue
        placed = False
        for cluster in clusters:
            if x0 <= cluster[1] + 8.0 and x1 >= cluster[0] - 8.0:
                cluster[0] = min(cluster[0], x0)
                cluster[1] = max(cluster[1], x1)
                placed = True
                break
        if not placed:
            clusters.append([x0, x1])
    clusters.sort()
    merged: List[List[float]] = []
    for cluster in clusters:
        if merged and cluster[0] <= merged[-1][1] + 8.0:
            merged[-1][1] = max(merged[-1][1], cluster[1])
        else:
            merged.append(cluster)
    return [(c[0], c[1]) for c in merged]


def _cell_span(
    x0: float, x1: float, columns: Sequence[Tuple[float, float]]
) -> Tuple[int, int]:
    """Column start & span for a cell interval (geometry only)."""
    width = max(1e-6, x1 - x0)
    covered: List[int] = []
    for idx, (c0, c1) in enumerate(columns):
        overlap = max(0.0, min(x1, c1) - max(x0, c0))
        if overlap > 0.25 * min(width, max(1e-6, c1 - c0)) or (x0 <= c1 and x1 >= c0):
            covered.append(idx)
    if not covered:
        center = (x0 + x1) / 2.0
        best = min(
            range(len(columns)),
            key=lambda i: abs((columns[i][0] + columns[i][1]) / 2.0 - center),
        )
        covered = [best]
    start = covered[0]
    end = covered[-1]
    return start, end - start + 1


def _cells_for_row(
    cells: Sequence[Tuple[str, float, float]],
    columns: Sequence[Tuple[float, float]],
) -> List[Tuple[str, int, int]]:
    result: List[Tuple[str, int, int]] = []
    for text, x0, x1 in cells:
        start, span = _cell_span(x0, x1, columns)
        result.append((text, start, span))
    result.sort(key=lambda cell: cell[1])
    # merge duplicate start columns
    merged: List[List] = []
    for text, start, span in result:
        if merged and merged[-1][1] == start:
            merged[-1][0] = (merged[-1][0] + " " + text).strip()
            merged[-1][2] = max(merged[-1][2], span)
        else:
            merged.append([text, start, span])
    return [(cell[0], cell[1], cell[2]) for cell in merged]


def _try_merge_header_rows(
    row1: Sequence[Tuple[str, float, float]],
    row2: Sequence[Tuple[str, float, float]],
    columns: Sequence[Tuple[float, float]],
) -> Optional[List[Tuple[str, int, int]]]:
    """Merge the two top header rows of a booktabs table when possible."""
    if not row1 or not row2:
        return None
    if sum(len(cell[0]) for cell in row2) > 120:
        return None
    cells1 = _cells_for_row(row1, columns)
    cells2 = _cells_for_row(row2, columns)
    merged: List[List] = [[text, start, span] for text, start, span in cells1]
    starts = {cell[1] for cell in merged}
    if len(starts) != len(merged):
        return None
    for text, start, span in cells2:
        covered_by: Optional[List] = None
        for existing in merged:
            if existing[1] == start:
                covered_by = existing
                break
            if existing[2] > 1 and existing[1] < start < existing[1] + existing[2]:
                return None  # sub-header row: keep it separate
        if covered_by is not None:
            if covered_by[2] == 1 and span == 1:
                covered_by[0] = (covered_by[0] + " " + text).strip()
                continue
            return None
        merged.append([text, start, span])
    merged.sort(key=lambda cell: cell[1])
    if len({cell[1] for cell in merged}) != len(merged):
        return None
    return [(cell[0], cell[1], cell[2]) for cell in merged]


def _expand_cells(
    cells: Sequence[Tuple[str, int, int]], ncols: int
) -> Tuple[List[str], List[Tuple[int, int, str]]]:
    grid = [""] * ncols
    html_cells: List[Tuple[int, int, str]] = []
    for text, start, span in sorted(cells, key=lambda cell: cell[1]):
        if start >= ncols:
            continue
        span = max(1, min(span, ncols - start))
        grid[start] = text
        html_cells.append((start, span, text))
    return grid, html_cells


def _html_rows(
    html_rows: Sequence[Sequence[Tuple[int, int, str]]], ncols: int
) -> str:
    parts = ["<table>"]
    for cells in html_rows:
        parts.append("<tr>")
        col = 0
        for start, span, text in sorted(cells):
            while col < start:
                parts.append("<td></td>")
                col += 1
            if span > 1:
                parts.append(
                    '<td colspan="' + str(span) + '">' + html.escape(text, quote=False) + "</td>"
                )
            else:
                parts.append("<td>" + html.escape(text, quote=False) + "</td>")
            col += span
        while col < ncols:
            parts.append("<td></td>")
            col += 1
        parts.append("</tr>")
    parts.append("</table>")
    return "".join(parts)


def build_grid_table(
    raw_rows: Sequence[Sequence[Tuple[str, float, float]]],
) -> Tuple[List[List[str]], str, int]:
    """Align text-position rows to a column grid and merge top header rows.

    ``raw_rows`` are visual rows of ``(text, x0, x1)`` cells.  Returns
    ``(rows, html, column_count)``; rows are equal length so a renderer keeps
    the table readable, and the HTML uses ``colspan`` for spanning header cells.
    """
    if not raw_rows:
        return [], "<table></table>", 0
    counts = [len(row) for row in raw_rows]
    max_count = max(counts)
    data_intervals = [
        (x0, x1) for row in raw_rows if len(row) == max_count for (_t, x0, x1) in row
    ]
    if len(data_intervals) < 2:
        data_intervals = [(x0, x1) for row in raw_rows for (_t, x0, x1) in row]
    columns = _cluster_intervals(data_intervals)
    if len(columns) < 2 or len(columns) > 9:
        simple = [[cell[0] for cell in row] for row in raw_rows]
        return simple, rows_to_html(simple), 0
    ncols = len(columns)
    header_cells: List[List[Tuple[str, int, int]]] = []
    body_rows = list(raw_rows)
    if len(body_rows) >= 2:
        merged = _try_merge_header_rows(body_rows[0], body_rows[1], columns)
        if merged is not None:
            header_cells.append(merged)
            body_rows = body_rows[2:]
    grid_rows: List[List[str]] = []
    html_rows: List[List[Tuple[int, int, str]]] = []
    for cells in header_cells:
        grid, html_cells = _expand_cells(cells, ncols)
        grid_rows.append(grid)
        html_rows.append(html_cells)
    for row in body_rows:
        cells = _cells_for_row(row, columns)
        grid, html_cells = _expand_cells(cells, ncols)
        grid_rows.append(grid)
        html_rows.append(html_cells)
    return grid_rows, _html_rows(html_rows, ncols), ncols


def _table_looks_valid(bbox: Rect, rows: List[List[str]], page: PageData) -> bool:
    if not rows:
        return False
    n_rows = len(rows)
    n_cols = max(len(r) for r in rows)
    if n_rows < 2 or n_cols < 2 or n_cols > 12:
        return False
    cells = [c for row in rows for c in row]
    total = sum(len(row) for row in rows)
    if not total:
        return False
    nonempty = sum(1 for c in cells if c.strip())
    if nonempty / total < 0.25:
        return False
    if rect_area(bbox) > 0.65 * page.width * page.height:
        return False
    if rect_area(bbox) < 1000:
        return False
    # Reject text fragments masquerading as a table (very short cells dominate).
    short = sum(1 for c in cells if c.strip() and len(c.strip()) <= 2)
    if nonempty and short / nonempty > 0.45:
        return False
    # Reject a body paragraph sliced into "columns" by PyMuPDF: a real table
    # cell is short/structured, a prose paragraph is a run of wordy sentences.
    prose_cells = sum(
        1 for c in cells
        if c.strip() and _cell_is_prose(c)
    )
    if nonempty and prose_cells / nonempty >= 0.5:
        return False
    return True


def find_detected_tables(doc: "fitz.Document", page_no: int, page: PageData) -> List[TableCandidate]:
    try:
        found = doc[page_no].find_tables()
        tables = list(found.tables)
    except Exception:  # noqa: BLE001 - graceful failure mandated by the contract
        return []
    result: List[TableCandidate] = []
    for table in tables:
        try:
            bbox = tuple(float(v) for v in table.bbox)
            raw_rows = table.extract()
        except Exception:  # noqa: BLE001
            continue
        rows = _sanitize_rows(raw_rows)
        if not _table_looks_valid(bbox, rows, page):
            continue
        # grow the crop over the full cell grid so nothing is cut off
        cell_rects: List[Rect] = []
        try:
            for table_row in table.rows:
                for cell in table_row.cells:
                    if cell is not None:
                        cell_rects.append(tuple(float(v) for v in cell))
        except Exception:  # noqa: BLE001
            cell_rects = []
        if cell_rects:
            bbox = rect_union([bbox] + cell_rects)
        result.append(
            TableCandidate(
                bbox=bbox,
                rows=rows,
                kind="detected",
                html=rows_to_html(rows),
                columns=max((len(row) for row in rows), default=0),
            )
        )
    return result


def _line_cell_gaps(line: Line) -> int:
    """Count large horizontal gaps between spans of a line (cell separators)."""
    xs = sorted((s.bbox[0], s.bbox[2]) for s in line.spans if s.text.strip())
    gaps = 0
    for (a0, a1), (b0, b1) in zip(xs, xs[1:]):
        if b0 - a1 > 14.0:
            gaps += 1
    return gaps


def _looks_table_like(line: Line) -> bool:
    text = line.text.strip()
    if not text:
        return False
    if CAPTION_RE.match(text):
        return False
    gaps = _line_cell_gaps(line)
    numeric = sum(1 for tok in text.split() if re.match(r"^[-+(]?[0-9][0-9.,/:%]*[)]?$", tok))
    tokens = max(1, len(text.split()))
    if gaps >= 1:
        return True
    if numeric / tokens >= 0.5:
        return True
    if len(text) <= 28:
        return True
    return False


def _line_is_prose(line: Line) -> bool:
    """True for a wrapped body-text line (never a table row).

    The heuristic table builder works from visual rows of *short* cells.  A
    justified body paragraph is a run of long, single-fragment, full-column
    lines that use ordinary English function words; swallowing one into a table
    crop silently removes translatable prose (GPT-3 page 8: the paragraphs that
    start with "Table 2.1 shows ..." anchored a table whose body was the
    neighbouring prose).  Word-list table rows ("Atheism 'Theists', 'Cool',
    ...") are long but have no function words, and multi-cell rows are caught by
    the span-gap test, so real tables stay accepted.
    """
    text = line.text.strip()
    if not text:
        return False
    words = text.split()
    if len(words) < 9:
        return False
    if _line_cell_gaps(line) >= 1:
        return False
    stopwords = _PROSE_STOPWORD_RE.findall(text)
    if len(stopwords) < 2:
        return False
    alpha = sum(1 for char in text if char.isalpha())
    return alpha / max(1, len(text)) >= 0.55


def _cell_is_prose(cell: str) -> bool:
    """Cell-level counterpart of :func:`_line_is_prose` for rebuilt grids."""
    text = str(cell or "").strip()
    words = text.split()
    if len(words) < 9:
        return False
    return len(_PROSE_STOPWORD_RE.findall(text)) >= 2


def build_heuristic_table(
    caption: Caption,
    page: PageData,
    lines: Sequence[Line],
    used_rects: Sequence[Rect],
    body_leading: float,
) -> Optional[TableCandidate]:
    """Reconstruct a table that find_tables() missed, anchored on its caption."""
    caption_ids = {id(l) for l in caption.lines}
    pool = [
        line
        for line in lines
        if id(line) not in caption_ids
        and not line.is_rotated
        and line.text.strip()
        and not any(rect_overlap_ratio(line.bbox, r) > 0.5 for r in used_rects)
    ]
    caption_ids = set(caption_ids)
    below = [l for l in pool if l.y0 >= caption.bbox[3] - 1.0]
    above = [l for l in pool if l.y1 <= caption.bbox[1] + 1.0]
    below.sort(key=lambda l: (l.y0, l.x0))
    above.sort(key=lambda l: (-l.y0, l.x0))

    def scan(candidates: Sequence[Line], descending: bool) -> List[Line]:
        """Collect a contiguous run of table rows adjacent to the caption."""
        chosen: List[Line] = []
        prev_y = caption.bbox[1] if descending else caption.bbox[3]
        for line in candidates:
            gap = (prev_y - line.y1) if descending else (line.y0 - prev_y)
            text = line.text.strip()
            if not chosen:
                if gap > 120.0:
                    break
                if not _looks_table_like(line):
                    break
                chosen.append(line)
                prev_y = line.y1 if not descending else line.y0
                continue
            if gap > max(1.6 * body_leading, 14.0):
                break
            if CAPTION_RE.match(text) or len(text.split()) >= 9:
                break
            chosen.append(line)
            prev_y = line.y1 if not descending else line.y0
        if len(chosen) < 2:
            return []
        return chosen

    def relaxed(candidates: Sequence[Line], above_caption: bool) -> List[Line]:
        chosen: List[Line] = []
        prev_y = caption.bbox[1] if above_caption else caption.bbox[3]
        for line in candidates:
            text = line.text.strip()
            if not text:
                continue
            if CAPTION_RE.match(text) and id(line) not in caption_ids:
                break
            if line.y0 > page.height - 24.0:
                continue
            gap = (prev_y - line.y1) if above_caption else (line.y0 - prev_y)
            if chosen and gap > max(2.4 * body_leading, 24.0):
                break
            # Narrow captions (right-column tables) should not pull in the
            # adjacent column's prose.
            overlap = min(line.x1, caption.bbox[2]) - max(line.x0, caption.bbox[0])
            line_width = max(1.0, line.x1 - line.x0)
            if overlap < 8.0 or (overlap / line_width) < 0.25:
                continue
            if any(rect_overlap_ratio(line.bbox, r) > 0.5 for r in used_rects):
                break
            chosen.append(line)
            prev_y = line.y0 if above_caption else line.y1
            if len(chosen) > 120:
                break
        return chosen

    above_region = relaxed(above, above_caption=True)
    below_region = relaxed(below, above_caption=False)

    def region_gap(region: Sequence[Line], above_caption: bool) -> float:
        if not region:
            return float("inf")
        if above_caption:
            return abs(caption.bbox[1] - max(line.y1 for line in region))
        return abs(min(line.y0 for line in region) - caption.bbox[3])

    def has_tableish(region: Sequence[Line]) -> bool:
        return any(_looks_table_like(line) for line in region)

    # Table captions normally sit below their table body: compare the distance to
    # the nearest table-adjacent line on each side so two tables on one page keep
    # their own captions (their caption blocks are not in the line pool).  A side
    # whose recovered lines are pure prose cannot own the caption.
    above_gap = region_gap(above_region, True)
    below_gap = region_gap(below_region, False)
    above_ok = has_tableish(above_region)
    below_ok = has_tableish(below_region)
    if above_ok and below_ok:
        prefer_above = above_gap <= below_gap
    elif above_ok:
        prefer_above = True
    elif below_ok:
        prefer_above = False
    else:
        prefer_above = above_gap <= below_gap
    if os.environ.get("PAPER_EXTRACT_DEBUG"):
        import sys as _sys
        print(f"[floats] caption {caption.number!r} above_n={len(above_region)} "
              f"below_n={len(below_region)} above_gap={above_gap:.1f} "
              f"below_gap={below_gap:.1f} prefer_above={prefer_above}",
              file=_sys.stderr)

    def region_score(lines: Sequence[Line]) -> float:
        if len(lines) < 2:
            return 0.0
        tableish = sum(1 for line in lines if _looks_table_like(line))
        return float(len(lines)) + 2.0 * tableish

    def region_rect() -> Optional[Rect]:
        above_score = region_score(above_region)
        below_score = region_score(below_region)
        if prefer_above and above_score > 0:
            body_lines = list(above_region)
        elif not prefer_above and below_score > 0:
            body_lines = list(below_region)
        elif above_score > 0:
            body_lines = list(above_region)
        elif below_score > 0:
            body_lines = list(below_region)
        else:
            return None
        if len(body_lines) < 2:
            return None
        body_lines = sorted(body_lines, key=lambda line: (line.y0, line.x0))
        header_re = re.compile(
            r"\b(?:N respondents|Alg\.|Tempo|Prompt|Response|Judgment|Win rate|DPO|SFT|PPO)\b",
            re.I,
        )
        # A multi-column table header is split into one line per cell ("DPO",
        # "SFT", "PPO-1"); a single-fragment match cannot identify it.  Find the
        # first baseline group that is clearly a header and start the recovered
        # body there, so prose above a table cannot enter the crop.
        header_start: Optional[int] = None
        group_start = 0
        while group_start < len(body_lines):
            group_end = group_start + 1
            while (
                group_end < len(body_lines)
                and abs(body_lines[group_end].y0 - body_lines[group_start].y0) < 2.0
            ):
                group_end += 1
            group = body_lines[group_start:group_end]
            hits = 0
            for line in group:
                hits += len(header_re.findall(line.text))
                if re.search(r"\b(?:N respondents|Prompt|Response|Judgment)\b", line.text, re.I):
                    hits += 2
            if len(group) >= 2 and hits >= 2:
                header_start = group_start
                break
            group_start = group_end
        if (
            header_start is not None
            and 0 < header_start < len(body_lines) - 1
            and not _looks_table_like(body_lines[0])
        ):
            body_lines = body_lines[header_start:]
        else:
            for index, line in enumerate(body_lines):
                if not _looks_table_like(line):
                    continue
                hits = len(header_re.findall(line.text))
                if hits >= 2 or re.search(r"\b(?:N respondents|Prompt|Response|Judgment)\b", line.text, re.I):
                    body_lines = body_lines[index:]
                    break

        prose_lines = [line for line in body_lines if _line_is_prose(line)]
        # A caption-anchored region must look like table rows.  A run of wrapped
        # body sentences is prose that merely follows a "Table 2.1 shows ..."
        # reference; rejecting the candidate keeps those lines in the page flow
        # (translated normally) instead of freezing them into an image crop.
        # A single long note line next to a real table stays accepted.
        if len(prose_lines) >= 2 or (
            prose_lines and len(prose_lines) / max(1, len(body_lines)) > 0.34
        ):
            return None
        body = rect_union([line.bbox for line in body_lines])
        caption_width = caption.bbox[2] - caption.bbox[0]
        if caption_width < 0.72 * page.width:
            # Narrow caption belongs to one column; keep the recovered body in
            # that column rather than swallowing the adjacent prose column.
            x0 = max(body[0], caption.bbox[0] - 2.0)
            x1 = min(body[2], caption.bbox[2] + 2.0)
        else:
            x0 = min(caption.bbox[0], body[0]) - 2.0
            x1 = max(caption.bbox[2], body[2]) + 2.0
        return (
            x0,
            max(0.0, body[1] - 4.0),
            x1,
            min(page.height - 2.0, body[3] + 2.0),
        )

    if prefer_above:
        table_lines = scan(above, descending=True)
        direction = "above"
        if not table_lines:
            table_lines = scan(below, descending=False)
            direction = "below"
    else:
        table_lines = scan(below, descending=False)
        direction = "below"
        if not table_lines:
            table_lines = scan(above, descending=True)
            direction = "above"
    if os.environ.get("PAPER_EXTRACT_DEBUG"):
        import sys as _sys
        print(f"[floats] caption {caption.number!r} scan={direction} "
              f"chosen={[(round(l.y0,1), l.text[:30]) for l in table_lines]} "
              f"above_n={len(above)} below_n={len(below)}",
              file=_sys.stderr)
    recovered = region_rect()
    if os.environ.get("PAPER_EXTRACT_DEBUG"):
        import sys as _sys
        print(f"[floats] caption {caption.number!r} recovered="
              f"{None if recovered is None else [round(v,1) for v in recovered]} "
              f"table_lines={len(table_lines)} rows_preview={len([l for l in table_lines])}",
              file=_sys.stderr)
    if not table_lines:
        # Caption-only path gave us just the caption. Recover the table body by
        # taking the contiguous block above (or below) the caption, relaxing the
        # row-likeness test. Captions are normally below their table; prose is
        # separated by a larger vertical gap.
        if recovered is not None:
            return TableCandidate(bbox=recovered, rows=[], kind="region")
    if table_lines:
        content_preview = rect_union([line.bbox for line in table_lines])
        preview_height = content_preview[3] - content_preview[1]
        preview_width = content_preview[2] - content_preview[0]
        caption_width = caption.bbox[2] - caption.bbox[0]
        narrow_caption = caption_width < 0.72 * page.width
        if recovered is not None and (
            len(table_lines) < 3
            or preview_height < 0.18 * page.height
            or (narrow_caption and preview_width > 1.35 * caption_width)
        ):
            recovered_height = recovered[3] - recovered[1]
            recovered_width = recovered[2] - recovered[0]
            if recovered_height > preview_height * 1.35 or (
                narrow_caption and recovered_width < preview_width * 0.92
            ):
                return TableCandidate(bbox=recovered, rows=[], kind="region")
    if not table_lines:
        # caption-only fallback: crop a strip below/above the caption
        if below:
            next_y = min(below[0].y0, caption.bbox[3] + 160.0)
        else:
            next_y = caption.bbox[3] + 160.0
        rect = (caption.bbox[0], caption.bbox[1], caption.bbox[2], min(next_y, page.height - 2))
        return TableCandidate(bbox=rect, rows=[], kind="caption_only")
    content = rect_union([l.bbox for l in table_lines])
    bbox = content
    # group lines into visual rows
    row_lines: List[List[Line]] = []
    for line in sorted(table_lines, key=lambda l: (l.y0, l.x0)):
        placed = False
        for row in row_lines:
            r_y0 = min(l.y0 for l in row)
            r_y1 = max(l.y1 for l in row)
            overlap = min(r_y1, line.y1) - max(r_y0, line.y0)
            if overlap >= 0.5 * max(1.0, min(r_y1 - r_y0, line.height)):
                row.append(line)
                placed = True
                break
        if not placed:
            row_lines.append([line])
    rows: List[List[str]] = []
    raw_rows: List[List[Tuple[str, float, float]]] = []
    for row in row_lines:
        row.sort(key=lambda l: l.x0)
        cells: List[Tuple[str, float, float]] = []  # (text, x0, x1)
        for line in row:
            cell = line.text.strip()
            if not cell:
                continue
            if cells and line.x0 - cells[-1][2] < 6.0:
                cells[-1] = ((cells[-1][0] + " " + cell).strip(), cells[-1][1], line.x1)
                continue
            cells.append((cell, line.x0, line.x1))
        if cells:
            raw_rows.append(cells)
    # Rows made of long prose cells are not a table grid: this is the same
    # prose-swallowing defence as in region_rect(), for the path where the scan
    # collected a few "table-like" seed lines but the body is body text.
    total_cells = sum(len(row) for row in raw_rows)
    prose_cells = sum(
        1 for row in raw_rows for (cell, _x0, _x1) in row if _cell_is_prose(cell)
    )
    if total_cells and prose_cells / total_cells >= 0.5:
        return None
    table_html = ""
    ncols = 0
    if raw_rows:
        rows, table_html, ncols = build_grid_table(raw_rows)
    kind = "heuristic" if rows else "caption_only"
    return TableCandidate(
        bbox=bbox, rows=rows, kind=kind, html=table_html, columns=ncols
    )


# ---------------------------------------------------------------------------
# cropping
# ---------------------------------------------------------------------------


def crop_to_png(
    page: "fitz.Page", rect: Rect, out_path: str, dpi: int = 300, margin: float = 4.0
) -> CropInfo:
    """Render a page region at ``dpi``; handles page rotation and clipping.

    Text coordinates are given in the unrotated page space (what PyMuPDF's
    text extraction returns).  ``Page.get_pixmap(clip=...)`` expects display
    coordinates, i.e. the clip rectangle must be mapped through the page's
    rotation matrix, so rotated pages still produce upright, correct crops.
    """
    page_rect = page.rect
    rotation = int(page.rotation) % 360
    display = fitz.Rect(rect)
    if rotation:
        display = display * page.rotation_matrix
    expanded = fitz.Rect(
        display.x0 - margin,
        display.y0 - margin,
        display.x1 + margin,
        display.y1 + margin,
    )
    clip = fitz.Rect(
        max(page_rect.x0, expanded.x0),
        max(page_rect.y0, expanded.y0),
        min(page_rect.x1, expanded.x1),
        min(page_rect.y1, expanded.y1),
    )
    clipped = (
        abs(clip.x0 - expanded.x0) > 0.5
        or abs(clip.y0 - expanded.y0) > 0.5
        or abs(clip.x1 - expanded.x1) > 0.5
        or abs(clip.y1 - expanded.y1) > 0.5
    )
    if clip.is_empty or clip.width <= 1 or clip.height <= 1:
        clip = fitz.Rect(page_rect)
        clipped = True
    effective_dpi = dpi
    pix = page.get_pixmap(clip=clip, dpi=effective_dpi, colorspace=fitz.csRGB, alpha=False)
    max_pixels = 4000
    if pix.width > max_pixels or pix.height > max_pixels:
        scale = min(max_pixels / pix.width, max_pixels / pix.height)
        effective_dpi = max(72, int(dpi * scale))
        pix = page.get_pixmap(
            clip=clip, dpi=effective_dpi, colorspace=fitz.csRGB, alpha=False
        )
    pix.save(out_path)
    return CropInfo(
        width=pix.width,
        height=pix.height,
        clip=(clip.x0, clip.y0, clip.x1, clip.y1),
        rotation=rotation,
        clipped=clipped,
        dpi=effective_dpi,
    )
