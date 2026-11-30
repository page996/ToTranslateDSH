#!/usr/bin/env python3
"""Extract a research-paper PDF into ``extraction.json`` plus PNG assets.

Usage:
    python pdf-extractor\\extract_paper.py <input.pdf> <out-dir>

The output format is specified by ``spec/extraction-interface.md`` (schema v1).
Only PyMuPDF (``fitz``) and the Python standard library are used.

Heuristics are deliberately conservative: the rendered equation/figure/table
crops are the source of truth, the reconstructed LaTeX/rows are best effort and
carry an honest confidence.
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

import fitz

import floats as fl
import mathconv as mc
import pageparse as pp

# The Host captures stdout/stderr; on a Windows GBK console the default stream
# encoding cannot print extracted Unicode (e.g. "Ł"). Force UTF-8 so a completed
# extraction cannot fail while reporting authors.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

SCHEMA_VERSION = 1
PROGRESS = "[extract]"

HEADING_NUM_RE = re.compile(
    r"^(?P<num>(?:\d{1,2})(?:\.\d{1,2}){0,3}|[A-Z](?:\.\d{1,2})+|[A-Z])\.?\s+"
    r"(?P<title>[A-Z][^\n]{0,100})$"
)
HEADING_WORD_RE = re.compile(
    r"^(?P<title>(?:abstract|references|bibliography|acknowledg(?:e)?ments|appendix"
    r"|introduction|related work|background|conclusion|conclusions|discussion|results?"
    r"|experiments?|evaluation|attention visualizations)\b[^\n]{0,90})$",
    re.I,
)
EQNUM_RE = re.compile(r"^\(\s*(\d{1,3}[a-z]?)\s*\)$")
TRAILING_EQNUM_RE = re.compile(r"\(\s*(\d{1,3}[a-z]?)\s*\)\s*$")
# A display-fraction numerator/denominator row ("1", "255", "1 2 2"):
# digits only, set in the CMR text face (no math-font evidence).
NUMERIC_FRAGMENT_RE = re.compile(r"^[0-9]+(?:[.\s]+[0-9]+)*$")
RELATION_START = tuple("=<>≤≥≈≠≡≃∼⇒⇐⇔→←↦+−-")
# Relation/arrow glyphs whose presence (with maths glyphs) marks a formula line
# even when it is not centred in its column.
RELATION_CHARS = frozenset("=<>≤≥≈≠≡≃≅∼∝⇒⇐⇔→←↔↦±∓")
PROSE_STOPWORDS = frozenset(
    """
    a an the and or but if then than that this these those of to in on at by
    for from with without within is are was were be been being do does did done
    has have had having we our us you your it its they them their he she his her
    can could should would may might must will shall not no nor so such as also
    more most less least very much many which who whom whose where when while why
    how here there about above after again against all almost along already
    although always among another any around because before below between both
    each either else enough even ever every few first further get give given goes
    going however into just like likely made make need now off often once only
    other others out over own perhaps quite rather same show shows shown since
    some through thus too under until up upon use used uses using via was way
    well were what whether will within would yet see appendix section equation
    equations figure figures table tables theorem lemma proof derived derive
    derivation assume assumed assuming assumption result results following
    follows follow described describe present presented compare compared obtain
    obtained achieve achieved require requires provide provided consider
    considered increase decrease improve improved performance experiments
    experimental participants raters volunteers listed order random late
    included final analysis complete completes complete
    """
    .split()
)
MATH_WORD_WHITELIST = frozenset(mc.MATH_FUNCS) | frozenset(
    {
        "ref", "sft", "kl", "dpo", "rlhf", "ppo", "gpt", "llm", "rm", "em",
        "rr", "for", "all", "and", "if", "some", "such", "log", "exp",
        "max", "min", "sup", "inf", "lim", "det", "dim", "ker", "deg", "gcd",
        "arg", "hom", "sin", "cos", "tan", "cot", "sec", "csc", "arcsin",
        "arccos", "arctan", "sinh", "cosh", "tanh", "coth", "ln", "quad",
    }
)
REF_START_RE = re.compile(r"^\s*(?:\[\d{1,3}\]|\d{1,3}\.\s+|[A-Z]\.\s+)")
REF_HEADING_RE = re.compile(r"^(?:references|bibliography|参考文献)\b", re.I)
# A reference label standing alone on its line.  ``heading_info`` only reports
# labels set bold/larger than body text, so PDFs whose "References" line looks
# like regular body text lost the whole section: every entry then became a
# paragraph to translate and later an "untranslated" audit/QA failure.
REF_HEADING_TEXT_RE = re.compile(
    r"^(?:\d{1,2}\s*\.?\s*)?(?:references(?:\s+and\s+notes)?|bibliography|"
    r"literature\s+cited|参考文献|參考文獻|参考资料)\s*:?\s*$",
    re.I,
)
# Back-matter sections that legitimately follow the reference list.  Only these
# (or a genuine section heading set clearly larger than the body text) may end
# the reference zone: reference continuation lines are often bold and were
# misread as headings, which broke the section from that line on.
POST_REFERENCE_HEADING_RE = re.compile(
    r"^(?:\d{1,2}\s*\.?\s*)?(?:appendix|appendices|supplementary|supplemental|"
    r"supporting\s+information|author\s+contributions?|contributions?|checklist)\b",
    re.I,
)
_CJK_POST_REFERENCE_RE = re.compile(r"^(?:附录|补充材料)")
# Reference-zone end heading evidence: real appendix headings are set at least
# ~1.2x body size (or are clearly bold); the false headings inside a reference
# list sit at body size (ratio <= 1.02), so these thresholds separate them.
_REFERENCE_END_SIZE_RATIO = 1.15
_REFERENCE_END_BOLD_SIZE_RATIO = 1.08
CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
AUTHOR_MARK_RE = re.compile(r"[\s*∗†‡§¶]+$")
# Page-1 "Abstract" label.  Typst/LaTeX title blocks set it at almost the title
# size, so it must be kept out of the title cluster instead of being glued onto
# the title ("... Composability Abstract"), which also hides the abstract
# heading from the front-matter pass (authors/abstract then came out empty).
ABSTRACT_LABEL_RE = re.compile(r"^\s*(?:abstract|摘\s*要)\s*[:：.]?\s*$", re.I)
# A trailing "Abstract" left over by the old title heuristic is never part of a
# real title: strip both the plain ("... Abstract") and the LaTeX-wrapped
# ("\(\mathrm{Abstract}\)") forms.
TRAILING_ABSTRACT_RE = re.compile(
    r"(?:\s*\\\(\s*(?:\\mathrm\{)?\s*(?:abstract|摘\s*要)\s*\}?\s*\\\)\s*)"
    r"|(?:\s+|^)(?:abstract|摘\s*要)\s*$",
    re.I,
)
# Affiliation words: a line carrying one of these is not an author line.  The
# real 92-page Typst paper puts affiliations in bold and author names in
# regular weight, so the old bold-only heuristic returned "Peking University"
# as an author and dropped "Yifan Shi, Wei Zhang, Tianyi Cui".
AFFILIATION_RE = re.compile(
    r"\b(?:universit(?:y|ies)|institut(?:e|ion|ional)|department|dept\.?|"
    r"school|college|faculty|academy|laborator(?:y|ies)|labs?|research|"
    r"inc\.?|ltd\.?|corp(?:oration)?\.?|company|center|centre|foundation|"
    r"hospital|press|publisher|deepmind|openai|google|microsoft|nvidia|"
    r"anthropic|tencent|alibaba|huawei|bytedance|baidu)\b",
    re.I,
)
_PERSON_WORD_RE = re.compile(r"^(?:[A-Z][a-z'’\-]+|[A-Z]\.(?:[A-Z]\.)*)$")
_PERSON_PARTICLE_RE = re.compile(
    r"^(?:van|von|de|der|den|la|le|di|da|dos|bin|ibn|al|el|del)$", re.I
)

STOPWORDS = {
    "a", "about", "above", "across", "after", "again", "against", "all", "almost",
    "along", "already", "also", "although", "always", "among", "an", "and", "another",
    "any", "are", "around", "as", "at", "be", "because", "been", "before", "being",
    "below", "between", "both", "but", "by", "can", "cannot", "could", "did", "do",
    "does", "doing", "done", "down", "during", "each", "either", "else", "enough",
    "even", "ever", "every", "few", "first", "for", "from", "further", "get", "give",
    "given", "goes", "going", "had", "has", "have", "having", "he", "her", "here",
    "hers", "herself", "him", "himself", "his", "how", "however", "i", "if", "in",
    "into", "is", "it", "its", "itself", "just", "like", "likely", "made", "make",
    "many", "may", "me", "might", "more", "most", "much", "must", "my", "near",
    "need", "no", "nor", "not", "now", "of", "off", "often", "on", "once", "one",
    "only", "or", "other", "others", "our", "ours", "out", "over", "own", "perhaps",
    "quite", "rather", "same", "she", "should", "show", "shows", "shown", "since",
    "so", "some", "such", "than", "that", "the", "their", "theirs", "them",
    "themselves", "then", "there", "these", "they", "this", "those", "though",
    "three", "through", "thus", "to", "too", "two", "under", "until", "up", "upon",
    "us", "use", "used", "uses", "using", "very", "via", "was", "way", "we", "well",
    "were", "what", "when", "where", "whether", "which", "while", "who", "why",
    "will", "with", "within", "without", "would", "yet", "you", "your",
}

GENERIC_ACADEMIC = {
    "paper", "section", "table", "tables", "figure", "figures", "result", "results",
    "model", "models", "method", "methods", "approach", "approaches", "work", "works",
    "propose", "proposed", "experiment", "experiments", "experimental", "evaluate",
    "evaluation", "performance", "perform", "baseline", "baselines", "setting",
    "settings", "training", "train", "trained", "test", "tests", "dataset",
    "datasets", "data", "layer", "layers", "network", "networks", "architecture",
    "architectures", "task", "tasks", "number", "value", "values", "example",
    "examples", "case", "cases", "point", "points", "type", "types", "form", "forms",
    "order", "order", "process", "processes", "term", "terms", "state", "states",
    "time", "times", "step", "steps", "training", "parameter", "parameters",
    "different", "large", "small", "high", "low", "good", "better", "best",
    "important", "significant", "significantly", "current", "previous", "new",
    "novel", "simple", "complex", "general", "specific", "single", "multiple",
    "main", "key", "final", "total", "full", "whole", "part", "parts", "see",
    "section", "following", "follows", "described", "describe", "shown", "show",
    "introduce", "introduced", "present", "presented", "compare", "compared",
    "compared", "based", "obtain", "obtained", "achieve", "achieved", "requires",
    "require", "provide", "provided", "consider", "considered", "increase",
    "decrease", "improve", "improved", "improvement", "respectively", "however",
    "therefore", "furthermore", "moreover", "et", "al", "ie", "eg", "vs", "etc",
    "output", "outputs", "input", "inputs", "function", "functions", "length",
    "lengths", "position", "positions", "problem", "problems", "computation",
    "computational", "cost", "costs", "quality", "score", "scores", "setup",
    "design", "choice", "choices", "variant", "variants", "image", "images",
}


@dataclass
class Block:
    kind: str
    page: int
    bbox: Tuple[float, float, float, float]
    text: str = ""
    level: int = 0
    number: str = ""
    math: Optional[dict] = None
    figure: Optional[dict] = None
    table: Optional[dict] = None
    caption_ref: Optional["Block"] = field(default=None, repr=False)
    crop: Optional[dict] = field(default=None, repr=False)
    block_id: str = ""
    lines: List = field(default_factory=list, repr=False)
    code_lang: str = ""
    # Table-of-contents entry: the printed page number the entry points at.
    # Only ``kind="toc_entry"`` blocks carry it; the title lives in ``text`` and
    # the section number in ``number``.
    toc_page: str = ""
    # PT-06: per-block reading style for ReaderModelV2 (additive field; existing
    # consumers of extraction.json are unaffected).
    style: Optional[dict] = field(default=None, repr=False)

    def to_json(self) -> dict:
        out: dict = {
            "id": self.block_id,
            "kind": self.kind,
            "page": self.page,
            "bbox": [round(float(v), 2) for v in self.bbox],
            "text": self.text,
        }
        if self.style is not None:
            out["style"] = self.style
        if self.level:
            out["level"] = int(self.level)
        if self.number:
            out["number"] = self.number
        if self.math is not None:
            out["math"] = self.math
        if self.figure is not None:
            out["figure"] = self.figure
        if self.table is not None:
            out["table"] = self.table
        if self.code_lang:
            out["code_lang"] = self.code_lang
        if self.toc_page:
            out["toc_page"] = self.toc_page
        return out


# --- PT-06: per-block reading style (ReaderModelV2 contract §4.3 / §5) ------
#
# The style is a purely additive extraction field: size ratio, weight, italic,
# alignment, first/left indent, line height, vertical spacing and list markers.
# It is derived from the lines each block already keeps (span sizes/flags/bbox),
# the page column layout and the block order, so it is deterministic for one
# input and never changes classification/text/order.
STYLE_ALIGNS = ("left", "justify", "center", "right")
STYLE_LIST_KINDS = ("none", "bullet", "ordered")
# Contract §5: list markers are a fixed vocabulary followed by whitespace.
LIST_BULLET_MARKERS = "•▪◦‣∙·●○■□–—"
_BULLET_MARKER_RE = re.compile("^([" + re.escape(LIST_BULLET_MARKERS) + r"])\s+")
_ORDERED_PAREN_RE = re.compile(r"^\((\d{1,3}|[A-Za-z])\)\s+")
_ORDERED_MARK_RE = re.compile(r"^(\d{1,3}[.)]|[a-z][.)])\s+")
# Blocks whose lines carry the reading style; figure/table/code/equation are
# still styled, but only figure/table fall back to kind defaults (no text run).
_STYLE_LINE_KINDS = frozenset(
    {
        "title", "authors", "abstract", "heading", "paragraph", "caption",
        "reference_heading", "reference", "other", "front_matter", "code",
        "footnote", "equation",
    }
)
# Contract §5: only these kinds get firstIndent/leftIndent.
_STYLE_INDENT_KINDS = frozenset({"paragraph", "other", "abstract", "front_matter"})
# Contract §4.3 rule 3: list markers are detected for paragraph/other only
# (front_matter is rendered as "other" by the host).
_STYLE_LIST_KINDS = frozenset({"paragraph", "other", "front_matter"})
_STYLE_CENTER_KINDS = frozenset(
    {
        "title", "authors", "heading", "caption", "equation",
        "reference_heading", "other", "front_matter", "figure", "table",
    }
)
_STYLE_JUSTIFY_KINDS = frozenset({"paragraph", "abstract", "other", "front_matter"})
_DEFAULT_LINE_HEIGHT = 1.55


def detect_list_marker(text: str) -> Tuple[str, str]:
    """Deterministic ``(listKind, listMarker)`` from a block's text prefix.

    Contract §4.3 rule 3: bullets are ``•▪◦‣∙·●○■□–—`` followed by whitespace;
    ordered markers are ``1.`` / ``1)`` / ``(1)`` / ``a.`` / ``(a)`` followed by
    whitespace. Anything else is ``("none", "")``.
    """
    value = str(text or "").lstrip()
    if not value:
        return ("none", "")
    match = _BULLET_MARKER_RE.match(value)
    if match:
        return ("bullet", match.group(1))
    match = _ORDERED_PAREN_RE.match(value)
    if match:
        return ("ordered", "(" + match.group(1) + ")")
    match = _ORDERED_MARK_RE.match(value)
    if match:
        return ("ordered", match.group(1))
    return ("none", "")


def _clamp_style(value: float, low: float, high: float) -> float:
    if value != value:  # NaN guard (never expected from PDF metrics)
        return low
    return low if value < low else high if value > high else value


def _round_style(value: float) -> float:
    """Round to <=3 decimals; normalise negative zero so JSON stays stable."""
    rounded = round(float(value), 3)
    return 0.0 if rounded == 0 else rounded


def _as_float(value, fallback: float) -> float:
    """Finite float or the fallback (style values come from PDF metrics)."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return float(fallback)
    if number != number or number in (float("inf"), float("-inf")):
        return float(fallback)
    return number


def _median_style(values: Sequence[float]) -> float:
    ordered = sorted(float(value) for value in values if value == value)
    if not ordered:
        return 0.0
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2.0


def _style_starts_paragraph(text: str) -> bool:
    """False for blocks that begin mid-sentence / with TeX / with punctuation.

    A real paragraph's first line starts a sentence/prose phrase (capital letter
    or CJK); a flow fragment begins lowercase ("timization steps..."), with a
    closing/continuation punctuation, or with an inline-math marker. Those carry
    no first-line indent even when their x0 happens to sit far from the column
    edge because of an extraction artefact.
    """
    value = str(text or "").strip()
    if not value:
        return False
    first = value[0]
    if first.islower():
        return False
    if first in ",.;:)]}%>":
        return False
    if value.startswith("\\(") or value.startswith("\\["):
        return False
    return True


def infer_block_style(kind: str, level: int = 0) -> dict:
    """Kind fallback used when a block has no measurable lines.

    Mirrors the host ``inferBlockStyle`` contract (§4.3 rule 2) so an old job
    and a new job with a missing style render the same structure.
    """
    style = {
        "size": 1.0,
        "weight": "normal",
        "italic": False,
        "align": "left",
        "firstIndent": 0.0,
        "leftIndent": 0.0,
        "lineHeight": _DEFAULT_LINE_HEIGHT,
        "spaceBefore": 0.0,
        "spaceAfter": 0.0,
        "listKind": "none",
        "listMarker": "",
    }
    if kind == "title":
        style.update(size=1.9, weight="bold", align="center")
    elif kind == "authors":
        style.update(size=1.0, align="center")
    elif kind == "abstract":
        style.update(size=0.95, align="left", lineHeight=1.65)
    elif kind in ("heading", "reference_heading"):
        depth = int(level or 1)
        depth = max(1, min(4, depth))
        style.update(
            size=(1.45, 1.2, 1.05, 1.0)[depth - 1],
            weight="bold",
            align="left",
            spaceBefore=(1.6, 1.2, 0.9, 0.7)[depth - 1],
        )
    elif kind == "paragraph":
        style.update(align="justify")
    elif kind == "toc_entry":
        style.update(size=0.95, align="left", lineHeight=1.35)
    elif kind == "caption":
        style.update(size=0.82, align="center", italic=True)
    elif kind == "reference":
        style.update(size=0.8)
    elif kind == "footnote":
        style.update(size=0.78)
    elif kind == "equation":
        style.update(align="center")
    elif kind in ("figure", "table"):
        style.update(align="center")
    elif kind == "code":
        style.update(size=0.82, lineHeight=1.35)
    return style


def detect_style_columns(
    lines: Sequence[pp.Line], page_width: float
) -> Optional[List[Tuple[float, float]]]:
    """Two/three-column bounds for the style pass when the generic detector fails.

    ``pageparse.detect_columns`` requires a >=12pt gutter, so a paper set with a
    10pt column gap (the real batchnorm.pdf is one) collapses to one column and
    every right-column block would be measured against the left page margin.
    This variant only widens detection for the style pass; classification,
    reading order and text are untouched. It requires evidence on both sides of
    a >=5pt covered-free gutter, and only returns bounds when it finds exactly
    the 2-column case (the common research-paper layout).
    """
    content = [line for line in lines if (line.text or "").strip() and not line.is_rotated]
    if len(content) < 8 or page_width <= 0:
        return None
    min_x = min(line.x0 for line in content)
    max_x = max(line.x1 for line in content)
    if max_x - min_x < 0.25 * page_width:
        return None
    bins = int(math.ceil(page_width)) + 2
    coverage = [0] * bins
    for line in content:
        first = max(0, int(math.floor(line.x0)))
        last = min(bins - 1, int(math.ceil(line.x1)))
        if last < first:
            continue
        for index in range(first, last + 1):
            coverage[index] += 1
    gaps: List[Tuple[int, int]] = []
    start: Optional[int] = None
    low = int(math.floor(min_x)) + 1
    high = int(math.ceil(max_x))
    for index in range(low, high):
        if coverage[index] == 0:
            if start is None:
                start = index
        elif start is not None:
            gaps.append((start, index))
            start = None
    if start is not None:
        gaps.append((start, high))
    candidates: List[Tuple[int, int]] = []
    for gap_start, gap_end in gaps:
        if gap_end - gap_start < 5:
            continue
        left = [line for line in content if line.x1 <= gap_start + 1.5]
        right = [line for line in content if line.x0 >= gap_end - 1.5]
        if len(left) < 5 or len(right) < 5:
            continue
        if len(left) < 0.10 * len(content) or len(right) < 0.10 * len(content):
            continue
        candidates.append((gap_start, gap_end))
    if not candidates:
        return None
    gap_start, gap_end = max(candidates, key=lambda gap: gap[1] - gap[0])
    return [(float(min_x), float(gap_start)), (float(gap_end), float(max_x))]


def clean_author_name(text: str) -> str:
    name = re.sub(r"\s+", " ", text).strip()
    name = AUTHOR_MARK_RE.sub("", name)
    name = re.sub(r"^\d+", "", name).strip()
    return name


def _looks_like_person_name(token: str) -> bool:
    """True for one person name ("Yifan Shi", "J. Smith", "van der Berg")."""
    words = [word for word in re.split(r"\s+", (token or "").strip()) if word]
    if len(words) < 2 or len(words) > 5:
        return False
    caps = 0
    for index, word in enumerate(words):
        core = word.strip(".,")
        if not core:
            return False
        if _PERSON_WORD_RE.match(core):
            caps += 1
            continue
        if _PERSON_PARTICLE_RE.match(core) and 0 < index < len(words) - 1:
            continue
        return False
    # At least "Given Family"; a single capitalised word is not an author name.
    return caps >= 2 and caps >= len(words) - 1


def parse_author_names(text: str) -> List[str]:
    """Parse comma/semicolon separated author names from one text line.

    Handles Typst/LaTeX superscript author markers (``Yifan Shi1,2``), the
    ``^\\{...\\}`` form, and rejects e-mail / affiliation / prose lines.
    Returns ``[]`` when the text is not an author line.
    """
    value = re.sub(r"\s+", " ", str(text or "")).strip()
    if not value or "@" in value or len(value) > 200:
        return []
    # Superscript affiliation markers belong to the line, not the name.
    value = re.sub(r"\^\{[^{}]*\}", "", value)
    value = re.sub(r"(?<=[A-Za-z])\d+(?:\s*[,;]\s*\d+)*", "", value)
    value = re.sub(r"[\u00b9\u00b2\u00b3\u2070-\u209f]+", "", value)
    value = AUTHOR_MARK_RE.sub("", value)
    value = value.strip(" .,;:")
    lead = re.match(r"^(?:authors?|by|作者)\s*[:：]\s*", value, re.I)
    if lead:
        value = value[lead.end():].strip()
    if not value or AFFILIATION_RE.search(value):
        return []
    names: List[str] = []
    for token in re.split(r",|;|&|\band\b", value):
        token = token.strip(" .,;:*∗†‡§¶")
        if not token:
            continue
        candidate = clean_author_name(token)
        if candidate and _looks_like_person_name(candidate):
            names.append(candidate)
    return names


def union_rect(rects: Iterable[Tuple[float, float, float, float]]) -> Tuple[float, float, float, float]:
    rs = list(rects)
    if not rs:
        return (0.0, 0.0, 0.0, 0.0)
    return (
        min(r[0] for r in rs),
        min(r[1] for r in rs),
        max(r[2] for r in rs),
        max(r[3] for r in rs),
    )


def union_bbox_lines(lines: Sequence[pp.Line]) -> Tuple[float, float, float, float]:
    return union_rect([line.bbox for line in lines])


def join_rendered(texts: Sequence[str]) -> str:
    """Join per-line rendered texts, undoing end-of-line hyphenation."""
    out = ""
    for text in texts:
        part = text.strip()
        if not part:
            continue
        if not out:
            out = part
            continue
        if (
            out.endswith("-")
            and len(out) >= 2
            and out[-2].isalpha()
            and part[:1].islower()
        ):
            out = out[:-1] + part
        else:
            out = out + " " + part
    return re.sub(r"[ \t]+", " ", out).strip()


def _dehyphen_append(current: str, part: str) -> str:
    part = part.strip()
    if not part:
        return current
    if not current:
        return part
    if current.endswith("-") and len(current) >= 2 and current[-2].isalpha() and part[:1].islower():
        return current[:-1] + part
    return current + " " + part


def is_reference_heading_text(text: str) -> bool:
    """True when a line is *only* a reference-section label.

    Text-only fallback for PDFs whose "References"/"Bibliography" label is not
    bold/larger than body text (``heading_info`` returns None there).  A prose
    sentence that merely mentions references never matches: the whole stripped
    line must be the label.
    """
    value = re.sub(r"\s+", " ", text or "").strip()
    if not value or len(value) > 80:
        return False
    return REF_HEADING_TEXT_RE.match(value) is not None


def is_post_reference_heading_text(text: str) -> bool:
    """True for an explicit appendix/back-matter heading (ends the reference zone)."""
    value = re.sub(r"\s+", " ", text or "").strip()
    if not value or len(value) > 120:
        return False
    if _CJK_POST_REFERENCE_RE.match(value) is not None:
        return True
    return POST_REFERENCE_HEADING_RE.match(value) is not None


def reference_fragment_complete(text: str) -> bool:
    """Heuristic: the reference text accumulated so far ends a complete entry.

    Wrapped reference lines usually break after a comma/hyphen/word, so a full
    stop marks an entry that a following line may continue as a *new* entry.
    A trailing single initial ("... Arman Cohan." vs "... A.") is not an entry
    end: it is an author list whose next line starts with the next initial.
    """
    value = (text or "").strip()
    if not value or not value.endswith("."):
        return False
    return re.search(r"(?:^|[\s(])([A-Z])\.$", value) is None


def looks_like_new_reference_start(text: str, previous_text: str) -> bool:
    """True when a line inside the reference section starts a new entry.

    Entries start with an explicit label ("[12]", "12.", "A.") or with an
    author name.  The old REF_START_RE only knew the labels, so every
    author-starting entry became a paragraph (Lost in the Middle: 27 per paper,
    LLaMA: 374) and was later translated/audited as untranslated prose.  After
    a complete accumulated entry a capitalised/digit/"["-initial line starts a
    new entry; lowercase, punctuation, a bare year or a venue word continues
    the current one.
    """
    value = (text or "").strip()
    if not value:
        return False
    if REF_START_RE.match(value):
        return True
    previous = (previous_text or "").strip()
    if not previous:
        return True
    if not reference_fragment_complete(previous):
        return False
    first = value[0]
    if first.islower() or first in ",.;:)]}%/":
        return False
    if re.match(r"(?:19|20)\d{2}[a-z]?\.?\s", value):
        # A bare year line belongs to the entry whose author line just ended
        # ("... Arman Cohan." / "2020. Longformer: ...").
        return False
    if re.match(
        r"(?:in|proceedings|proc\.|advances|journal|transactions|corr|arxiv|url|"
        r"doi|https?://|pages?|pp\.|vol\.?|ieee|acm|technical\s+report|phd|"
        r"master'?s)\b",
        value,
        re.I,
    ):
        return False
    return first.isdigit() or first == "[" or first.isupper()


class Extractor:
    def __init__(self, pdf_path: str, out_dir: str, tolerant: bool = True) -> None:
        self.pdf_path = os.path.abspath(pdf_path)
        self.out_dir = os.path.abspath(out_dir)
        self.assets_dir = os.path.join(self.out_dir, "assets")
        self.tolerant = tolerant
        self.degraded: List[str] = []
        self.warnings: List[str] = []
        self.blocks: List[Block] = []
        self.pages_meta: List[dict] = []
        self.source: dict = {
            "path": self.pdf_path,
            "page_count": 0,
            "title": "",
            "authors": [],
            "abstract": "",
            "warnings": [],
        }
        self.repeated: Dict[str, int] = {}
        self.in_references = False
        self.current_reference: Optional[Block] = None
        self.rotated = 0
        self.headers_removed = 0
        self.pagenums_removed = 0
        self.equations = 0
        self.figures = 0
        self.tables = 0
        self.toc_pages = 0
        self.unknown_math = 0
        self.inline_issues: List[str] = []
        self.sample_inline = ""
        self.page_drawings: Dict[int, list] = {}
        self._abstract_block_ref: Optional[Block] = None
        # PT-06 reading style: per-page column layout + body estimates collected
        # while pages are processed (styles are computed after all block passes).
        self.page_layouts: Dict[int, "pp.ColumnLayout"] = {}
        self.page_body_stats: Dict[int, Tuple[float, float]] = {}
        # PT-06 style fallback: the body-flow lines and page width used for the
        # reading-order layout, kept so the style pass can detect a narrow
        # gutter that pageparse.detect_columns() (12pt minimum) misses.
        self.page_kept_lines: Dict[int, List[pp.Line]] = {}
        self.page_widths: Dict[int, float] = {}
        self.style_warnings = 0
        # PDF document metadata (doc.metadata): fallback only, used when the
        # page-1 heuristics cannot recover the title/authors.
        self.pdf_metadata: Dict[str, str] = {}

    # -- public entry point --------------------------------------------------

    def run(self) -> int:
        if not os.path.isfile(self.pdf_path):
            print(f"{PROGRESS} error: input PDF not found: {self.pdf_path}", file=sys.stderr)
            return 2
        os.makedirs(self.assets_dir, exist_ok=True)
        # remove stale crops from previous runs so assets/ only holds this run
        for name in os.listdir(self.assets_dir):
            if name.endswith(".png"):
                try:
                    os.remove(os.path.join(self.assets_dir, name))
                except OSError:
                    pass
        doc = fitz.open(self.pdf_path)
        try:
            if doc.is_encrypted and not doc.authenticate(""):
                print(f"{PROGRESS} error: encrypted PDF cannot be opened", file=sys.stderr)
                return 3
            try:
                self.pdf_metadata = {
                    str(key): str(value)
                    for key, value in (doc.metadata or {}).items()
                    if isinstance(value, str)
                }
            except Exception:  # noqa: BLE001 - metadata is an optional fallback
                self.pdf_metadata = {}
            pages = pp.parse_pages(doc)
            self.page_drawings = {page.number: page.drawing_details for page in pages}
            self.pages_meta = [
                {
                    "number": p.number,
                    "width": round(p.width, 2),
                    "height": round(p.height, 2),
                    "rotation": p.rotation,
                    "display_width": round(p.display_width, 2),
                    "display_height": round(p.display_height, 2),
                }
                for p in pages
            ]
            self.source["page_count"] = len(pages)
            if not pages:
                raise RuntimeError("PDF contains no pages")
            self.repeated = pp.find_repeated_edge_texts(pages)
            for page in pages:
                try:
                    page_blocks = self.process_page(page, doc)
                except Exception as page_error:  # noqa: BLE001 - one bad page must not kill the job
                    self.warnings.append(
                        f"page {page.number}: extraction failed ({page_error}); page skipped"
                    )
                    continue
                self.blocks.extend(page_blocks)
                kinds = Counter(b.kind for b in page_blocks)
                print(
                    f"{PROGRESS} page {page.number}/{len(pages)}: "
                    f"{len(page_blocks)} blocks {dict(sorted(kinds.items()))}"
                )
            self.finalize_metadata()
            self.merge_equation_fragments()
            self.absorb_equation_labels()
            # A block may only stay an "equation" when its text layer carries
            # maths evidence: a font-classification escape or a centered prose
            # line must not turn TOC/author/title/prose lines into formulas
            # (defence in depth for the TeX Gyre font bug).
            self.demote_prose_equations()
            self.recover_trailing_equation_numbers()
            # Two cleanup passes: before the inline-fragment splice (removes the
            # raw residues) and after it (removes fragments that only became a
            # single block through that splice, e.g. a matrix row).
            self.cleanup_fragments()
            self.post_process_inline_fragments()
            self.cleanup_fragments()
            self.assign_ids()
            self._resolve_cleanup_ids()
            self.add_equation_context()
            self.render_assets(doc)
            self.finalize_diagnostics()
        finally:
            doc.close()
        self.build_glossary()
        if self.rotated:
            self.warnings.append(
                f"skipped {self.rotated} rotated text line(s) (page stamps / vertical labels)"
            )
        if self.headers_removed or self.pagenums_removed:
            self.warnings.append(
                f"removed running header/footer content: {self.headers_removed} repeated line(s), "
                f"{self.pagenums_removed} page number line(s)"
            )
        if self.unknown_math:
            self.warnings.append(
                f"{self.unknown_math} math glyph(s) could not be mapped to LaTeX"
            )
        self.sanitize_blocks()
        # PT-06: additive reading style (never allowed to fail extraction).
        self.compute_styles()
        self.source["warnings"] = self.warnings
        payload = self.build_payload()
        if self.tolerant:
            # Known layout artefacts must not make a whole paper untranslatable:
            # repair what we can and record every degradation in source.degraded.
            self.repair_contract_issues(payload)
        try:
            self.write_and_validate(payload)
        except RuntimeError as validation_error:
            if not self.tolerant:
                raise
            # The payload was already written; keep the job runnable and record
            # the degraded contract state instead of aborting the translation.
            self.degraded.append(f"tolerant validation fallback: {validation_error}")
            payload.setdefault("source", {})
            payload["source"]["warnings"] = list(payload["source"].get("warnings") or []) + [
                "tolerant extraction: " + entry for entry in self.degraded
            ]
            payload["source"]["degraded"] = list(self.degraded)
            with open(os.path.join(self.out_dir, "extraction.json"), "w", encoding="utf-8", newline="\n") as handle:
                json.dump(payload, handle, ensure_ascii=False, indent=1, allow_nan=False)
                handle.write("\n")
            self.warnings.append(f"tolerant validation fallback: {validation_error}")
        self.report(payload)
        return 0

    def sanitize_blocks(self) -> None:
        """Strip control characters and remove blocks that become empty.

        PDF math fonts occasionally expose glyph IDs as C0 controls. They are
        not text and must never reach HTML/PDF/Markdown or the LLM. This pass is
        deliberately last, so every downstream consumer sees the same clean
        payload.
        """
        control_re = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ue000-\uf8ff]")
        # A backslash run that the PDF text layer exposes inside prose ("the
        # most \ important points", sometimes doubled) is an artifact; drop it
        # unless it belongs to inline math ("\(" / "\[") or a LaTeX escape.
        stray_backslash_re = re.compile(
            r"(?<![\w\\])\\+(?=[\s\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
            r"\u3000-\u303f\uff00-\uffef]|$)"
        )
        inline_math_re = re.compile(r"(\\\(.*?\\\)|\\\[.*?\\\])", re.S)

        def clean_stray_backslashes(text: str) -> str:
            if "\\" not in text:
                return text
            parts = inline_math_re.split(text)
            cleaned_parts: List[str] = []
            for part in parts:
                if part.startswith("\\(") or part.startswith("\\["):
                    cleaned_parts.append(part)
                else:
                    cleaned_parts.append(stray_backslash_re.sub("", part))
            return "".join(cleaned_parts)

        removed = 0
        cleaned: List[Block] = []
        for block in self.blocks:
            text = control_re.sub("", getattr(block, "text", "") or "")
            if block.kind == "code":
                text = text.replace("\r\n", "\n").replace("\r", "\n")
                block.text = "\n".join(line.rstrip() for line in text.split("\n")).strip("\n")
            elif block.kind == "footnote":
                block.text = "\n".join(
                    re.sub(r"[ \t]+", " ", line).strip()
                    for line in text.splitlines()
                    if line.strip()
                )
            else:
                if block.kind != "equation":
                    text = clean_stray_backslashes(text)
                block.text = re.sub(r"[ \t]+", " ", text).strip()
            if block.math is not None:
                latex = control_re.sub("", block.math.get("latex", "") or "")
                block.math["latex"] = latex.strip()
                source_text = control_re.sub("", block.math.get("source_text", "") or "")
                block.math["source_text"] = source_text
                source_lines = block.math.get("source_lines")
                if isinstance(source_lines, list):
                    block.math["source_lines"] = [
                        re.sub(r"[ \t]+", " ", control_re.sub("", str(line) or "")).strip()
                        for line in source_lines
                    ]
                for field_name in ("context_before", "context_after"):
                    value = control_re.sub("", block.math.get(field_name, "") or "")
                    block.math[field_name] = re.sub(r"[ \t]+", " ", value).strip()
                number = block.math.get("number", "")
                # The equation-number contract is a bare 1-3 digit number; any
                # other value (e.g. an "(x)" function argument misread as a
                # number) must never reach the renderer/reader.
                if not isinstance(number, str) or not re.fullmatch(r"\d{1,3}", number.strip()):
                    block.math["number"] = ""
                else:
                    block.math["number"] = number.strip()
            if block.kind in ("paragraph", "other", "caption", "heading", "footnote", "code") and not block.text:
                removed += 1
                continue
            cleaned.append(block)
        self.blocks = cleaned
        if removed:
            self.warnings.append(f"removed {removed} empty/control-only block(s)")

    # -- page processing -----------------------------------------------------

    def _block_line_count(self, page: pp.PageData, block_no: int) -> int:
        return sum(1 for line in page.lines if line.block_no == block_no)

    def _line_in_rect(self, line: pp.Line, rect) -> bool:
        if fl.rect_contains_point(rect, line.center_x, line.center_y, margin=2.0):
            return True
        return fl.rect_overlap_ratio(line.bbox, rect) > 0.5

    # -- table-of-contents pages --------------------------------------------
    #
    # A TOC page is a two-column (or one-column) grid of "number title ... page"
    # rows.  Its fragments are tiny and the dot leaders are either text or vector
    # rules, so the generic paragraph grouper merged every subsection line into
    # one block and stranded the right-aligned page numbers as separate numeric
    # paragraphs (the renderer then dropped them as page numbers).  The result
    # was an unreadable TOC in the translated document.  Reconstruct the entries
    # deterministically instead: one ``toc_entry`` block per row with the title
    # as translatable text, plus the structural number/level/page fields the
    # renderer needs.
    _TOC_HEADING_TEXTS = frozenset(
        {"contents", "table of contents", "目 录", "目录", "目錄", "目 次"}
    )
    _TOC_LEADER_RE = re.compile(r"(?:\.\s*){3,}|…{2,}|·{3,}")
    _TOC_FUSED_RE = re.compile(
        r"^(?P<num>\d{1,3}(?:\.\d{1,3})*|[A-Z](?:\.\d{1,3})*)\s+(?P<title>\S.*)$"
    )

    @staticmethod
    def _strip_toc_leaders(text: str) -> str:
        """Remove dot-leader runs (text or separated dots) from a TOC fragment."""
        value = str(text or "")
        value = re.sub(r"(?:\s*\.){3,}\s*$", "", value)
        value = re.sub(r"\s*…{2,}\s*$", "", value)
        value = re.sub(r"(?:\s*·){3,}\s*$", "", value)
        return re.sub(r"[ \t]+", " ", value).strip()

    def _toc_page_blocks(
        self, page: pp.PageData, kept: Sequence[pp.Line], leading: float
    ) -> Optional[List[Block]]:
        """Return reconstructed TOC blocks, or None when the page is not a TOC."""
        rows: List[dict] = []
        # Group every fragment that shares a baseline into one visual row.  A
        # TOC row is "number | title + dot leaders | page number", and the three
        # fragments are separated by wide gaps (the page number sits at the right
        # margin), so merge_row_lines_with_members() cannot be used: it keeps
        # gap-separated fragments apart and the page number would become its own
        # row.  Group by baseline/overlap only.
        for line in sorted(kept, key=lambda item: (item.y0, item.x0)):
            text = line.text.strip()
            if not text or line.is_rotated:
                continue
            placed = False
            for row in rows:
                anchor = row["members"][0]
                min_height = min(anchor.height, line.height)
                if min_height <= 0:
                    continue
                overlap = min(anchor.y1, line.y1) - max(anchor.y0, line.y0)
                if overlap < 0.55 * min_height:
                    continue
                max_size = max(
                    anchor.metrics().base_size, line.metrics().base_size
                )
                if abs(anchor.baseline - line.baseline) > 0.9 * max(1.0, max_size):
                    continue
                row["members"].append(line)
                placed = True
                break
            if not placed:
                rows.append({"members": [line]})
        for row in rows:
            row["members"].sort(key=lambda line: (line.x0, line.y0))
            row["y"] = min(line.y0 for line in row["members"])
            row["x"] = min(line.x0 for line in row["members"])
        if len(rows) < 3:
            return None
        rows.sort(key=lambda row: (row["y"], row["x"]))
        page_width = float(page.width)
        page_count = int(self.source.get("page_count") or 0) or page.number

        heading_rows: List[Tuple[float, List[pp.Line]]] = []
        entry_rows: List[dict] = []
        for row in rows:
            y0, x0, members = row["y"], row["x"], row["members"]
            texts = [m.text.strip() for m in members]
            norm = re.sub(r"\s+", " ", " ".join(texts)).strip().lower()
            if norm in self._TOC_HEADING_TEXTS:
                heading_rows.append((y0, members))
                continue
            # Right-aligned page number: a bare 1-3 digit fragment in the right
            # half of the page/column, or (fallback) a trailing number after a
            # dot-leader run inside a single fragment.
            page_member: Optional[pp.Line] = None
            toc_page = ""
            for member in reversed(members):
                token = member.text.strip()
                if re.fullmatch(r"\d{1,3}", token) and member.x0 >= 0.40 * page_width:
                    page_member = member
                    toc_page = token
                    break
            rest = [m for m in members if m is not page_member]
            rest = [
                m for m in rest
                if self._strip_toc_leaders(m.text) or not self._TOC_LEADER_RE.search(m.text)
            ]
            head_text = " ".join(m.text.strip() for m in rest).strip()
            if not toc_page and len(rest) == 1:
                fused = re.match(
                    r"^(?P<head>.*?)(?P<dots>(?:\s*\.){3,}|\s*…{2,})\s*(?P<num>\d{1,3})$",
                    rest[0].text.strip(),
                )
                if fused is not None:
                    toc_page = fused.group("num")
                    head_text = fused.group("head").strip()
            if not toc_page:
                # A wrapped title continuation (no page number of its own) is
                # folded into the previous entry by the caller below.
                entry_rows.append(
                    {
                        "y": y0,
                        "x": x0,
                        "members": members,
                        "title": "",
                        "number": "",
                        "toc_page": "",
                    }
                )
                continue
            head = self._strip_toc_leaders(head_text)
            if not head:
                continue
            number = ""
            title = head
            fused_match = self._TOC_FUSED_RE.match(head)
            if fused_match is not None:
                number = fused_match.group("num")
                title = fused_match.group("title").strip()
            title = self._strip_toc_leaders(title)
            if not title or not any(char.isalpha() for char in title):
                continue
            # A printed TOC page number is a page of this PDF, never a column of
            # scores: two-column body pages and results tables otherwise look
            # like "entry + right-aligned number" rows (GPT-3 page 8 table,
            # DPO/CoT tables).
            try:
                printed_page = int(toc_page)
            except (TypeError, ValueError):
                continue
            if printed_page < 1 or printed_page > page_count:
                continue
            if len(title.split()) > 24:
                continue
            level = 1 + number.count(".") if number else 1
            level = max(1, min(level, 4))
            entry_rows.append(
                {
                    "y": y0,
                    "x": x0,
                    "members": members,
                    "title": title,
                    "number": number,
                    "toc_page": toc_page,
                    "level": level,
                }
            )

        entries = [row for row in entry_rows if row["toc_page"]]
        if not entries:
            return None
        # Fold wrapped continuations into the preceding entry.
        ordered_rows = sorted(entry_rows, key=lambda row: (row["y"], row["x"]))
        merged_entries: List[dict] = []
        for row in ordered_rows:
            if row["toc_page"]:
                merged_entries.append(row)
                continue
            if not merged_entries:
                continue
            previous = merged_entries[-1]
            if row["y"] - previous["y"] > max(2.4 * leading, 18.0):
                continue
            continuation = self._strip_toc_leaders(
                " ".join(m.text.strip() for m in row["members"])
            )
            if not continuation:
                continue
            previous["title"] = f"{previous['title']} {continuation}".strip()
            previous["members"] = previous["members"] + row["members"]
        entries = merged_entries

        has_contents_heading = bool(heading_rows)
        if not has_contents_heading and not (
            len(entries) >= 8 and page.number <= 3
        ):
            # A TOC page is announced by its "Contents"/"目录" heading.  Without
            # it only a very early front-matter page packed with entries may
            # stand in; body pages full of two-column tables/results must never
            # be reconstructed as a TOC.
            return None
        if len(entries) < 3:
            return None

        # Reading order: one column keeps the vertical order; a multi-column TOC
        # is read column by column.  Assign rows to the detected columns by the
        # x-position of their title fragment.
        layout = pp.detect_columns(list(kept), page_width)
        if layout.is_multi:
            columns = layout.columns

            def column_of(row: dict) -> int:
                center = (row["x"] + max(m.x1 for m in row["members"])) / 2.0
                best = (0, -1.0)
                for index, (c0, c1) in enumerate(columns):
                    overlap = min(center, c1) - max(center, c0)
                    if overlap > best[1]:
                        best = (index, overlap)
                return best[0]

            entries.sort(key=lambda row: (column_of(row), row["y"], row["x"]))
        else:
            entries.sort(key=lambda row: (row["y"], row["x"]))

        blocks: List[Block] = []
        for y0, members in sorted(heading_rows, key=lambda item: item[0]):
            text = re.sub(
                r"\s+", " ", " ".join(m.text.strip() for m in members)
            ).strip()
            if not text:
                continue
            block = Block(
                kind="heading", page=page.number, bbox=union_bbox_lines(members), text=text
            )
            block.level = 1
            block.lines = list(members)
            blocks.append(block)
        for row in entries:
            block = Block(
                kind="toc_entry",
                page=page.number,
                bbox=union_bbox_lines(row["members"]),
                text=row["title"],
            )
            block.number = str(row["number"] or "")
            block.level = int(row.get("level") or 1)
            block.toc_page = str(row["toc_page"] or "")
            block.lines = list(row["members"])
            blocks.append(block)
        self.toc_pages += 1
        self.warnings.append(
            f"page {page.number}: reconstructed table of contents "
            f"({len(entries)} entries)"
        )
        return blocks

    def process_page(self, page: pp.PageData, doc) -> List[Block]:
        body_size, leading = pp.estimate_body_stats(page.lines)
        # PT-06 style pass reuses the per-page estimates + column layout that
        # reading-order detection already computed (no extra geometric pass).
        self.page_body_stats[page.number] = (float(body_size), float(leading))
        self.page_widths[page.number] = float(page.width)
        removed: set = set()
        edge_other: List[pp.Line] = []

        # --- running headers / footers / page numbers / rotated stamps ----
        # classify merged visual rows so page numbers are not split off headings
        for merged, members in pp.merge_row_lines_with_members(page.lines):
            member_ids = {id(member) for member in members}
            if merged.is_rotated:
                removed.update(member_ids)
                self.rotated += len(members)
                continue
            if page.in_edge(merged, 0.12):
                norm = merged.norm_text
                if pp.page_number_like(merged.text):
                    removed.update(member_ids)
                    self.pagenums_removed += 1
                    continue
                if norm in self.repeated:
                    removed.update(member_ids)
                    self.headers_removed += 1
                    continue
                if (
                    page.in_bottom_edge(merged, 0.08)
                    and page.block_text_len.get(merged.block_no, 0) < 120
                    and self._block_line_count(page, merged.block_no) <= 2
                ):
                    removed.update(member_ids)
                    edge_other.append(merged)
                    continue
        kept = [line for line in page.lines if id(line) not in removed and not line.is_rotated]
        if not kept and (page.images or page.drawings):
            self.warnings.append(f"page {page.number}: no extractable text (scanned page?)")

        # --- table-of-contents pages --------------------------------------
        # The TOC is reconstructed before the generic flow grouper: its rows are
        # "number title ... page" grids whose fragments must stay per-entry and
        # whose right-aligned page numbers must not become stray paragraphs.
        toc_blocks = self._toc_page_blocks(page, kept, leading)
        if toc_blocks is not None:
            return toc_blocks

        # --- captions ------------------------------------------------------
        captions = fl.find_captions(page, leading)
        caption_ids = {id(line) for cap in captions for line in cap.lines}
        kept = [line for line in kept if id(line) not in caption_ids]

        # --- tables detected by PyMuPDF -----------------------------------
        table_cands = fl.find_detected_tables(doc, page.number - 1, page)
        table_caps = [cap for cap in captions if cap.kind == "table"]
        used_table_caps: set = set()
        for cand in table_cands:
            best = None
            for cap in table_caps:
                if id(cap) in used_table_caps:
                    continue
                if fl.horizontal_overlap(cand.bbox, cap.bbox) <= 0:
                    continue
                dist = fl.caption_distance(cand.bbox, cap)
                if dist <= 160 and (best is None or dist < best[0]):
                    best = (dist, cap)
            if best is not None:
                cand.caption = best[1]
                used_table_caps.add(id(best[1]))
        if len(table_caps) == 1:
            for cand in table_cands:
                if cand.caption is None:
                    cand.caption = table_caps[0]
                    used_table_caps.add(id(table_caps[0]))

        # --- fallback reconstruction for missed tables --------------------
        for cap in table_caps:
            if id(cap) in used_table_caps:
                continue
            fb = fl.build_heuristic_table(
                cap, page, kept, [cand.bbox for cand in table_cands], leading
            )
            if fb is None:
                continue
            fb.caption = cap
            used_table_caps.add(id(cap))
            # The heuristic grid can miss wide header/notes columns; the printed
            # horizontal rules give the real crop width (original crop only).
            fb.bbox = fl.widen_table_crop_with_rules(fb.bbox, page.drawings)
            table_cands.append(fb)
            self.warnings.append(
                f"page {page.number}: table {cap.number or '?'} reconstructed heuristically "
                f"(page.find_tables() missed it)"
            )
            if fb.kind == "caption_only":
                self.warnings.append(
                    f"page {page.number}: table {cap.number or '?'} kept as image only "
                    f"(rows could not be recovered)"
                )

        # --- figures -------------------------------------------------------
        table_rects = [cand.bbox for cand in table_cands]
        fig_cands = fl.find_figure_candidates(page, table_rects, body_size)
        fig_caps = [cap for cap in captions if cap.kind == "figure"]
        triples = []
        for cand in fig_cands:
            for cap in fig_caps:
                if fl.horizontal_overlap(cand.bbox, cap.bbox) <= 0:
                    continue
                dist = fl.caption_distance(cand.bbox, cap)
                if dist <= 200:
                    triples.append((dist, cand, cap))
        triples.sort(key=lambda item: item[0])
        for _dist, cand, cap in triples:
            if cand.caption is not None:
                continue
            if any(other.caption is cap for other in fig_cands if other.caption is not None):
                continue
            cand.caption = cap
        if len(fig_caps) == 1:
            for cand in fig_cands:
                if cand.caption is None:
                    cand.caption = fig_caps[0]
        elif fig_cands and not fig_caps:
            self.warnings.append(f"page {page.number}: figure crop(s) without caption")

        # --- caption-anchored vector figures ------------------------------
        # A Typst state diagram is drawn as many small vector paths, so no
        # drawings cluster is large enough for find_figure_candidates and the
        # figure image was lost while its caption stayed (real paper's Figure 1:
        # page with "Figure 1 | The component lifecycle").  When a figure caption
        # has artwork above it, crop that artwork region as the figure asset
        # (never rebuilt: the original vector drawing is rasterised 1:1).
        if not fig_cands and fig_caps and page.drawings:
            for cap in fig_caps:
                region = fl.figure_region_above_caption(page, cap)
                if region is None:
                    continue
                cand = fl.FigureCandidate(
                    bbox=region, source="caption_artwork", n_parts=0
                )
                cand.caption = cap
                fig_cands.append(cand)
                self.warnings.append(
                    f"page {page.number}: figure {cap.number or '?'} cropped from the "
                    "vector artwork above its caption (no raster image in the PDF)"
                )

        def is_heading(line: pp.Line) -> bool:
            return self.heading_info(line, body_size) is not None

        for cand in fig_cands:
            if cand.source == "caption_artwork":
                # The drawing union already bounds the schematic; expanding over
                # nearby labels would swallow a body-text line above the figure.
                continue
            cand.bbox = fl.expand_figure_with_labels(
                cand.bbox, page.lines, body_size, caption_ids, is_heading
            )

        # --- remove text lines swallowed by figures/tables ----------------
        float_rects = [cand.bbox for cand in fig_cands] + table_rects
        for line in kept:
            if id(line) in caption_ids:
                continue
            if EQNUM_RE.match(line.text.strip()):
                # A standalone "(N)" is a right-aligned label for a display
                # equation, never part of a figure's artwork.  A wide figure
                # bounding box can cover the label of the neighbouring column
                # (neural_ode Fig. 1 covers Eq. (1)'s label); dropping it would
                # lose the equation number.
                continue
            if any(self._line_in_rect(line, rect) for rect in float_rects):
                removed.add(id(line))
        kept = [line for line in kept if id(line) not in removed]

        # --- verbatim footnotes / code blocks (never translated) ----------
        footnote_lines: List[pp.Line] = []
        mono_lines: List[pp.Line] = []
        for line in kept:
            if not line.text.strip():
                continue
            if not self._is_mono_line(line):
                continue
            metrics = line.metrics()
            if metrics.base_size >= 9.5:
                mono_lines.append(line)
            elif line.y0 > 0.80 * page.height and metrics.base_size < 9.3:
                footnote_lines.append(line)
        code_groups = self._mono_runs(mono_lines, leading)
        # A monospace line is only a code block when the run actually looks like
        # code; reference URLs (\texttt) and prompt-template prose are not code.
        code_blocks: List[Tuple[List[dict], Block]] = []
        filtered_groups: List[List[dict]] = []
        for group in code_groups:
            block = self._code_block(page, group)
            if not self._looks_like_code(block.text):
                continue
            filtered_groups.append(group)
            code_blocks.append((group, block))
        code_groups = filtered_groups
        consumed = {id(line) for line in footnote_lines}
        for group in code_groups:
            for row in group:
                consumed.update(id(member) for member in row["members"])
        if consumed:
            kept = [line for line in kept if id(line) not in consumed]
        footnote_blocks: List[Block] = []
        if footnote_lines:
            footnote_block = self._footnote_block(page, footnote_lines)
            if footnote_block is not None:
                footnote_blocks.append(footnote_block)

        # --- page 1 front matter ------------------------------------------
        special_items: List[Tuple[Tuple[float, float, float], Block]] = []
        if page.number == 1:
            kept, special_items = self.handle_first_page(page, kept, body_size, leading)

        # --- reading order -------------------------------------------------
        layout = pp.detect_columns(kept, page.width)
        self.page_layouts[page.number] = layout
        self.page_kept_lines[page.number] = list(kept)
        flows = pp.reading_flows(kept, layout)
        items: List[Tuple[Tuple[float, float, float], Block]] = []
        for flow_idx, flow in enumerate(flows):
            if not flow:
                continue
            for block, y_key, x_key in self.process_flow(
                flow, page, body_size, leading, float_rects
            ):
                items.append(((flow_idx + 1.0, y_key, x_key), block))
        for _group, block in code_blocks:
            flow_key = self._flow_key_for_rect(block.bbox, layout, flows, page.height)
            items.append(((flow_key, block.bbox[1], block.bbox[0]), block))
        items.extend(special_items)

        # --- caption blocks -------------------------------------------------
        caption_blocks: Dict[int, Block] = {}
        for cap in captions:
            block = Block(kind="caption", page=page.number, bbox=cap.bbox, text=cap.text)
            block.lines = list(cap.lines)  # PT-06 style source (never serialised)
            caption_blocks[id(cap)] = block
            flow_key = self._flow_key_for_rect(cap.bbox, layout, flows, page.height)
            items.append(((flow_key, cap.y0, cap.bbox[0]), block))

        # --- figure blocks --------------------------------------------------
        for cand in fig_cands:
            fig_dict = {
                "image": "",
                "width": 0,
                "height": 0,
                "caption": cand.caption.text if cand.caption else "",
                "caption_block_id": "",
                "rotation": int(page.rotation),
                "orientation": "",
                "dpi": 300,
                "clipped": False,
                "upright": True,
            }
            block = Block(
                kind="figure",
                page=page.number,
                bbox=cand.bbox,
                figure=fig_dict,
                crop={"kind": "fig", "rect": cand.bbox},
            )
            if cand.caption is not None:
                block.caption_ref = caption_blocks.get(id(cand.caption))
            y_key = min(cand.bbox[1], cand.caption.y0) if cand.caption else cand.bbox[1]
            flow_key = self._flow_key_for_rect(cand.bbox, layout, flows, page.height)
            items.append(((flow_key, y_key, cand.bbox[0]), block))
            self.figures += 1

        # --- table blocks ---------------------------------------------------
        for cand in table_cands:
            table_dict = {
                "image": "",
                "width": 0,
                "height": 0,
                "html": cand.html or fl.rows_to_html(cand.rows),
                "rows": cand.rows,
                "caption": cand.caption.text if cand.caption else "",
                "caption_block_id": "",
                "rotation": int(page.rotation),
                "orientation": "",
                "dpi": 300,
                "clipped": False,
                "upright": True,
            }
            block = Block(
                kind="table",
                page=page.number,
                bbox=cand.bbox,
                table=table_dict,
                crop={"kind": "tab", "rect": cand.bbox},
            )
            if cand.caption is not None:
                block.caption_ref = caption_blocks.get(id(cand.caption))
            y_key = min(cand.bbox[1], cand.caption.y0) if cand.caption else cand.bbox[1]
            flow_key = self._flow_key_for_rect(cand.bbox, layout, flows, page.height)
            items.append(((flow_key, y_key, cand.bbox[0]), block))
            self.tables += 1
            if cand.kind == "detected":
                pass
            else:
                for line in page.lines:
                    if id(line) in caption_ids:
                        continue
                    if self._line_in_rect(line, cand.bbox):
                        removed.add(id(line))

        # --- isolated footer-like lines ------------------------------------
        for group in self._group_lines_by_gap(edge_other, leading):
            text = join_rendered(self._render_lines(group))
            bbox = union_bbox_lines(group)
            block = Block(kind="other", page=page.number, bbox=bbox, text=text)
            block.lines = list(group)  # PT-06 style source
            flow_key = self._flow_key_for_rect(bbox, layout, flows, page.height)
            items.append(((flow_key, bbox[1], bbox[0]), block))

        items.sort(key=lambda item: item[0])
        blocks = [block for _key, block in items]
        blocks = self._merge_name_list_blocks(blocks, leading)
        blocks.extend(footnote_blocks)
        return blocks

    MONO_FONT_HINTS = (
        "SFTT", "COURIER", "CMTT", "MONO", "CONSOLAS", "MENLO", "CONSOLA",
    )

    def _is_mono_line(self, line: pp.Line) -> bool:
        total = 0
        mono = 0
        for span in line.spans:
            text = span.text
            if not text:
                continue
            total += len(text)
            name = span.font.upper()
            if any(hint in name for hint in self.MONO_FONT_HINTS):
                mono += len(text)
        # References set only their URL in \texttt; requiring the monospace
        # characters to dominate the line keeps references out of code blocks.
        return total > 0 and mono / total >= 0.6

    def _mono_runs(
        self, lines: Sequence[pp.Line], leading: float
    ) -> List[List[dict]]:
        # One source row can arrive as several PyMuPDF "lines" (font switches
        # inside a code line). Group them into rows first, tracking the original
        # Line objects so callers can remove exactly those lines from the page
        # flow; then group vertically adjacent rows into code runs.
        ordered = sorted(lines, key=lambda l: (l.y0, l.x0))
        rows: List[dict] = []
        for line in ordered:
            if rows:
                row = rows[-1]
                overlap = min(row["y1"], line.y1) - max(row["y0"], line.y0)
                base = min(max(0.0, row["y1"] - row["y0"]), max(0.0, line.y1 - line.y0))
                if overlap > 0.45 * max(1.0, base):
                    row["members"].append(line)
                    row["y0"] = min(row["y0"], line.y0)
                    row["y1"] = max(row["y1"], line.y1)
                    row["x0"] = min(row["x0"], line.x0)
                    row["x1"] = max(row["x1"], line.x1)
                    continue
            rows.append(
                {
                    "y0": line.y0,
                    "y1": line.y1,
                    "x0": line.x0,
                    "x1": line.x1,
                    "members": [line],
                }
            )
        runs: List[List[dict]] = []
        for row in rows:
            if runs:
                prev = runs[-1][-1]
                gap = row["y0"] - prev["y1"]
                run_x0 = min(member["x0"] for member in runs[-1])
                if gap <= max(1.8 * leading, 16.0) and abs(row["x0"] - run_x0) < 45.0:
                    runs[-1].append(row)
                    continue
            runs.append([row])
        return [run for run in runs if len(run) >= 2]

    CODE_MARKER_RE = re.compile(
        r'(?m)^\s*(?:def|class|import|from|return|if|elif|else|for|while|with|try|except|print|assert)\b'
        r'|"""|\'\'\'|^\s*[#@]'
    )

    def _looks_like_code(self, text: str) -> bool:
        """True only for real verbatim code (not monospace refs/prompt prose)."""
        return bool(self.CODE_MARKER_RE.search(text or ""))

    def _code_block(self, page: pp.PageData, rows: Sequence[dict]) -> Block:
        ordered = sorted(rows, key=lambda r: (r["y0"], r["x0"]))
        base_x = min(row["x0"] for row in ordered)
        rendered: List[str] = []
        for row in ordered:
            indent = " " * (int(round(max(0.0, row["x0"] - base_x) / 10.0)) * 2)
            pieces = [
                span.text.strip()
                for member in sorted(row["members"], key=lambda l: l.x0)
                for span in member.spans
                if span.text.strip()
            ]
            rendered.append(indent + " ".join(pieces))
        text = "\n".join(rendered)
        language = "python" if re.search(r"\b(?:def|import|return|class)\b", text) else "code"
        bbox = (
            min(row["x0"] for row in ordered),
            min(row["y0"] for row in ordered),
            max(row["x1"] for row in ordered),
            max(row["y1"] for row in ordered),
        )
        block = Block(kind="code", page=page.number, bbox=bbox, text=text)
        block.code_lang = language
        block.lines = [member for row in ordered for member in row["members"]]
        return block

    def _footnote_block(
        self, page: pp.PageData, lines: Sequence[pp.Line]
    ) -> Optional[Block]:
        ordered = sorted(lines, key=lambda l: (l.y0, l.x0))
        entries = [
            re.sub(r"[ \t]+", " ", line.text.strip())
            for line in ordered
            if line.text.strip()
        ]
        if not entries:
            return None
        block = Block(
            kind="footnote",
            page=page.number,
            bbox=union_bbox_lines(ordered),
            text="\n".join(entries),
        )
        block.lines = list(ordered)
        return block

    INLINE_PURE_RE = re.compile(r"^(?:\\\(.*?\\\)\s*)+$", re.S)
    INLINE_OPEN_RE = re.compile(r"\\\(")
    INLINE_CLOSE_RE = re.compile(r"\\\)")

    def _inline_counts(self, text: str) -> Tuple[int, int]:
        return len(self.INLINE_OPEN_RE.findall(text)), len(self.INLINE_CLOSE_RE.findall(text))

    def post_process_inline_fragments(self) -> None:
        r"""Splice orphan inline-math fragments back into their paragraph.

        PyMuPDF exports a fraction numerator rendered above the baseline as its
        own tiny line/block; without this pass the page break shows an isolated
        ``\(\pi(y|x)\)`` line and the sentence is split.  Pure-inline
        fragments are deduplicated against an overlapping neighbour or merged
        into it; paragraphs whose ``\(``/``\)`` count does not balance are
        joined with the following text block and closed.
        """
        blocks = list(self.blocks)

        def normalise_math(text: str) -> str:
            return re.sub(r"[\s{}]", "", text.replace("\\(", "").replace("\\)", ""))

        # Continuation paragraphs split by a line/page break: the previous block
        # ends with an inline formula (or '='/'(', open maths) and the next one
        # starts with more maths or a lowercase continuation word. Merge them so
        # the source sentence is not presented as two fragments.
        terminal = "。！？!?.;:：；;"
        merged_continuations = True
        guard_continuations = 0
        while merged_continuations and guard_continuations < 40:
            merged_continuations = False
            guard_continuations += 1
            for index in range(len(blocks) - 1):
                left = blocks[index]
                right = blocks[index + 1]
                if left.kind != "paragraph" or right.kind != "paragraph":
                    continue
                if right.page not in (left.page, left.page + 1):
                    continue
                left_text = (left.text or "").rstrip()
                right_text = (right.text or "").strip()
                if not left_text or not right_text:
                    continue
                starts_math = right_text.startswith("\\(")
                starts_lower = right_text[:1].islower()
                ends_math = left_text.endswith("\\)")
                ends_open = left_text.endswith(("=", "(", "+", "-", "~"))
                if not ((ends_math or ends_open) and (starts_math or starts_lower)):
                    continue
                if left_text[-1] in terminal:
                    continue
                left.text = left_text + " " + right_text
                left.bbox = union_rect([left.bbox, right.bbox])
                left.lines = list(left.lines or []) + list(right.lines or [])
                blocks.pop(index + 1)
                merged_continuations = True
                break

        changed = True
        guard = 0
        while changed and guard < 60:
            changed = False
            guard += 1
            for index, block in enumerate(blocks):
                if block.kind != "paragraph":
                    continue
                stripped = (block.text or "").strip()
                if not stripped or not self.INLINE_PURE_RE.match(stripped):
                    continue
                neighbour_index: Optional[int] = None
                for j in range(index - 1, -1, -1):
                    cand = blocks[j]
                    if cand.kind != "paragraph":
                        continue
                    if cand.page != block.page:
                        break
                    if min(cand.bbox[3], block.bbox[3]) - max(cand.bbox[1], block.bbox[1]) >= -1.0:
                        neighbour_index = j
                    break
                if neighbour_index is None:
                    for j in range(index + 1, len(blocks)):
                        cand = blocks[j]
                        if cand.kind != "paragraph":
                            continue
                        if cand.page != block.page:
                            break
                        if min(cand.bbox[3], block.bbox[3]) - max(cand.bbox[1], block.bbox[1]) >= -1.0:
                            neighbour_index = j
                        break
                if neighbour_index is None:
                    continue
                target = blocks[neighbour_index]
                fragment_inner = normalise_math(stripped)
                if fragment_inner and fragment_inner in normalise_math(target.text or ""):
                    blocks.pop(index)
                else:
                    insert_before = block.bbox[0] < min(target.bbox[0], target.bbox[2])
                    joined = (stripped + " " + (target.text or "")) if insert_before else (
                        (target.text or "") + " " + stripped
                    )
                    target.text = joined.strip()
                    target.bbox = union_bbox_lines(
                        list(target.lines or []) + list(block.lines or [])
                    ) if (target.lines or block.lines) else union_rect([target.bbox, block.bbox])
                    target.lines = list(target.lines or []) + list(block.lines or [])
                    blocks.pop(index)
                changed = True
                break
            if changed:
                continue
            for index, block in enumerate(blocks):
                if block.kind not in ("paragraph", "other", "caption", "heading", "abstract"):
                    continue
                opens, closes = self._inline_counts(block.text or "")
                if opens == closes:
                    continue
                merged = False
                for j in range(index + 1, len(blocks)):
                    nxt = blocks[j]
                    if nxt.kind not in ("paragraph", "other", "heading", "caption", "abstract"):
                        continue
                    block.text = ((block.text or "") + " " + (nxt.text or "")).strip()
                    block.bbox = union_rect([block.bbox, nxt.bbox])
                    block.lines = list(block.lines or []) + list(nxt.lines or [])
                    blocks.pop(j)
                    merged = True
                    break
                opens, closes = self._inline_counts(block.text or "")
                if opens > closes:
                    block.text = (block.text or "") + " " + "\\)" * (opens - closes)
                elif closes > opens:
                    block.text = "\\(" * (closes - opens) + " " + (block.text or "")
                if not merged and block.page is not None:
                    pass
                changed = True
                break
        self.blocks = blocks

    NAME_ROW_RE = re.compile(r"^\d{1,2}\.\s+[A-Z]")

    def _merge_name_list_blocks(
        self, blocks: Sequence[Block], leading: float
    ) -> List[Block]:
        """Join a grid of short "N. Name" cells into one list paragraph.

        A name grid (e.g. the volunteer list on the human-study page) is laid
        out row-wise, so ``merge_row_lines`` can only join the cells that happen
        to be close enough; without this pass the list becomes dozens of tiny
        paragraphs.
        """
        merged: List[Block] = []
        for block in blocks:
            if (
                merged
                and block.kind == "paragraph"
                and merged[-1].kind == "paragraph"
                and block.page == merged[-1].page
                and len(block.text) < 140
                and len(merged[-1].text) < 600
                and self.NAME_ROW_RE.match(block.text)
                and self.NAME_ROW_RE.match(merged[-1].text)
                and block.bbox[1] - merged[-1].bbox[3] <= max(2.0, 0.6 * leading)
                and not block.text.endswith((".", ";"))
            ):
                previous = merged[-1]
                previous.text = join_rendered([previous.text, block.text])
                previous.bbox = union_rect([previous.bbox, block.bbox])
                previous.lines = list(previous.lines) + list(block.lines)
                continue
            merged.append(block)
        return merged

    # -- flow classification -------------------------------------------------

    def _flow_key_for_rect(self, rect, layout: pp.ColumnLayout, flows, page_height: float) -> float:
        if not layout.is_multi:
            return 1.0
        gap = layout.gap
        if gap is not None and rect[0] < gap[0] - 2 and rect[2] > gap[1] + 2:
            flow_top = page_height
            for flow in flows:
                if flow:
                    flow_top = min(flow_top, flow[0].y0)
            if rect[1] < flow_top:
                return 0.0
            return float(len(flows) + 1)
        best_idx = 0
        best_overlap = -1.0
        for idx, (c0, c1) in enumerate(layout.columns):
            overlap = min(rect[2], c1) - max(rect[0], c0)
            if overlap > best_overlap:
                best_overlap = overlap
                best_idx = idx
        return float(best_idx + 1)

    def _render_lines(self, lines: Sequence[pp.Line]) -> List[str]:
        rendered: List[str] = []
        for line in lines:
            result = mc.render_inline(mc.pieces_from_spans(line.spans))
            self.unknown_math += result.unknown
            for issue in result.issues:
                self.inline_issues.append(issue)
            rendered.append(result.text)
        return rendered

    def _can_merge(
        self,
        prev: pp.Line,
        line: pp.Line,
        leading: float,
        body_size: float,
        float_rects: Sequence,
        flow_left: float,
    ) -> bool:
        gap = line.y0 - prev.y1
        if gap > 0.42 * leading:
            return False
        if gap < -0.6 * leading:
            return False
        prev_size = prev.metrics().base_size
        line_size = line.metrics().base_size
        if abs(prev_size - line_size) > 0.20 * body_size:
            return False
        if line.x0 - flow_left > 0.85 * body_size and prev.x0 - flow_left < 0.5 * body_size:
            return False
        for rect in float_rects:
            if rect[1] < line.y0 + 1.0 and rect[3] > prev.y1 - 1.0:
                # A figure/table only interrupts text it actually covers: a
                # side-by-side screenshot (mixed text+image page) must not split
                # the text column into one paragraph per line.
                overlap = min(line.x1, rect[2]) - max(line.x0, rect[0])
                width = min(max(1.0, line.x1 - line.x0), max(1.0, rect[2] - rect[0]))
                if overlap > 0.5 * width:
                    return False
        return True

    def _line_is_small_caps_section_heading(
        self, line: pp.Line, body_size: float
    ) -> bool:
        """A numbered section heading set in small caps (not bold, not bigger).

        Nimbus/Times papers often set headings as "3.1 CONSTRUCTING p_t, u_t
        FROM ...": a full-size initial capital followed by small-cap letters.
        ``heading_info`` used to require bold or a larger font, so these lines
        fell through to the display-maths detector — whose script-size heuristic
        saw the small caps as maths — and became equations (flow_matching
        b0032/b0068 were repaired into \\text{...} headings, never formulas).
        """
        text = line.text.strip()
        if HEADING_NUM_RE.match(text) is None:
            return False
        if len(text) > 130:
            return False
        if re.search(r"[=<>≤≥≈≠]", text):
            return False
        visible = [ch for ch in text if not ch.isspace()]
        if not visible:
            return False
        letters = sum(1 for ch in visible if ch.isalpha())
        if letters / len(visible) < 0.75:
            return False
        words = re.findall(r"[A-Za-z]{2,}", text)
        if len(words) < 3:
            return False
        if sum(1 for word in words if word[0].isupper()) < 2:
            return False
        metrics = line.metrics()
        return metrics.base_size <= 1.02 * body_size

    def heading_info(self, line: pp.Line, body_size: float) -> Optional[dict]:
        text = line.text.strip()
        if not text or len(text) > 130:
            return None
        metrics = line.metrics()
        if metrics.total_chars < 2:
            return None
        bold = metrics.bold_ratio >= 0.6
        size_big = metrics.base_size >= body_size * 1.10
        small_caps_heading = self._line_is_small_caps_section_heading(line, body_size)
        if not (bold or size_big or small_caps_heading):
            return None
        words = len(text.split())
        if text.endswith((".", ";", ",")) and words > 4:
            return None
        num_match = HEADING_NUM_RE.match(text)
        if num_match is not None and (bold or size_big or small_caps_heading):
            number = num_match.group("num")
            title = num_match.group("title").strip()
            if not title:
                return None
            # Numbered headings may be long ("A.1 Deriving the Optimum of the
            # KL-Constrained Reward Maximization Objective"); the bold+numbered
            # shape is a strong enough signal to relax the word cap.
            if len(title.split()) > 14:
                return None
            return {"text": title, "number": number, "level": number.count(".") + 1}
        word_match = HEADING_WORD_RE.match(text)
        if word_match is not None:
            return {"text": text, "number": "", "level": 1}
        if bold and words <= 9 and not text.endswith((".", ";", ",")):
            level = 1 if metrics.base_size >= body_size * 1.10 else 2
            return {"text": text, "number": "", "level": level}
        return None

    def _prose_words(self, text: str) -> List[str]:
        """English words that signal prose rather than formula content.

        Formula lines legitimately contain math function names, sub/superscript
        labels that concatenate into pseudo-words (``π_refr``) and one-letter
        variables, so only common English stopwords count as prose evidence.
        """
        tokens = re.findall(r"[A-Za-z]{2,}", text or "")
        prose: List[str] = []
        for token in tokens:
            low = token.lower()
            if low in MATH_WORD_WHITELIST:
                continue
            if token.isupper():
                continue  # acronyms such as PPO / DPO / KL
            if low in PROSE_STOPWORDS:
                prose.append(token)
        return prose

    def _line_math_profile(self, line: pp.Line) -> List[float]:
        metrics = line.metrics()
        total = max(1, metrics.total_chars)
        return [metrics.math_font_chars / total, metrics.math_chars / total]

    def _line_math_glyph_evidence(self, line: pp.Line, body_size: float) -> bool:
        """Structural maths evidence that does not depend on the font name.

        Computer Modern roman/bold are text faces, and many LaTeX papers set
        function names, digits and parentheses of display formulas in them, so a
        low math-font ratio is not proof that a line is prose.  A line is still
        a display-equation seed when it carries at least two real maths glyphs
        plus structure (a relation/operator or a script-sized run).
        """
        text = line.text
        math_font_chars = sum(
            len(span.text.strip())
            for span in line.spans
            if span.text.strip() and mc.is_math_font(span.font)
        )
        # MATH_CHARS cover symbols/Greek, but a formula may be written with ASCII
        # letters only (MultiHead(Q, K, V) = Concat(...)); real CMMI/CMSY/CMEX
        # spans are then the only font-level evidence.  CMR/CMBX text faces are
        # no longer classified as math fonts, so this cannot turn plain prose
        # into a display equation on its own.
        if mc.math_glyph_count(text) < 2 and math_font_chars < 2:
            return False
        if mc.has_structure_char(text):
            return True
        metrics = line.metrics()
        base = metrics.base_size or body_size
        for span in line.spans:
            if not span.text.strip() or span.size >= 0.82 * base:
                continue
            if mc.is_small_caps_text(span.text, span.font, span.size, base):
                # Small caps are text, not a sub/superscript run.
                continue
            return True  # sub/superscript run => formula
        return False

    def _line_prose_likeness(self, text: str) -> int:
        """Long *prose* words (not maths functions / identifiers) in a line.

        CamelCase identifiers ("MultiHead", "LayerNorm", "Concat") and function
        names followed by "(" are formula vocabulary, not prose: counting them
        demoted real ASCII-only display equations (Attention's MultiHead line)
        to paragraphs.  Only lowercase-initial words count as prose evidence.
        """
        return sum(
            1
            for word in re.findall(r"(?<![A-Za-z])[A-Za-z]{6,}(?![A-Za-z])", text or "")
            if word[0].islower()
            and word.lower() not in MATH_WORD_WHITELIST
            and not re.match(r"\s*\(", (text or "")[text.find(word) + len(word):])
        )

    def _looks_like_code_line(self, text: str) -> bool:
        """True for an algorithm/code-listing line that is not a display formula.

        Typst "algorithm" listings and inline code excerpts mix inline-code
        tokens with maths variables ("store ← cache[@@slot][key]",
        "function apply_patch(item, q)").  Once the Unicode maths letters
        are recognized these lines carry enough maths evidence to seed a display
        equation, which would render a code line as a centred formula.
        """
        value = text.strip()
        if not value or len(value) > 200:
            return False
        if "@@" in value:
            return True
        if re.search(r"\w\.\w+\s*[\[(]", value):
            return True  # member access/call: entry.ctx[...], fiber.dispose(...)
        listed = re.search(
            r"\b(?:function|return|delete|yield|await|async|class|def|import|"
            r"export|const|var|while|for|switch)\b",
            value,
        )
        assignment = re.search(r"(?:←|:=|=)\s*[A-Za-z_@\[({]", value)
        if listed and assignment:
            return True
        # Dotted identifier plus an assignment/annotation arrow ("fiber.ctx ←
        # ...", "entry.ctx[...] ← ...") is code/algorithm syntax, not a formula.
        if assignment and re.search(r"\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w+)+\b", value):
            return True
        return False

    def _line_is_display_math(
        self, line: pp.Line, body_size: float, flow_left: float, flow_right: float
    ) -> bool:
        text = line.text.strip()
        if not text or CJK_RE.search(text):
            return False
        if self._looks_like_code_line(text):
            return False
        if line.height < 0.55 * body_size:
            return False
        if line.width < 4.0 * body_size:
            return False
        metrics = line.metrics()
        if metrics.total_chars < 2 or metrics.math_chars < 2:
            return False
        font_ratio, char_ratio = self._line_math_profile(line)
        weak_math_evidence = False
        if font_ratio < 0.55:
            # A TeX display formula can be dominated by upright text-face glyphs
            # ("log p(T |S)", digits, parentheses) while its variables/symbols
            # come from CMMI/CMSY/CMEX.  A real maths-font share plus structure
            # is enough; otherwise fall back to math-glyph evidence.
            symbol_font_share = metrics.math_font_chars >= 2 and font_ratio >= 0.30
            if not symbol_font_share and not self._line_math_glyph_evidence(line, body_size):
                return False
            weak_math_evidence = True
        if self._prose_words(text):
            return False
        width = max(1.0, flow_right - flow_left)
        centered = abs(line.center_x - (flow_left + flow_right) / 2.0) <= 0.10 * width
        if weak_math_evidence and char_ratio < 0.40 and self._line_prose_likeness(text) >= 2:
            # A sentence that merely contains an inline display fragment
            # ("... probability density function, i.e., ∫ p_t(x)dx = 1, and a
            # time-dependent vector field") is prose: weak maths-font evidence
            # plus several lowercase English words must not seed an equation.
            return False
        if weak_math_evidence:
            formula_structure = (
                any(ch in RELATION_CHARS for ch in text)
                and mc.math_glyph_count(text) >= 2
            )
            if not formula_structure:
                # Without a relation between maths glyphs the evidence is weak:
                # a line that fills the column, or that reads like a sentence,
                # is prose even when "centered" and dotted with maths glyphs
                # (kto: "et al., 2023) and Llama-{7B, 13B, 30B} ...").
                span_ratio = line.width / width
                if span_ratio >= 0.92 or self._line_prose_likeness(text) >= 2:
                    return False
                if not centered:
                    # Justified prose paragraphs are indented too, so a merely
                    # indented line is not enough evidence.
                    return False
        indented = line.x0 - flow_left > 0.02 * width
        return centered or indented

    def _line_is_math_fragment(self, line: pp.Line, body_size: float) -> bool:
        text = line.text.strip()
        if not text or CJK_RE.search(text):
            return False
        if self._looks_like_code_line(text):
            return False
        if len(text) > 200:
            return False
        metrics = line.metrics()
        if metrics.total_chars < 1:
            return False
        if metrics.base_size < 0.55 * body_size:
            return False
        font_ratio, char_ratio = self._line_math_profile(line)
        if (
            font_ratio < 0.40
            and char_ratio < 0.40
            and not self._line_math_glyph_evidence(line, body_size)
        ):
            return False
        return not self._prose_words(text)

    def _line_is_numeric_fragment(self, line: pp.Line, body_size: float) -> bool:
        """A bare numeric row that is part of a display formula.

        Stacked fractions set their numerator/denominator on rows of their own
        ("1", "255", "1 2 2") and TeX typesets those digits in CMR, which is a
        *text* face after the CMR/CMBX reclassification.  Such a row has no
        math-font evidence at all, so it stopped being a candidate and
        ``build_display_equation`` collapsed the fraction without it: DPO
        Eq. 6 lost the ``1/(1+exp(...))`` numerator and GAN Eq. 5 lost both
        ``/2`` denominators (deterministic LaTeX mathematically wrong, hidden
        only when the model-repair stage happened to rewrite the equation).

        These rows are never seeds, so they can only join an already-seeded
        display component they are geometrically connected to.
        """
        text = line.text.strip()
        if not text or len(text) > 8 or CJK_RE.search(text):
            return False
        if not NUMERIC_FRAGMENT_RE.match(text):
            return False
        if line.metrics().base_size < 0.55 * body_size:
            return False
        return True

    def _line_is_numbered_display_math(
        self,
        line: pp.Line,
        anchors: Sequence[pp.Line],
        body_size: float,
        has_trailing_number: bool = False,
    ) -> bool:
        """A formula line that carries a right-margin ``(N)`` label.

        Such a line is a display equation by construction: the label only exists
        for numbered displays.  This seeds equations whose math-font ratio is
        low (upright function names in text faces) or whose text contains a
        symbol that doubles as an English word (``σ(it)``, ``... with ...``),
        so their number is not lost (layernorm Eq. (18), vdm Eq. (63), siren
        Eq. (7)).
        """
        if not anchors and not has_trailing_number:
            return False
        text = line.text.strip()
        if not text or CJK_RE.search(text):
            return False
        if self._looks_like_code_line(text):
            return False
        metrics = line.metrics()
        if metrics.total_chars < 2 or metrics.math_chars < 1:
            return False
        if mc.math_glyph_count(text) < 2 and not mc.has_structure_char(text):
            return False
        # A prose sentence can end with a reference "(3)": require that the line
        # does not read like a sentence (more than one common English word).
        prose = {word.lower() for word in self._prose_words(text)}
        if len(prose) >= 2:
            return False
        if has_trailing_number:
            return True
        for anchor in anchors:
            centre = anchor.center_y
            if line.y0 - 0.6 * body_size <= centre <= line.y1 + 0.6 * body_size:
                return True
        return False

    def _lines_numeric_touch(
        self, a: pp.Line, b: pp.Line, threshold: float, body_size: float
    ) -> bool:
        """Connectivity for a detached numeric row (fraction/sub/superscript).

        Normal display-maths connectivity allows a horizontal gap of up to three
        body sizes (wrapped formulas continue on the next line).  A bare digit
        row is different: when it is formula content it touches its anchor
        directly (a fraction row under/over the rule, a script set after the
        base), so a wide horizontal gap means it belongs to something else (a
        figure tick label, a prose π² next to the display).
        """
        del body_size  # kept for signature symmetry with _lines_connected
        y_gap = max(b.y0 - a.y1, a.y0 - b.y1)
        if y_gap > threshold:
            return False
        x_gap = max(0.0, b.x0 - a.x1, a.x0 - b.x1)
        return x_gap <= 2.5

    def _lines_connected(
        self, a: pp.Line, b: pp.Line, threshold: float, body_size: float
    ) -> bool:
        y_gap = max(b.y0 - a.y1, a.y0 - b.y1)
        if y_gap > threshold:
            return False
        x_gap = max(0.0, b.x0 - a.x1, a.x0 - b.x1)
        if x_gap <= 3.0 * body_size:
            return True
        # A long display formula wraps: the row continues on the next line even
        # when the two fragments do not overlap horizontally, as long as the
        # previous fragment ends with a relation operator ("... =") or the next
        # fragment starts with one.
        a_text = a.text.strip()
        b_text = b.text.strip()
        if a_text.rstrip().endswith(RELATION_START):
            return x_gap <= 12.0 * body_size
        if b_text.lstrip().startswith(RELATION_START):
            return x_gap <= 6.0 * body_size
        return False

    def is_equation_line(
        self, line: pp.Line, flow_left: float, flow_right: float, body_size: float = 10.0
    ) -> bool:
        text = line.text.strip()
        if not text:
            return False
        if self._looks_like_code_line(text):
            return False
        if fl.CAPTION_RE.match(text):
            return False
        if CJK_RE.search(text):
            return False
        metrics = line.metrics()
        if metrics.math_chars < 2 or metrics.math_ratio < 0.5:
            return False
        font_ratio = metrics.math_font_chars / max(1, metrics.total_chars)
        if font_ratio < 0.5 and not self._line_math_glyph_evidence(line, body_size):
            return False
        width = max(1.0, flow_right - flow_left)
        indent = line.x0 - flow_left
        centered = abs(line.center_x - (flow_left + flow_right) / 2.0) <= 0.20 * width
        return indent > 0.04 * width or centered

    def _reference_zone_end_heading(
        self, heading: dict, line: pp.Line, body_size: float
    ) -> bool:
        """True when a ``heading_info`` hit really ends the reference section.

        Inside a reference list the numbered/small-caps heading heuristic fires
        on author lines such as "J. Wang, L. Zettlemoyer, M. Diab, ..." (and on
        bold reference continuation lines), so a plain heading hit must not end
        the zone -- doing that turned every following reference into a
        paragraph.  A real appendix/back-matter heading is either textually
        explicit ("Appendix", "Supplementary", ...) or set clearly larger than
        the body text; the false positives sit at body size (ratio <= 1.02).
        """
        text = heading["text"]
        if is_post_reference_heading_text(text):
            return True
        metrics = line.metrics()
        ratio = float(metrics.base_size or body_size) / max(1.0e-6, body_size)
        if ratio >= _REFERENCE_END_SIZE_RATIO:
            return True
        return ratio >= _REFERENCE_END_BOLD_SIZE_RATIO and metrics.bold_ratio >= 0.6

    def _append_reference_line(
        self, line: pp.Line, page: pp.PageData, items: List[Tuple[Block, float, float]]
    ) -> None:
        """Emit or extend one reference block for a line in the reference zone.

        The reference zone never produces paragraph blocks: a line starts a new
        ``reference`` when it looks like a new entry (see
        ``looks_like_new_reference_start``), otherwise it is dehyphenated into
        the current reference while keeping its ``lines``/``bbox`` evidence.
        """
        text = line.text.strip()
        rendered = self._render_lines([line])[0]
        if self.current_reference is None or looks_like_new_reference_start(
            text, self.current_reference.text
        ):
            block = Block(
                kind="reference", page=page.number, bbox=line.bbox, text=rendered
            )
            block.lines = [line]
            self.current_reference = block
            items.append((block, line.y0, line.x0))
            return
        self.current_reference.text = _dehyphen_append(
            self.current_reference.text, rendered
        )
        self.current_reference.lines = list(self.current_reference.lines or []) + [line]
        if self.current_reference.page == page.number:
            self.current_reference.bbox = union_rect(
                [self.current_reference.bbox, line.bbox]
            )

    def make_heading_block(self, heading: dict, page: pp.PageData, line: pp.Line) -> Block:
        text = heading["text"]
        norm = text.lower().strip()
        if REF_HEADING_RE.match(norm) or is_reference_heading_text(text):
            kind = "reference_heading"
            self.in_references = True
            self.current_reference = None
        else:
            if self.in_references:
                self.in_references = False
                self.current_reference = None
            kind = "heading"
        block = Block(kind=kind, page=page.number, bbox=line.bbox, text=text)
        block.level = int(heading.get("level", 1))
        if heading.get("number"):
            block.number = heading["number"]
        block.lines = [line]
        return block

    # -- display-equation grouping ------------------------------------------

    def _is_parenthetical_justification(self, text: str) -> bool:
        """True for a parenthesised prose annotation such as "(Multiply by 1)".

        Derivation tables print a right-hand justification next to each step and
        the equation number sits at the far right of that row, so the label can
        be glued to the justification instead of the formula.  Such a row is not
        an equation: its number belongs to the formula on the same line.
        """
        stripped = text.strip()
        if not (stripped.startswith("(") and stripped.endswith(")")):
            return False
        words = [
            word
            for word in re.findall(r"[A-Za-z]{2,}", stripped)
            if word.lower() not in MATH_WORD_WHITELIST
        ]
        return len(words) >= 2

    def _flow_column_margin(self, flow: Sequence[pp.Line]) -> float:
        """Most frequent right edge of the flow = the justified text margin."""
        rights = [round(line.x1, 1) for line in flow if line.text.strip()]
        if not rights:
            return 0.0
        counts = Counter(rights)
        mode, frequency = max(counts.items(), key=lambda item: (item[1], item[0]))
        if frequency >= max(2, int(0.15 * len(rights))):
            return float(mode)
        return max(rights)

    def _flow_right_margin(
        self, flow: Sequence[pp.Line], eqnum_lines: Sequence[Tuple[pp.Line, str]]
    ) -> float:
        """Robust right edge of the formula column (where labels are set).

        ``max(x1)`` is not usable: one overhanging line (a wide table row, a
        margin note) drags it past the real text margin and every equation
        number then looks under-aligned.  Standalone labels are the best
        evidence; otherwise the most frequent right edge of the flow is the
        justified text margin.
        """
        if eqnum_lines:
            return max(line.x1 for line, _number in eqnum_lines)
        return self._flow_column_margin(flow)

    def _split_trailing_eqnum(
        self,
        line: pp.Line,
        body_size: float,
        right_margin: float,
    ) -> Tuple[pp.Line, str]:
        """Split an equation number rendered at the end of a formula line.

        An equation number is a right-margin label: the ``(N)`` token itself
        starts near the formula column's right edge.  A function argument such
        as ``f (0)``/``f̃(1)`` also matches the ``(N)`` shape but is set
        mid-column, hard against the preceding token; splitting it would
        silently cut the argument out of the LaTeX and invent numbers 0/1
        (flow_matching, traced on page 15/16).
        """
        text = line.text.strip()
        match = TRAILING_EQNUM_RE.search(text)
        if match is None:
            return line, ""
        number = match.group(1)
        num_text = match.group(0).strip()
        spans = list(line.spans)
        # The label token itself must start at the right margin.  The window
        # covers the widest plausible label ("(123)") plus kerning slack.
        margin_tolerance = max(2.5 * body_size, 24.0)
        for idx in range(len(spans) - 1, -1, -1):
            span = spans[idx]
            span_text = span.text
            pos = span_text.rfind(num_text)
            if pos < 0:
                continue
            char_width = (span.bbox[2] - span.bbox[0]) / max(1, len(span_text))
            num_x0 = span.bbox[0] + pos * char_width
            if num_x0 < right_margin - margin_tolerance:
                return line, ""
            # A sentence can end with a reference to an equation ("... is given
            # in Eq. (3)") whose number is right-aligned by justification.  A
            # label belongs to a formula, so the text before it must not read as
            # prose.
            before_text = text[: match.start()].strip()
            if len({word.lower() for word in self._prose_words(before_text)}) >= 2:
                return line, ""
            if pos > 0:
                # Same span: PyMuPDF proves there is no glyph gap between the
                # formula and the label.  A real number is separated by
                # whitespace/punctuation, a function argument is not ("f(0)").
                before = span_text[:pos]
                if not before[-1:].isspace():
                    return line, ""
                gap = 0.0
            elif idx > 0:
                gap = span.bbox[0] - spans[idx - 1].bbox[2]
            else:
                gap = float("inf")  # the label is the line's only span
            if idx > 0 and gap < max(0.3 * body_size, 2.0):
                previous = spans[idx - 1].text.rstrip()
                if previous and (previous[-1].isalnum() or previous[-1] in "}]"):
                    # Touching a letter/brace: a function argument, not a label.
                    return line, ""
            new_text = span_text[:pos]
            if not new_text.strip():
                spans.pop(idx)
            else:
                trimmed_chars = tuple(getattr(span, "chars", ()) or ())[: len(new_text)]
                spans[idx] = pp.Span(
                    text=new_text,
                    font=span.font,
                    size=span.size,
                    flags=span.flags,
                    bbox=span.bbox,
                    origin=span.origin,
                    chars=trimmed_chars,
                )
            break
        else:
            return line, ""
        if not spans:
            return line, ""
        new_line = pp.Line(
            page_no=line.page_no,
            block_no=line.block_no,
            bbox=line.bbox,
            dir=line.dir,
            spans=spans,
        )
        if os.environ.get("PAPER_EXTRACT_DEBUG"):
            print(
                f"{PROGRESS} [debug]   trailing eqnum {number!r} from {text[:60]!r} "
                f"(label_x0={num_x0:.1f} margin={right_margin:.1f} gap={gap:.1f})",
                file=sys.stderr,
            )
        return new_line, number

    def _rows_from_lines(
        self, lines: Sequence[pp.Line], body_size: float
    ) -> List[dict]:
        tol = max(2.0, 0.45 * body_size)
        rows: List[dict] = []
        for line in sorted(lines, key=lambda l: (l.baseline, l.x0)):
            placed = False
            for row in rows:
                if abs(line.baseline - row["baseline"]) <= tol:
                    row["lines"].append(line)
                    row["y0"] = min(row["y0"], line.y0)
                    row["y1"] = max(row["y1"], line.y1)
                    row["x0"] = min(row["x0"], line.x0)
                    row["x1"] = max(row["x1"], line.x1)
                    placed = True
                    break
            if not placed:
                rows.append(
                    {
                        "baseline": line.baseline,
                        "lines": [line],
                        "y0": line.y0,
                        "y1": line.y1,
                        "x0": line.x0,
                        "x1": line.x1,
                        "number": "",
                    }
                )
        rows.sort(key=lambda row: (row["y0"], row["x0"]))
        for row in rows:
            row["center_y"] = (row["y0"] + row["y1"]) / 2.0
        return rows

    def _component_has_brace(self, lines: Sequence[pp.Line]) -> Tuple[bool, bool]:
        tip_lines: List[pp.Line] = []
        for line in lines:
            for span in line.spans:
                for glyph in getattr(span, "chars", ()) or ():
                    if glyph.kind in ("under_l", "under_r", "over_l", "over_r"):
                        tip_lines.append(line)
                        break
        if not tip_lines:
            return False, False
        baselines = sorted(line.baseline for line in lines)
        median_baseline = baselines[len(baselines) // 2]
        tip_y = sum((line.y0 + line.y1) / 2.0 for line in tip_lines) / len(tip_lines)
        # The brace orientation follows where the tips sit relative to the
        # formula rows; an underbrace's label is below, an overbrace's above.
        if tip_y > median_baseline + 1.5:
            return True, False
        if tip_y < median_baseline - 1.5:
            return False, True
        return True, True

    def _build_equation_parts(
        self,
        flow: Sequence[pp.Line],
        page: pp.PageData,
        body_size: float,
        leading: float,
        flow_left: float,
        flow_right: float,
        line_numbers: Dict[int, str],
        eqnum_lines: Sequence[Tuple[pp.Line, str]],
        reference_ids: set,
        trailing_numbers: Sequence[Tuple[pp.Line, str]] = (),
        forced_candidates: Sequence[pp.Line] = (),
    ) -> List[dict]:
        """Cluster display-maths lines into one part per source equation."""
        candidates: List[pp.Line] = []
        candidate_ids: set = set()
        heading_ids: set = set()
        seed_ids: set = set()
        numeric_ids: set = set()
        forced_ids = {id(line) for line in forced_candidates}
        for line in flow:
            if id(line) in reference_ids:
                continue
            if self.heading_info(line, body_size) is not None:
                heading_ids.add(id(line))
                continue
            if id(line) in forced_ids:
                # A "(N)"-shaped fragment that is *not* a right-margin label
                # (a fraction numerator, "(1)/(ϵ+1)"): it is formula content,
                # not an equation number and not prose.
                candidates.append(line)
                candidate_ids.add(id(line))
                continue
            if self._line_is_display_math(line, body_size, flow_left, flow_right):
                candidates.append(line)
                candidate_ids.add(id(line))
                seed_ids.add(id(line))
            elif self._line_is_numbered_display_math(
                line,
                [label for label, _number in eqnum_lines]
                + [residual for residual, _number in trailing_numbers],
                body_size,
                has_trailing_number=id(line) in line_numbers,
            ):
                # A single-row formula that carries a right-margin (N) label is
                # a display equation even when its math-font ratio is low (the
                # formula is set with text-face function names) or when its
                # width is short.  Without this seed it is demoted to prose and
                # its number disappears from the sequence (vdm Eq. (63)).
                candidates.append(line)
                candidate_ids.add(id(line))
                seed_ids.add(id(line))
            elif self._line_is_math_fragment(line, body_size):
                candidates.append(line)
                candidate_ids.add(id(line))
            elif self._line_is_numeric_fragment(line, body_size):
                # TeX sets fraction numerators/denominators and detached
                # sub/superscripts in the CMR text face, so a lone "1"/"2"/"255"
                # row has no math-font evidence and stopped being a candidate.
                # Without these rows the drawing-based fraction collapse
                # produced mathematically wrong deterministic LaTeX (DPO Eq. 6
                # lost its 1/(1+exp(...)) numerator, GAN Eq. 5 lost both /2
                # denominators).  They are never seeds; the tight-adjacency
                # union and the per-component seed-reach prune below keep
                # unrelated digits (figure ticks, prose fractions) out.
                candidates.append(line)
                candidate_ids.add(id(line))
                numeric_ids.add(id(line))
        if not candidates:
            return []
        threshold = max(1.25 * leading, 1.4 * body_size)
        parent = list(range(len(candidates)))

        def find(idx: int) -> int:
            while parent[idx] != idx:
                parent[idx] = parent[parent[idx]]
                idx = parent[idx]
            return idx

        def union(a: int, b: int) -> None:
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        for i in range(len(candidates)):
            for j in range(i + 1, len(candidates)):
                left, right = candidates[i], candidates[j]
                if id(left) in numeric_ids or id(right) in numeric_ids:
                    # A detached digit row may only touch the component it is
                    # set against (fraction row, sub/superscript), never a
                    # display several points to the right: a prose π² in a
                    # neighbouring line shares the page, not the formula.
                    connected = self._lines_numeric_touch(
                        left, right, threshold, body_size
                    )
                else:
                    connected = self._lines_connected(
                        left, right, threshold, body_size
                    )
                if connected:
                    union(i, j)
        groups: Dict[int, List[pp.Line]] = defaultdict(list)
        for idx, line in enumerate(candidates):
            groups[find(idx)].append(line)
        # A display equation needs at least one genuinely display-shaped line;
        # isolated small math fragments are inline math and stay paragraph text.
        groups = {
            comp_id: lines
            for comp_id, lines in groups.items()
            if any(id(line) in seed_ids for line in lines)
        }
        if not groups:
            return []

        # A numeric row is only equation content when it is set against a seed
        # row of the *same* component (fraction rule / script position).  A
        # prose π² that merely shares the page with a display must stay a
        # paragraph: siren page 19 would otherwise inject a stray "2)" into
        # Eq. (7).
        seed_reach = 0.5 * body_size

        def _near_seed(line: pp.Line, group_lines: Sequence[pp.Line]) -> bool:
            return any(
                line.y1 >= seed.y0 - seed_reach and line.y0 <= seed.y1 + seed_reach
                for seed in group_lines
                if id(seed) in seed_ids
            )

        for group_lines in groups.values():
            if not any(id(line) in numeric_ids for line in group_lines):
                continue
            kept = [
                line
                for line in group_lines
                if id(line) not in numeric_ids or _near_seed(line, group_lines)
            ]
            if os.environ.get("PAPER_EXTRACT_DEBUG"):
                for line in group_lines:
                    if id(line) in numeric_ids and line not in kept:
                        print(
                            f"{PROGRESS} [debug] dropped numeric row {line.text.strip()!r} "
                            f"y={line.y0:.1f}-{line.y1:.1f} (no seed of this component in reach)",
                            file=sys.stderr,
                        )
                    elif id(line) in numeric_ids:
                        seeds_here = [
                            f"y={seed.y0:.1f}-{seed.y1:.1f} {seed.text.strip()[:30]!r}"
                            for seed in group_lines
                            if id(seed) in seed_ids
                        ]
                        print(
                            f"{PROGRESS} [debug] kept numeric row {line.text.strip()!r} "
                            f"y={line.y0:.1f}-{line.y1:.1f} seeds={seeds_here}",
                            file=sys.stderr,
                        )
            group_lines[:] = kept

        # Absorb underbrace/overbrace label rows (small print under the formula):
        # they are prose-like but structurally part of the display equation.
        absorbed_ids: set = set()
        for group_lines in groups.values():
            has_under, has_over = self._component_has_brace(group_lines)
            if not (has_under or has_over):
                continue
            bbox = union_bbox_lines(group_lines)
            for line in flow:
                if (
                    id(line) in candidate_ids
                    or id(line) in reference_ids
                    or id(line) in heading_ids
                    or id(line) in absorbed_ids
                ):
                    continue
                text = line.text.strip()
                if not text or CJK_RE.search(text) or len(text) > 100:
                    continue
                if line.metrics().base_size > 1.02 * body_size:
                    continue
                # Brace labels sit inside the formula's horizontal extent; the
                # next prose line after the formula does not.
                if line.x0 < bbox[0] - 2.0 or line.x1 > bbox[2] + 2.0:
                    continue
                below_gap = line.y0 - bbox[3]
                above_gap = bbox[1] - line.y1
                if has_under and (-2.5 * leading) <= below_gap <= 2.2 * leading:
                    group_lines.append(line)
                    absorbed_ids.add(id(line))
                elif has_over and (-2.5 * leading) <= above_gap <= 2.2 * leading:
                    group_lines.append(line)
                    absorbed_ids.add(id(line))

        # Attach equation numbers: standalone numbered rows and trailing "(N)".
        #
        # A standalone "(N)" row belongs to the equation whose vertical span is
        # nearest, measured from the *span* (the whole stacked display) and not
        # from a single row centre.  Two equations stacked on one page have rows
        # whose centres are nearly equidistant from the label between them, and
        # row-centre voting then steals the number of the equation above (ddpm
        # Eq. (9)/(10): (9) is bottom-aligned with the tall bracket of Eq. (9),
        # so its own equation's *bottom edge* is 5.7 pt away while the next
        # equation's top edge is 9.6 pt away).
        comp_rows: Dict[int, List[dict]] = {}
        comp_extent: Dict[int, Tuple[float, float]] = {}
        for comp_id, group_lines in groups.items():
            rows = self._rows_from_lines(group_lines, body_size)
            comp_rows[comp_id] = rows
            for row in rows:
                for line in row["lines"]:
                    number = line_numbers.get(id(line), "")
                    if number:
                        row["number"] = number
            comp_extent[comp_id] = (
                min(row["y0"] for row in rows),
                max(row["y1"] for row in rows),
            )

        def _interval_distance(y: float, y0: float, y1: float) -> float:
            if y < y0:
                return y0 - y
            if y > y1:
                return y - y1
            return 0.0

        if comp_extent:
            attach_limit = max(2.5 * leading, 1.6 * body_size)
            # Trailing labels whose residual fragment did not become a candidate
            # line (a superscript "2" of a norm, a "+ log" derivation fragment)
            # are attached the same way, from the fragment's own position.
            row_numbered_ids = {
                id(line)
                for rows in comp_rows.values()
                for row in rows
                for line in row["lines"]
                if line_numbers.get(id(line))
            }
            numbering_lines = list(eqnum_lines) + [
                pair
                for pair in trailing_numbers
                if id(pair[0]) not in row_numbered_ids
            ]
            for num_line, number in numbering_lines:
                y = num_line.center_y
                ranked = sorted(
                    comp_extent,
                    key=lambda comp_id: (
                        _interval_distance(y, *comp_extent[comp_id]),
                        comp_extent[comp_id][0],
                    ),
                )
                comp_id = ranked[0]
                if _interval_distance(y, *comp_extent[comp_id]) > attach_limit:
                    continue
                rows = comp_rows[comp_id]
                free_rows = [row for row in rows if not row.get("number")]
                candidates = free_rows or rows
                row = min(
                    candidates,
                    key=lambda candidate: (
                        _interval_distance(y, candidate["y0"], candidate["y1"]),
                        abs(candidate["center_y"] - y),
                    ),
                )
                row["number"] = number
                row["number_line"] = num_line

        parts: List[dict] = []
        if os.environ.get("PAPER_EXTRACT_DEBUG"):
            for comp_id, rows in comp_rows.items():
                print(
                    f"{PROGRESS} [debug]   comp {comp_id}: " + " | ".join(
                        f"row y={row['y0']:.1f}-{row['y1']:.1f} num={row.get('number')!r}"
                        for row in rows
                    ),
                    file=sys.stderr,
                )
        for comp_id, rows in comp_rows.items():
            numbers = [row["number"] for row in rows if row.get("number")]
            if len(numbers) <= 1:
                # One source formula (possibly with fraction rows below the
                # numbered baseline): keep the whole component together.
                part = self._part_from_rows(rows)
                if part is not None:
                    parts.append(part)
                continue
            current: List[dict] = []
            ended = False
            ended_baseline: Optional[float] = None
            for row in rows:
                if (
                    ended
                    and ended_baseline is not None
                    and (row["baseline"] - ended_baseline) > 0.8 * body_size
                ):
                    parts.append(self._part_from_rows(current))
                    current = []
                    ended = False
                    ended_baseline = None
                current.append(row)
                if row.get("number"):
                    ended = True
                    ended_baseline = row["baseline"]
            if current:
                parts.append(self._part_from_rows(current))
        parts = [part for part in parts if part is not None]
        parts.sort(key=lambda part: (part["first_y"], part["bbox"][0]))
        if os.environ.get("PAPER_EXTRACT_DEBUG"):
            print(f"{PROGRESS} [debug] page {page.number}: {len(candidates)} candidate line(s), "
                  f"{len(groups)} component(s), {len(parts)} equation part(s)", file=sys.stderr)
            for part in parts:
                texts = [line.text.strip() for line in part["lines"]]
                print(f"{PROGRESS} [debug]   part num={part['number']!r} y={part['first_y']:.1f} "
                      f"lines={[text[:60] for text in texts]}", file=sys.stderr)
            for num_line, number in eqnum_lines:
                print(f"{PROGRESS} [debug]   eqnum {number!r} at y={num_line.center_y:.1f} x={num_line.x0:.1f}", file=sys.stderr)
        return parts

    def _part_from_rows(self, rows: Sequence[dict]) -> Optional[dict]:
        if not rows:
            return None
        lines: List[pp.Line] = []
        for row in rows:
            lines.extend(row["lines"])
        if not lines:
            return None
        numbers = [row["number"] for row in rows if row.get("number")]
        number = numbers[-1] if numbers else ""
        extra_lines = [row["number_line"] for row in rows if row.get("number_line")]
        bbox_lines = list(lines) + extra_lines
        return {
            "lines": lines,
            "number": number,
            "first_y": min(line.y0 for line in bbox_lines),
            "bbox": union_bbox_lines(bbox_lines),
        }

    def _merge_flow_rows(self, flow: Sequence[pp.Line]) -> List[pp.Line]:
        """Merge collinear line fragments, keeping right-margin labels apart.

        A standalone ``(N)`` label is right-aligned to its column edge.  When a
        page is mis-detected as a single column, the fragment to the label's
        right belongs to the *next* column and must not absorb the label
        (neural_ode page 1: ``(1)`` was merged with the neighbouring diagram
        fragment ``2`` and Eq. (1) lost its number).  A label with no fragment
        to its right keeps the normal merge so trailing-label extraction still
        sees ``... (5)`` as one row.
        """
        merged_lines: List[pp.Line] = []
        for merged, members in pp.merge_row_lines_with_members(list(flow)):
            if len(members) <= 1:
                merged_lines.append(merged)
                continue
            labels = [member for member in members if EQNUM_RE.match(member.text.strip())]
            if not labels:
                merged_lines.append(merged)
                continue
            label_ids = {id(member) for member in labels}
            rest = [member for member in members if id(member) not in label_ids]
            right = [
                member
                for member in rest
                if member.x0 >= labels[-1].x1 - 1.0
            ]
            if not right:
                merged_lines.append(merged)
                continue
            merged_lines.extend(labels)
            merged_lines.extend(pp.merge_row_lines(rest) if len(rest) > 1 else rest)
        merged_lines.sort(key=lambda line: (line.y0, line.x0))
        return merged_lines

    def process_flow(
        self,
        flow: Sequence[pp.Line],
        page: pp.PageData,
        body_size: float,
        leading: float,
        float_rects: Sequence,
    ) -> List[Tuple[Block, float, float]]:
        items: List[Tuple[Block, float, float]] = []
        flow = self._merge_flow_rows(list(flow))
        if not flow:
            return items
        flow_left = min(line.x0 for line in flow)
        flow_right = max(line.x1 for line in flow)

        # 1) split equation numbers off formula lines; remember standalone rows.
        #    Standalone labels are collected first: they give the real right
        #    margin of the formula column, which trailing-label detection needs
        #    (a single overhanging line must not shift it).
        #
        #    A standalone "(N)" is only an equation number when it is
        #    right-aligned to the column margin.  A "(1)" token inside a formula
        #    ("(1)/(ϵ+1)") is also a standalone line but sits mid-column; treating
        #    it as a number invents a bogus equation number (wgan page 22 had two
        #    such fragments and produced 1,2,3,4,1,1,5,6,7).
        raw_labels: List[Tuple[pp.Line, str]] = []
        for line in flow:
            text = line.text.strip()
            if not text:
                continue
            match = EQNUM_RE.match(text)
            if match is not None:
                raw_labels.append((line, match.group(1)))
        column_margin = self._flow_column_margin(flow)
        align_tolerance = max(1.8 * body_size, 0.02 * max(1.0, flow_right - flow_left))
        eqnum_lines: List[Tuple[pp.Line, str]] = [
            (line, number)
            for line, number in raw_labels
            if line.x1 >= column_margin - align_tolerance
            or line.x0 <= flow_left + align_tolerance
        ]
        label_ids = {id(line) for line, _number in eqnum_lines}
        misaligned_labels = [
            line for line, _number in raw_labels if id(line) not in label_ids
        ]
        right_margin = self._flow_right_margin(flow, eqnum_lines)
        processed: List[pp.Line] = []
        line_numbers: Dict[int, str] = {}
        trailing_numbers: List[Tuple[pp.Line, str]] = []
        for line in flow:
            text = line.text.strip()
            if not text:
                continue
            if id(line) in label_ids:
                continue
            new_line, number = self._split_trailing_eqnum(
                line, body_size, right_margin
            )
            processed.append(new_line)
            if number:
                if self._is_parenthetical_justification(new_line.text):
                    # Justification row: keep the label as an anchor only, the
                    # number belongs to the formula on the same line.
                    trailing_numbers.append((new_line, number))
                    continue
                line_numbers[id(new_line)] = number
                # The label may have been glued to a fragment that is not itself
                # a display-maths line (a superscript "2" of a norm); the number
                # still belongs to the equation that fragment sits on.
                trailing_numbers.append((new_line, number))
        flow = processed
        if not flow:
            return items

        # 2) reference-section lines keep the old dedicated handling.
        #
        #    A heading hit inside the reference list is not a section heading:
        #    the numbered/small-caps heuristic matches author lines
        #    ("J. Wang, L. Zettlemoyer, ...") and bold reference continuations.
        #    Only an explicit appendix/back-matter heading (or a heading set
        #    clearly larger than body text) ends the zone; every other line in
        #    it is a reference line.  The same test classifies the heading
        #    emission below via self.in_references, so both passes agree.
        reference_ids: set = set()
        in_refs = self.in_references
        for line in flow:
            text = line.text.strip()
            heading = self.heading_info(line, body_size)
            if in_refs:
                if heading is not None and self._reference_zone_end_heading(
                    heading, line, body_size
                ):
                    in_refs = False
                    continue
                if heading is None and is_post_reference_heading_text(text):
                    # Explicit appendix title set without bold/heading evidence
                    # (e.g. "Appendices for <paper title>") still ends the zone.
                    in_refs = False
                    continue
                if not is_reference_heading_text(text):
                    reference_ids.add(id(line))
                continue
            if heading is not None:
                if REF_HEADING_RE.match(
                    heading["text"].lower().strip()
                ) or is_reference_heading_text(heading["text"]):
                    in_refs = True
                continue
            if is_reference_heading_text(text):
                in_refs = True

        # 3) group display maths lines into one block per source equation
        parts = self._build_equation_parts(
            flow,
            page,
            body_size,
            leading,
            flow_left,
            flow_right,
            line_numbers,
            eqnum_lines,
            reference_ids,
            trailing_numbers,
            misaligned_labels,
        )
        part_by_line: Dict[int, dict] = {}
        for part in parts:
            for line in part["lines"]:
                part_by_line[id(line)] = part
        for part in parts:
            part["emitted"] = False

        para: List[pp.Line] = []

        def flush_para() -> None:
            nonlocal para
            if not para:
                return
            rendered = self._render_lines(para)
            text = join_rendered(rendered)
            bbox = union_bbox_lines(para)
            block = Block(kind="paragraph", page=page.number, bbox=bbox, text=text)
            block.lines = list(para)
            if not self.sample_inline and "\\(" in text:
                self.sample_inline = text
            items.append((block, para[0].y0, para[0].x0))
            para = []

        def emit_equation(part: dict) -> None:
            math_lines = list(part["lines"])
            bbox = part["bbox"]
            try:
                display = mc.build_display_equation(
                    math_lines, page.drawing_details, body_size
                )
            except Exception as exc:  # noqa: BLE001 - never fail extraction on math
                self.warnings.append(
                    f"page {page.number}: display equation reconstruction failed ({exc})"
                )
                display = mc.DisplayResult(
                    "", 0.0, 0, " ".join(line.text for line in math_lines)
                )
            self.unknown_math += display.unknown
            math_dict = {
                "latex": display.latex,
                "confidence": float(display.confidence),
                "source_text": display.source_text,
                "source_lines": list(display.source_lines),
                "number": str(part.get("number") or ""),
                "context_before": "",
                "context_after": "",
                "display": True,
                "image": "",
                "katex_safe": bool(display.katex_safe),
                "_issues": list(display.issues),
            }
            if not display.katex_safe:
                # Never ship LaTeX that KaTeX cannot parse: the renderer would
                # fall back to an image and the equation contract would fail.
                # Keep the faithful source text in the flow as ``other`` and
                # record the demotion instead of hiding the defect behind a low
                # confidence and katex_safe=false.
                source_text = " ".join(
                    line.text.strip() for line in math_lines if line.text.strip()
                )
                block = Block(
                    kind="other",
                    page=page.number,
                    bbox=bbox,
                    text=mc.escape_plain_text(source_text),
                )
                block.lines = math_lines
                items.append((block, part["first_y"], bbox[0]))
                self.degraded.append(
                    f"page {page.number}: equation at y={part['first_y']:.0f} demoted to "
                    f"other: LaTeX is not KaTeX-parseable after repair"
                )
                return
            block = Block(
                kind="equation",
                page=page.number,
                bbox=bbox,
                math=math_dict,
                crop={"kind": "eq", "rect": bbox},
            )
            block.lines = math_lines
            items.append((block, part["first_y"], bbox[0]))
            self.equations += 1

        for line in flow:
            part = part_by_line.get(id(line))
            if part is not None:
                if not part["emitted"]:
                    flush_para()
                    emit_equation(part)
                    part["emitted"] = True
                continue
            if id(line) in reference_ids:
                flush_para()
                self._append_reference_line(line, page, items)
                continue
            heading = self.heading_info(line, body_size)
            if heading is not None:
                flush_para()
                block = self.make_heading_block(heading, page, line)
                items.append((block, line.y0, line.x0))
                continue
            if is_reference_heading_text(line.text.strip()):
                # A regular-weight / body-size "References" label is still a
                # section label: start the reference zone from text alone.
                flush_para()
                block = self.make_heading_block(
                    {"text": line.text.strip(), "number": "", "level": 1}, page, line
                )
                items.append((block, line.y0, line.x0))
                continue
            if self.in_references and is_post_reference_heading_text(
                line.text.strip()
            ):
                # Explicit appendix title without bold/heading evidence (e.g.
                # "Appendices for <paper title>") ends the zone from text alone.
                flush_para()
                block = Block(
                    kind="heading",
                    page=page.number,
                    bbox=line.bbox,
                    text=line.text.strip(),
                )
                block.level = 1
                block.lines = [line]
                self.in_references = False
                self.current_reference = None
                items.append((block, line.y0, line.x0))
                continue
            if para and self._can_merge(
                para[-1], line, leading, body_size, float_rects, flow_left
            ):
                para.append(line)
            else:
                flush_para()
                para = [line]
        flush_para()
        return items

    # -- first page front matter --------------------------------------------

    _FRONT_MATTER_RE = re.compile(
        r"(doi|arxiv|issn|isbn|copyright|©|\(c\)|all rights reserved|preprint|"
        r"proceedings|conference|workshop|journal|submitted|accepted|published|"
        r"license|permission to make|under review|technical report|vol\.|no\.|pp\.)",
        re.I,
    )

    def _is_front_matter_text(self, text: str) -> bool:
        """True for page-1 decoration that must be rendered verbatim, not translated.

        Venue stamps, DOI/arXiv identifiers, copyright/license lines and
        symbol-heavy decorative runs are front matter; affiliation, author and
        date lines stay translatable ("other").
        """
        value = re.sub(r"\s+", " ", text or "").strip()
        if not value:
            return False
        if self._FRONT_MATTER_RE.search(value):
            return True
        letters = sum(1 for ch in value if ch.isalpha())
        if len(value) <= 120 and letters / max(1, len(value)) < 0.4:
            return True
        if len(value) <= 80:
            alpha = [ch for ch in value if ch.isalpha()]
            if len(alpha) >= 4 and all(ch.isupper() for ch in alpha):
                return True
        return False

    def _group_lines_by_gap(
        self, lines: Sequence[pp.Line], leading: float
    ) -> List[List[pp.Line]]:
        groups: List[List[pp.Line]] = []
        for line in sorted(lines, key=lambda l: (l.y0, l.x0)):
            if groups:
                prev = groups[-1][-1]
                if line.y0 - prev.y1 <= max(2.0, 0.5 * leading):
                    groups[-1].append(line)
                    continue
            groups.append([line])
        return groups

    def _title_cluster(
        self, lines: Sequence[pp.Line], body_size: float
    ) -> List[pp.Line]:
        """Keep the contiguous display-size cluster at the top of page 1.

        The old heuristic took every display-size line above 55 % of the page,
        so a same-size "Abstract" heading merged into the title.  A real
        (multi-line) title is contiguous; a later section/abstract heading is
        separated by a large vertical gap.
        """
        ordered = sorted(lines, key=lambda line: (line.y0, line.x0))
        if not ordered:
            return []
        cluster = [ordered[0]]
        for line in ordered[1:]:
            previous = cluster[-1]
            gap = line.y0 - previous.y1
            allowance = max(
                1.8 * max(previous.metrics().base_size, line.metrics().base_size),
                0.9 * body_size,
            )
            if gap > allowance or ABSTRACT_LABEL_RE.match(line.text):
                break
            cluster.append(line)
        return cluster

    def _split_author_region(
        self, region: Sequence[pp.Line], body_size: float
    ) -> Tuple[List[pp.Line], List[pp.Line], List[str]]:
        """Split the title→abstract region into author and affiliation lines.

        Author lines are recognized by their content (comma separated person
        names), not by weight: Typst papers set authors in regular weight and
        affiliations in bold, the opposite of the old bold-only heuristic.
        Returns ``(name_lines, info_lines, names)``.
        """
        name_lines: List[pp.Line] = []
        info_lines: List[pp.Line] = []
        names: List[str] = []
        for line in sorted(region, key=lambda item: (item.y0, item.x0)):
            text = line.text.strip()
            metrics = line.metrics()
            if not text:
                continue
            line_names = parse_author_names(text)
            if (
                line_names
                and len(text) <= 140
                and metrics.base_size >= body_size * 0.75
            ):
                name_lines.append(line)
                names.extend(line_names)
            else:
                info_lines.append(line)
        unique: List[str] = []
        for name in names:
            if name not in unique:
                unique.append(name)
        return name_lines, info_lines, unique

    def handle_first_page(
        self, page: pp.PageData, kept: List[pp.Line], body_size: float, leading: float
    ) -> Tuple[List[pp.Line], List[Tuple[Tuple[float, float, float], Block]]]:
        special: List[Tuple[Tuple[float, float, float], Block]] = []
        if not kept:
            return kept, special
        lines = sorted(kept, key=lambda l: (l.y0, l.x0))
        used: set = set()
        max_size = max(line.metrics().base_size for line in lines)
        threshold = max(0.90 * max_size, body_size * 1.15)
        title_lines = [
            line
            for line in lines
            if line.metrics().base_size >= threshold and line.y1 < 0.55 * page.height
        ]
        if not title_lines:
            return kept, special
        # keep only the cluster with the largest font size (avoid big section heads)
        title_size = max(line.metrics().base_size for line in title_lines)
        title_lines = [
            line for line in title_lines if line.metrics().base_size >= 0.93 * title_size
        ]
        # A page-1 "Abstract" heading (Typst/LaTeX title blocks) is set at almost
        # the title size and used to be glued onto the title; a real multi-line
        # title is one contiguous display-size cluster, so drop page-1 labels and
        # stop at the first large vertical gap.
        title_lines = [
            line for line in title_lines if not ABSTRACT_LABEL_RE.match(line.text)
        ]
        title_lines = self._title_cluster(title_lines, body_size)
        if not title_lines:
            return kept, special
        title_bbox = union_bbox_lines(title_lines)
        title_text = join_rendered(self._render_lines(title_lines))
        if title_text:
            block = Block(kind="title", page=page.number, bbox=title_bbox, text=title_text)
            block.lines = list(title_lines)  # PT-06 style source
            special.append(((0.0, title_bbox[1], title_bbox[0]), block))
            self.source["title"] = title_text
        for line in title_lines:
            used.add(id(line))
        title_bottom = max(line.y1 for line in title_lines)

        # abstract heading: accept "Abstract" as well as "Abstract:" / "Abstract."
        # run-in forms and non-English labels.  A run-in carries the first prose
        # sentence on the heading line; that text must end up in the abstract body.
        abs_line: Optional[pp.Line] = None
        runin_text = ""
        for line in lines:
            if id(line) in used:
                continue
            if line.y0 < title_bottom - 2:
                continue
            compact = re.sub(r"[\s\u00a0\u200b]+", "", line.text).lower()
            if re.fullmatch(r"(?:abstract|摘要)[:：.]?", compact):
                abs_line = line
                break
            match = re.match(
                r"^(?:abstract|摘要)\s*[:：.\-—–]\s*(.+)$", line.text.strip(), re.I
            )
            if match and len(match.group(1).strip()) >= 20:
                abs_line = line
                runin_text = match.group(1).strip()
                break
        if abs_line is None:
            # No explicit abstract heading: keep the page-1 decoration (venue
            # stamps, DOI/arXiv lines, permission notes) out of the body flow.
            # A missing heading is handled later by promoting the first long body
            # paragraph (see finalize_metadata) so the abstract is never lost.
            above = [line for line in lines if line.y1 < title_bbox[1] - 1 and id(line) not in used]
            for group in self._group_lines_by_gap(above, leading):
                text = join_rendered(self._render_lines(group))
                bbox = union_bbox_lines(group)
                block = Block(kind="front_matter", page=page.number, bbox=bbox, text=text)
                block.lines = list(group)  # PT-06 style source
                special.append(((0.0, bbox[1], bbox[0]), block))
                for line in group:
                    used.add(id(line))
            remaining = [line for line in kept if id(line) not in used]
            return remaining, special

        region = [
            line
            for line in lines
            if line.y0 >= title_bottom - 1 and line.y0 < abs_line.y0
        ]
        name_lines, info_lines, author_names = self._split_author_region(region, body_size)
        if name_lines and author_names:
            bbox = union_bbox_lines(name_lines)
            block = Block(
                kind="authors", page=page.number, bbox=bbox, text=", ".join(author_names)
            )
            block.lines = list(name_lines)  # PT-06 style source
            special.append(((0.0, bbox[1], bbox[0]), block))
            self.source["authors"] = author_names
            for line in name_lines:
                used.add(id(line))
        if info_lines:
            for group in self._group_lines_by_gap(info_lines, leading):
                text = join_rendered(self._render_lines(group))
                bbox = union_bbox_lines(group)
                # Venue stamps / DOI / copyright / decorative glyph runs are
                # front matter: rendered verbatim, never translated.  Affiliation
                # and date lines stay translatable "other" blocks.
                kind = "front_matter" if self._is_front_matter_text(text) else "other"
                block = Block(kind=kind, page=page.number, bbox=bbox, text=text)
                block.lines = list(group)  # PT-06 style source
                special.append(((0.0, bbox[1], bbox[0]), block))
                for line in group:
                    used.add(id(line))

        # abstract body
        head_block = Block(
            kind="heading", page=page.number, bbox=abs_line.bbox, text="Abstract"
        )
        head_block.level = 1
        head_block.lines = [abs_line]  # PT-06 style source
        special.append(((0.0, abs_line.y0, abs_line.x0), head_block))
        used.add(id(abs_line))
        abs_body: List[pp.Line] = []
        prev_y = abs_line.y1
        first_body = True
        for line in lines:
            if id(line) in used:
                continue
            if line.y0 < abs_line.y1 - 1:
                continue
            metrics = line.metrics()
            if metrics.base_size < body_size * 0.86:
                break
            # Title blocks (Typst/LaTeX) put generous space between the abstract
            # heading and its first body line, so the first pair gets a wider
            # allowance; the remaining lines use the normal paragraph pitch.
            gap_limit = max(2.4 * leading, 4.2 * body_size) if first_body else 2.4 * leading
            if line.y0 - prev_y > gap_limit:
                break
            if self.heading_info(line, body_size) is not None:
                break
            # A standalone heading-size number ("1" of "1 Introduction") belongs
            # to the following section heading, never to the abstract text.
            if (
                re.fullmatch(r"\d{1,2}", line.text.strip())
                and metrics.base_size >= body_size * 1.05
            ):
                break
            abs_body.append(line)
            used.add(id(line))
            prev_y = line.y1
            first_body = False
        abs_text = join_rendered(
            ([runin_text] if runin_text else []) + self._render_lines(abs_body)
        )
        if abs_text:
            body_lines = ([abs_line] if runin_text else []) + abs_body
            bbox = union_bbox_lines(body_lines)
            block = Block(kind="abstract", page=page.number, bbox=bbox, text=abs_text)
            block.lines = body_lines  # PT-06 style source
            special.append(((0.0, bbox[1], bbox[0]), block))
            self.source["abstract"] = abs_text
            self._abstract_block_ref = block
            abs_end = bbox[3]
        else:
            abs_end = abs_line.y1
            self.warnings.append("page 1: abstract heading found but no abstract text")

        # remaining page-1 lines: small-print footnotes become "other" blocks
        keep_flow: List[pp.Line] = []
        other_rest: List[pp.Line] = []
        for line in lines:
            if id(line) in used:
                continue
            metrics = line.metrics()
            if line.y0 > abs_end and metrics.base_size < body_size * 0.95:
                other_rest.append(line)
            else:
                keep_flow.append(line)
        for group in self._group_lines_by_gap(other_rest, leading):
            text = join_rendered(self._render_lines(group))
            bbox = union_bbox_lines(group)
            block = Block(kind="other", page=page.number, bbox=bbox, text=text)
            block.lines = list(group)  # PT-06 style source
            special.append(((0.0, bbox[1], bbox[0]), block))

        # lines above the title (permission notices, venue stamps, arXiv headers)
        above = [line for line in lines if line.y1 < title_bbox[1] - 1 and id(line) not in used]
        for group in self._group_lines_by_gap(above, leading):
            text = join_rendered(self._render_lines(group))
            bbox = union_bbox_lines(group)
            block = Block(kind="front_matter", page=page.number, bbox=bbox, text=text)
            block.lines = list(group)  # PT-06 style source
            special.append(((0.0, bbox[1], bbox[0]), block))

        # keep_flow may still contain lines already used as "above"
        keep_flow = [line for line in keep_flow if line.y0 >= title_bottom - 1]
        return keep_flow, special

    # -- metadata / ids / assets --------------------------------------------

    def finalize_metadata(self) -> None:
        pdf_meta = self.pdf_metadata if isinstance(self.pdf_metadata, dict) else {}
        title_block = next((block for block in self.blocks if block.kind == "title"), None)
        self.source["title"] = self._clean_title(self.source["title"])
        if not self.source["title"] and title_block is not None:
            self.source["title"] = self._clean_title(title_block.text)
        if not self.source["title"]:
            # Fallback only: the PDF metadata title is authoritative enough when
            # the page-1 heuristic found nothing (e.g. a scan-like cover).
            meta_title = self._clean_title(pdf_meta.get("title"))
            if meta_title and not re.search(r"\.(?:pdf|docx?|tex|dvi)$", meta_title, re.I):
                self.source["title"] = meta_title
                self.warnings.append("title recovered from PDF metadata")
        if title_block is not None and self.source["title"]:
            # Keep the rendered title block in sync with the cleaned metadata.
            title_block.text = self.source["title"]
        if not self.source["title"]:
            self.warnings.append("title could not be detected")
        if not self.source["abstract"]:
            # Non-standard covers often have no explicit "Abstract" heading.  The
            # abstract is a hard requirement for the delivered document, so the
            # first long body paragraph before any section heading is promoted
            # *in place* to a real kind="abstract" block: it is then translated
            # like the rest of the body and rendered as the translated abstract
            # card instead of falling back to the English source.
            promoted = self._promote_abstract_paragraph()
            if promoted is None:
                if self.source["page_count"] > 1:
                    self.warnings.append(
                        "abstract heading not found; no body paragraph matched the "
                        "abstract heuristics (abstract left empty)"
                    )
                else:
                    self.warnings.append(
                        "abstract heading not found (single-page document; abstract left empty)"
                    )
        if not self.source["authors"]:
            # Fallback only: PDF metadata author string (Typst/LaTeX PDFs carry
            # it).  The page-1 heuristic above is preferred because it reflects
            # the visible author line.
            meta_authors = parse_author_names(pdf_meta.get("author"))
            if meta_authors:
                self.source["authors"] = meta_authors
                self.warnings.append("authors recovered from PDF metadata")
        if not self.source["authors"]:
            self.warnings.append("authors could not be extracted from page 1")

    def _clean_title(self, title: str) -> str:
        """Drop a stray "Abstract" label glued onto the title and normalise space."""
        text = re.sub(r"\s+", " ", str(title or "")).strip()
        while True:
            stripped = TRAILING_ABSTRACT_RE.sub("", text).strip()
            if stripped == text:
                break
            text = stripped
        if re.fullmatch(r"(?:abstract|摘要)", text, re.I):
            return ""
        return text

    def _promote_abstract_paragraph(self) -> Optional[Block]:
        """Promote the first long page-1 body paragraph to kind="abstract"."""
        if self.source["page_count"] <= 1:
            return None
        # Only paragraphs *before* the first real body section heading can be an
        # abstract ("Contents" / table-of-contents entries are not body text).
        # When an explicit "Abstract" heading exists but its body was not
        # captured (e.g. a larger title-block gap), the paragraphs that follow
        # it are the candidates instead.
        label_heading_index: Optional[int] = None
        first_heading_index = len(self.blocks)
        for index, block in enumerate(self.blocks):
            if block.kind != "heading" or block.level < 1:
                continue
            text = (block.text or "").strip()
            if re.search(r"(\.\s*){4,}", text):
                continue
            if text.lower() in ("contents", "目录", "table of contents"):
                continue
            if label_heading_index is None and ABSTRACT_LABEL_RE.match(text):
                label_heading_index = index
                continue
            first_heading_index = index
            break
        start_index = label_heading_index + 1 if label_heading_index is not None else 0
        for index, block in enumerate(self.blocks):
            if index < start_index or index >= first_heading_index:
                continue
            if block.page != 1 or block.kind != "paragraph":
                continue
            text = (block.text or "").strip()
            if len(text) < 180 or re.search(r"(\.\s*){4,}", text):
                continue
            prose_chars = len(re.sub(r"\\\(.*?\\\)", "", text))
            if prose_chars < 150:
                continue
            letters = sum(1 for ch in text if ch.isalpha())
            if letters / max(1, len(text)) < 0.5:
                continue
            if self._is_front_matter_text(text):
                continue
            block.kind = "abstract"
            self.source["abstract"] = block.text
            self._abstract_block_ref = block
            self.warnings.append(
                "abstract heading not found; promoted the first body paragraph to the abstract block"
            )
            return block
        return None

    def assign_ids(self) -> None:
        for index, block in enumerate(self.blocks, start=1):
            block.block_id = f"b{index:04d}"
        ref = self._abstract_block_ref
        if ref is not None and getattr(ref, "block_id", ""):
            self.source["abstract_block_id"] = ref.block_id

    def merge_equation_fragments(self) -> None:
        """Coalesce display equations that a reading-flow split left as blocks.

        The line-level grouping in :meth:`process_flow` normally emits one block
        per source equation.  Layouts where a full-width equation is interleaved
        with two-column text can still split one formula across flows; rebuild
        those merged blocks from their stored source lines (never from rendered
        text) so the LaTeX and ``source_lines`` stay faithful to the PDF.
        """

        def math_only_lines(block: Block) -> bool:
            if block.kind not in ("paragraph", "other"):
                return False
            lines = getattr(block, "lines", []) or []
            if not lines:
                return False
            for line in lines:
                if CJK_RE.search(line.text):
                    return False
                if self._prose_words(line.text):
                    return False
                metrics = line.metrics()
                total = max(1, metrics.total_chars)
                if metrics.math_chars / total < 0.55:
                    return False
            return True

        def overlaps(a, b) -> bool:
            xgap = max(0.0, b[0] - a[2], a[0] - b[2])
            ygap = max(0.0, b[1] - a[3], a[1] - b[3])
            return xgap <= 60.0 and ygap <= 60.0

        def union_box(boxes):
            return (
                min(box[0] for box in boxes),
                min(box[1] for box in boxes),
                max(box[2] for box in boxes),
                max(box[3] for box in boxes),
            )

        def rebuild(group: Sequence[Block], box) -> Optional[Block]:
            lines: List[pp.Line] = []
            for item in group:
                lines.extend(getattr(item, "lines", []) or [])
            if not lines:
                return None
            first = group[0]
            numbers = [
                (item.math or {}).get("number", "")
                for item in group
                if item.math is not None
            ]
            number = next((value for value in reversed(numbers) if value), "")
            drawings = self.page_drawings.get(first.page, [])
            try:
                display = mc.build_display_equation(lines, drawings)
            except Exception:  # noqa: BLE001 - keep the conservative merged block
                return None
            math_dict = {
                "latex": display.latex,
                "confidence": float(display.confidence),
                "source_text": display.source_text,
                "source_lines": list(display.source_lines),
                "number": str(number or ""),
                "context_before": "",
                "context_after": "",
                "display": True,
                "image": "",
                "katex_safe": bool(display.katex_safe),
                "_issues": list(display.issues),
            }
            block = Block(
                kind="equation",
                page=first.page,
                bbox=box,
                math=math_dict,
                crop={"kind": "eq", "rect": box, "margin": 2.0},
            )
            block.lines = lines
            return block

        merged: List[Block] = []
        index = 0
        absorbed_equations = 0
        absorbed_fragments = 0
        absorbed_labels = 0
        rebuilt = 0
        while index < len(self.blocks):
            block = self.blocks[index]
            if block.kind != "equation":
                merged.append(block)
                index += 1
                continue
            page = block.page
            group = [block]
            pending_labels: List[Block] = []
            box = tuple(block.bbox)
            cursor = index + 1
            while cursor < len(self.blocks):
                nxt = self.blocks[cursor]
                if nxt.page != page:
                    break
                if nxt.kind == "equation":
                    gap = max(0.0, nxt.bbox[1] - box[3], box[1] - nxt.bbox[3])
                    if gap > 60.0 or not overlaps(box, tuple(nxt.bbox)):
                        break
                    # Two adjacent numbered equations are different source
                    # formulas (e.g. an align block with one number per row);
                    # never merge them back into a single block.
                    if (block.math or {}).get("number") and (nxt.math or {}).get("number"):
                        break
                    group.append(nxt)
                    box = union_box([box, tuple(nxt.bbox)])
                    cursor += 1
                    continue
                if self._is_equation_label_block(nxt):
                    # Detached underbrace/overbrace label: it annotates this
                    # formula, never a standalone paragraph in the paper.
                    gap = max(0.0, nxt.bbox[1] - box[3], box[1] - nxt.bbox[3])
                    if gap <= 26.0 and overlaps(box, tuple(nxt.bbox)):
                        pending_labels.append(nxt)
                        box = union_box([box, tuple(nxt.bbox)])
                        cursor += 1
                        continue
                if math_only_lines(nxt):
                    gap = max(0.0, nxt.bbox[1] - box[3], box[1] - nxt.bbox[3])
                    if gap <= 60.0 and overlaps(box, tuple(nxt.bbox)):
                        group.append(nxt)
                        box = union_box([box, tuple(nxt.bbox)])
                        absorbed_fragments += 1
                        cursor += 1
                        continue
                break
            if len(group) > 1 or pending_labels:
                if len(group) > 1:
                    rebuilt_block = rebuild(group, box)
                else:
                    rebuilt_block = None
                if rebuilt_block is not None:
                    merged.append(rebuilt_block)
                    rebuilt += 1
                    absorbed_labels += self._absorb_labels_into(
                        pending_labels, rebuilt_block
                    )
                elif len(group) > 1:
                    merged.extend(group)
                    merged.extend(pending_labels)
                else:
                    merged.append(block)
                    absorbed_labels += self._absorb_labels_into(
                        pending_labels, block
                    )
                absorbed_equations += sum(1 for item in group if item.kind == "equation") - 1
                index = cursor
                continue
            merged.append(block)
            index += 1
        self.blocks = merged
        if absorbed_equations or absorbed_fragments or absorbed_labels:
            self.warnings.append(
                f"merged {absorbed_equations} split equation block(s), absorbed "
                f"{absorbed_fragments} math fragment paragraph(s) and {absorbed_labels} "
                f"detached formula label(s) into full-equation blocks "
                f"({rebuilt} rebuilt from source lines)"
            )

    def _absorb_labels_into(self, labels: Sequence[Block], target: Block) -> int:
        """Attach detached label texts to a formula's source evidence and record it."""
        if not labels or target.math is None:
            return 0
        cleanup = self.source.setdefault("cleanup", [])
        evidence = re.sub(r"[\s{}]+", "", self._equation_evidence_text(target).lower())
        absorbed = 0
        for label in labels:
            text = (label.text or "").strip()
            if not text:
                continue
            normalized = self._normalized_math_text(text)
            if normalized and normalized in evidence:
                action = "dropped_redundant_label"
                note = "label already present in the rebuilt equation evidence/LaTeX"
            else:
                source_lines = target.math.setdefault("source_lines", [])
                if text not in source_lines:
                    source_lines.append(text)
                action = "absorbed_label"
                note = "label text appended to the merged equation source_lines"
            cleanup.append({
                "blockId": "",
                "_block": label,
                "_into_block": target,
                "page": label.page,
                "bbox": [round(float(v), 2) for v in label.bbox],
                "text": text,
                "action": action,
                "into": "",
                "evidence": note,
            })
            absorbed += 1
        return absorbed

    # -- detached labels / math-fragment cleanup ----------------------------

    _BRACE_GLYPHS = ("\u23df", "\u23de", "\u23df", "\u2310", "\u23ab", "\u23ac", "\u23ad")
    _FUNC_WORDS = {
        "log", "lg", "ln", "exp", "sin", "cos", "tan", "cot", "sec", "csc",
        "max", "min", "lim", "sup", "inf", "det", "tr", "arg", "mod", "dim",
        "ker", "deg", "gcd", "st",
    }
    _LABEL_STOPWORDS = {
        "the", "a", "an", "is", "are", "was", "were", "of", "and", "or", "to",
        "in", "for", "with", "that", "this", "we", "it", "as", "by", "on", "be",
        "from", "at", "which", "can", "not",
    }

    @staticmethod
    def _bbox_gap(a, b) -> float:
        ax1, ay1, ax2, ay2 = [float(v) for v in a]
        bx1, by1, bx2, by2 = [float(v) for v in b]
        if by1 >= ay2:
            return by1 - ay2
        if ay1 >= by2:
            return ay1 - by2
        return 0.0

    @staticmethod
    def _bbox_x_overlap(a, b) -> float:
        ax1, _, ax2, _ = [float(v) for v in a]
        bx1, _, bx2, _ = [float(v) for v in b]
        return min(ax2, bx2) - max(ax1, bx1)

    @staticmethod
    def _normalized_math_text(text: str) -> str:
        value = str(text or "").lower()
        value = re.sub(r"\\[a-zA-Z]+", " ", value)
        return re.sub(r"[\s{}$\\|]+", "", value)

    # -- display-equation sanity: prose must never stay a formula -----------

    def _equation_text_layer(self, block: Block) -> str:
        """Text-layer content of an equation block (source_text or its lines)."""
        math = block.math if isinstance(block.math, dict) else {}
        text = str(math.get("source_text") or "").strip()
        if not text:
            text = " ".join(
                line.text.strip()
                for line in (getattr(block, "lines", []) or [])
                if line.text.strip()
            )
        return text

    def _equation_math_evidence(self, block: Block) -> Tuple[int, bool, int]:
        """(math glyph count, structural operator present, maths-font char count)."""
        text = self._equation_text_layer(block)
        math_font_chars = 0
        for line in getattr(block, "lines", []) or []:
            for span in getattr(line, "spans", []) or []:
                if span.text.strip() and mc.is_math_font(span.font):
                    math_font_chars += len(span.text.strip())
        return (
            mc.math_glyph_count(text),
            mc.has_structure_char(text),
            math_font_chars,
        )

    def _prose_equation_reason(self, block: Block) -> str:
        """Return why an equation block is really text, or "" for a real formula.

        A block becomes a display equation only when the text layer carries
        maths evidence (a maths glyph, a relation/operator, or a maths-font
        span).  Without any, a TOC dot-leader line, an author line, a title-like
        line or a prose sentence is demoted back to text.
        """
        text = self._equation_text_layer(block)
        if not text:
            return ""
        math_glyphs, structure, math_font_chars = self._equation_math_evidence(block)
        if math_glyphs >= 2 or structure or math_font_chars >= 2:
            return ""
        if re.search(r"(?:\.\s*){4,}", text) or "\u2026" in text:
            return "table-of-contents dot-leader line"
        if block.page == 1 and parse_author_names(text):
            return "author line"
        if block.page == 1 and self._looks_like_title_line(text):
            return "title-like line"
        stopwords = [
            token
            for token in re.findall(r"[A-Za-z]{2,}", text)
            if token.islower() and token in PROSE_STOPWORDS
        ]
        # Without any maths evidence, several lowercase-initial long words are
        # prose too ("temporal composability."): _line_prose_likeness skips
        # CamelCase identifiers and function calls, so this cannot demote a real
        # ASCII-only formula ("Attention(Q,K,V)") that has a relation operator.
        if len(stopwords) >= 2 or self._line_prose_likeness(text) >= 2:
            return "prose sentence"
        return ""

    @staticmethod
    def _looks_like_title_line(text: str) -> bool:
        """Short Title-Case line with no sentence punctuation (title-like)."""
        value = re.sub(r"\s+", " ", str(text or "")).strip()
        words = re.findall(r"[A-Za-z][A-Za-z'\u2019\-]*", value)
        if len(words) < 2 or len(words) > 20:
            return False
        visible = [char for char in value if not char.isspace()]
        if not visible:
            return False
        letters = sum(1 for char in visible if char.isalpha())
        if letters / len(visible) < 0.75:
            return False
        capitalised = sum(1 for word in words if word[:1].isupper())
        return capitalised / len(words) >= 0.8

    def demote_prose_equations(self) -> None:
        """Demote display-equation blocks that carry no maths evidence to text."""
        demoted = 0
        for block in self.blocks:
            if block.kind != "equation":
                continue
            reason = self._prose_equation_reason(block)
            if not reason:
                continue
            source_text = self._equation_text_layer(block)
            lines = getattr(block, "lines", []) or []
            rendered = join_rendered(self._render_lines(lines)) if lines else ""
            text = rendered or mc.escape_plain_text(source_text)
            if not text.strip():
                continue
            kind = "paragraph"
            if block.page == 1 and self._looks_like_title_line(text) and lines:
                guessed_body = max(line.metrics().base_size for line in lines)
                if self.heading_info(lines[0], guessed_body) is not None:
                    kind = "heading"
            block.kind = kind
            block.text = text
            block.level = 1 if kind == "heading" else 0
            block.number = ""
            block.math = None
            block.crop = None
            self.equations = max(0, self.equations - 1)
            demoted += 1
            self.degraded.append(
                f"page {block.page}: prose equation at y={block.bbox[1]:.0f} "
                f"demoted to {kind} ({reason})"
            )
        if demoted:
            self.warnings.append(
                f"demoted {demoted} prose-only block(s) from display equation to text "
                "(no maths evidence: TOC/author/title/prose line)"
            )

    def recover_trailing_equation_numbers(self) -> None:
        """Attach a right-margin "(N)" left inside the formula text to its equation.

        Typst sets the equation number in the same maths span as the formula
        ("... 𝑐(𝛿(𝑛))(54)"), so the line-level trailing-label splitter sees no
        glyph gap and treats "(54)" as a function argument.  The formula text
        keeps the printed label; when the recovered number is the exact successor
        of the previous numbered display (and the following numbered display
        continues the run), the label is unambiguous: move it out of the LaTeX
        into ``math.number`` so the renderer prints it once, right-aligned.
        """
        previous_number = 0
        recovered = 0
        for index, block in enumerate(self.blocks):
            if block.kind != "equation":
                continue
            math = block.math if isinstance(block.math, dict) else {}
            current = str(math.get("number") or "").strip()
            if current:
                if current.isdigit():
                    previous_number = int(current)
                continue
            latex = str(math.get("latex") or "")
            match = re.search(r"\(\s*(\d{1,3})\s*\)\s*$", latex)
            if match is None:
                source_text = str(math.get("source_text") or "")
                match = TRAILING_EQNUM_RE.search(source_text)
                if match is None:
                    continue
            candidate = match.group(1)
            if not candidate.isdigit() or int(candidate) != previous_number + 1:
                continue
            next_number = ""
            for later in self.blocks[index + 1:]:
                if later.kind != "equation":
                    continue
                later_number = str((later.math or {}).get("number") or "").strip()
                if later_number:
                    next_number = later_number
                    break
            if next_number and next_number.isdigit() and int(next_number) not in (
                int(candidate) + 1,
                1,
            ):
                continue
            if match.re is not TRAILING_EQNUM_RE:
                math["latex"] = latex[: match.start()].rstrip()
            math["number"] = candidate
            previous_number = int(candidate)
            recovered += 1
            self.warnings.append(
                f"page {block.page}: recovered equation number ({candidate}) from the "
                "right-margin label left in the formula text"
            )
        if recovered:
            self.degraded.append(
                f"recovered {recovered} trailing equation number(s) from formula text"
            )

    @staticmethod
    def _equation_evidence_text(block: Block) -> str:
        math = block.math or {}
        parts = [
            str(math.get("source_text") or ""),
            str(math.get("latex") or ""),
            *[str(line) for line in (math.get("source_lines") or [])],
        ]
        return "\n".join(parts)

    def _nearest_equation_block(
        self, index: int, max_gap: float, allow_side: bool = False
    ) -> Optional[Block]:
        block = self.blocks[index]
        best: Optional[Block] = None
        best_gap: Optional[float] = None
        for direction in (-1, 1):
            cursor = index + direction
            steps = 0
            while 0 <= cursor < len(self.blocks) and steps < 3:
                candidate = self.blocks[cursor]
                if candidate.kind == "equation":
                    if candidate.page == block.page:
                        gap = self._bbox_gap(block.bbox, candidate.bbox)
                        x_overlap = self._bbox_x_overlap(block.bbox, candidate.bbox)
                        x_gap = max(
                            0.0,
                            candidate.bbox[0] - block.bbox[2],
                            block.bbox[0] - candidate.bbox[2],
                        )
                        if gap <= max_gap and (
                            x_overlap > 0 or (allow_side and x_gap <= 160.0)
                        ):
                            if best_gap is None or gap < best_gap:
                                best = candidate
                                best_gap = gap
                    break
                if candidate.kind in ("title", "authors", "abstract", "reference", "reference_heading"):
                    break
                cursor += direction
                steps += 1
        return best

    def _is_equation_label_block(self, block: Block) -> bool:
        """A small detached text block that annotates an adjacent display formula."""
        if block.kind not in ("paragraph", "other"):
            return False
        text = (block.text or "").strip()
        if not text or len(text) > 100 or CJK_RE.search(text):
            return False
        if re.search(r"[.?!;:\u3002\uff01\uff1f]", text):
            return False
        if any(glyph in text for glyph in self._BRACE_GLYPHS):
            return True
        # Annotation labels such as "(Apply Equation 1)" are parenthetical and
        # belong inside the formula display; bare prose ("where,") is not a label.
        if re.fullmatch(r"\([^()]{1,90}\)", text):
            words = re.findall(r"[A-Za-z]{2,}", text)
            return 0 < len(words) <= 8
        return False

    def absorb_equation_labels(self) -> None:
        """Absorb detached underbrace/overbrace labels into their equation block.

        ``⏟ reconstruction term``-style labels are drawn as a separate small text
        block.  When the formula's reconstruction already contains the label the
        block is redundant; otherwise the label text is appended to the equation's
        ``source_lines`` (model-repair evidence) so it becomes a proper
        ``\\underbrace{...}_{\\text{...}}`` annotation.  The block never survives as
        a standalone paragraph in the delivered paper.
        """
        if not any(block.kind == "equation" for block in self.blocks):
            return
        cleanup = self.source.setdefault("cleanup", [])
        kept: List[Block] = []
        absorbed = 0
        for index, block in enumerate(self.blocks):
            if not self._is_equation_label_block(block):
                kept.append(block)
                continue
            target = self._nearest_equation_block(index, max_gap=26.0)
            if target is None:
                kept.append(block)
                continue
            text = (block.text or "").strip()
            evidence = re.sub(r"[\s{}]+", "", self._equation_evidence_text(target).lower())
            normalized = self._normalized_math_text(text)
            if normalized and normalized in evidence:
                action = "dropped_redundant_label"
                note = "label already present in the equation evidence/LaTeX"
            else:
                source_lines = target.math.setdefault("source_lines", [])
                if text not in source_lines:
                    source_lines.append(text)
                action = "absorbed_label"
                note = "label text appended to the equation source_lines"
            cleanup.append({
                "blockId": "",
                "_block": block,
                "_into_block": target,
                "page": block.page,
                "bbox": [round(float(v), 2) for v in block.bbox],
                "text": text,
                "action": action,
                "into": "",
                "evidence": note,
            })
            absorbed += 1
        if absorbed:
            self.blocks = kept
            self.warnings.append(
                f"absorbed {absorbed} detached equation label block(s) into their formulas"
            )

    def _is_math_fragment_block(self, block: Block) -> bool:
        """A short standalone block that is only a math residue, never prose."""
        if block.kind not in ("paragraph", "other", "heading"):
            return False
        text = (block.text or "").strip()
        if not text or CJK_RE.search(text):
            return False
        pure_inline = bool(self.INLINE_PURE_RE.match(text))
        if not pure_inline and len(text) > 40:
            return False
        if block.kind == "heading" and re.fullmatch(r"\d+(?:\.\d+)*\.?", text):
            # A real section number ("3.1", "20") is never a math residue.
            return False
        # LaTeX commands are glyph names, not prose letters ("\beta" must not
        # count as the word "beta"); strip them before the prose-word test.
        plain = re.sub(r"\\[a-zA-Z]+", " ", text)
        words = re.findall(r"[A-Za-z]+", plain)
        for word in words:
            lowered = word.lower()
            if len(lowered) == 1:
                continue
            if lowered not in self._FUNC_WORDS:
                return False
        if not words and not re.search(
            r"[+\-\u2212=<>|/(){}\[\]\u03b1-\u03c9\u0391-\u03a9\d]", text
        ):
            return False
        return True

    def cleanup_fragments(self) -> None:
        """Scan and remove standalone math residues, judging their provenance.

        Before a block is removed the cleanup records where it came from and
        whether the adjacent formula would lose content:
          * ``dropped_covered``          — the residue is already inside the
            adjacent equation's source/LaTeX evidence, so dropping is lossless;
          * ``absorbed_into_equation``   — not covered: the text is appended to
            the equation's ``source_lines`` first, so the reconstruction still
            sees it (the formula cannot lose content by the removal);
          * no adjacent equation         — the block is kept and reported.
        """
        cleanup = self.source.setdefault("cleanup", [])
        kept: List[Block] = []
        dropped_covered = 0
        absorbed_into = 0
        kept_unresolved = 0
        dropped_records: List[dict] = []
        for index, block in enumerate(self.blocks):
            if not self._is_math_fragment_block(block):
                kept.append(block)
                continue
            target = self._nearest_equation_block(index, max_gap=36.0, allow_side=True)
            if target is None:
                kept.append(block)
                kept_unresolved += 1
                continue
            text = (block.text or "").strip()
            evidence = re.sub(r"[\s{}]+", "", self._equation_evidence_text(target).lower())
            normalized = self._normalized_math_text(text)
            if normalized and normalized in evidence:
                action = "dropped_covered"
                note = "residue is already covered by the adjacent equation evidence"
                dropped_covered += 1
            else:
                source_lines = target.math.setdefault("source_lines", [])
                if text not in source_lines:
                    source_lines.append(text)
                action = "absorbed_into_equation"
                note = "residue appended to equation source_lines before removal"
                absorbed_into += 1
            entry = {
                "blockId": "",
                "_block": block,
                "_into_block": target,
                "page": block.page,
                "bbox": [round(float(v), 2) for v in block.bbox],
                "text": text,
                "action": action,
                "into": "",
                "evidence": note,
            }
            cleanup.append(entry)
            dropped_records.append({
                "page": block.page,
                "bbox": list(block.bbox),
                "text": text,
            })
        if dropped_covered or absorbed_into:
            self.blocks = kept
            self.source["skipped_math_fragments"] = dropped_records
            self.warnings.append(
                f"cleaned {dropped_covered + absorbed_into} standalone math fragment block(s) "
                f"({dropped_covered} already covered by the adjacent formula, "
                f"{absorbed_into} moved into the formula evidence)"
            )
        if kept_unresolved:
            self.warnings.append(
                f"{kept_unresolved} standalone math fragment(s) had no adjacent equation; kept"
            )

    def _resolve_cleanup_ids(self) -> None:
        for entry in self.source.get("cleanup", []):
            block = entry.pop("_block", None)
            target = entry.pop("_into_block", None)
            if block is not None and not entry.get("blockId"):
                entry["blockId"] = getattr(block, "block_id", "") or ""
            if target is not None and not entry.get("into"):
                entry["into"] = getattr(target, "block_id", "") or ""

    def add_equation_context(self) -> None:
        """Copy neighbouring prose into math.context_before/after (document order)."""
        context_kinds = (
            "paragraph",
            "other",
            "heading",
            "abstract",
            "caption",
            "title",
            "reference",
            "reference_heading",
        )
        for index, block in enumerate(self.blocks):
            if block.kind != "equation" or block.math is None:
                continue
            before = ""
            for back in range(index - 1, -1, -1):
                candidate = self.blocks[back]
                if candidate.kind in context_kinds and (candidate.text or "").strip():
                    before = candidate.text.strip()[-600:]
                    break
            after = ""
            for forward in range(index + 1, len(self.blocks)):
                candidate = self.blocks[forward]
                if candidate.kind in context_kinds and (candidate.text or "").strip():
                    after = candidate.text.strip()[:600]
                    break
            block.math["context_before"] = before
            block.math["context_after"] = after

    def render_assets(self, doc) -> None:
        for block in self.blocks:
            if block.crop is None:
                continue
            page = doc[block.page - 1]
            kind = block.crop["kind"]
            prefix = {"eq": "eq", "fig": "fig", "tab": "tab"}[kind]
            filename = f"{prefix}_{block.block_id}.png"
            path = os.path.join(self.assets_dir, filename)
            rel = "assets/" + filename
            margin = 4.0 if kind != "eq" else 10.0
            if block.crop.get("margin") is not None:
                margin = float(block.crop["margin"])
            try:
                info = fl.crop_to_png(page, block.crop["rect"], path, margin=margin)
            except Exception as exc:  # noqa: BLE001
                self.warnings.append(
                    f"page {block.page}: {kind} crop failed for {block.block_id} ({exc})"
                )
                continue
            if info.width < 3 or info.height < 3:
                self.warnings.append(
                    f"page {block.page}: {kind} crop for {block.block_id} is empty"
                )
                continue
            orientation = fl.orientation_for(info.width, info.height)
            if block.math is not None:
                block.math["image"] = rel
            elif block.figure is not None:
                block.figure["image"] = rel
                block.figure["width"] = int(info.width)
                block.figure["height"] = int(info.height)
                block.figure["rotation"] = int(info.rotation)
                block.figure["orientation"] = orientation
                block.figure["dpi"] = 300
                block.figure["clipped"] = bool(info.clipped)
                if info.clipped:
                    self.warnings.append(
                        f"page {block.page}: figure {block.block_id} crop touches the page edge (may be clipped)"
                    )
            elif block.table is not None:
                block.table["image"] = rel
                block.table["width"] = int(info.width)
                block.table["height"] = int(info.height)
                block.table["rotation"] = int(info.rotation)
                block.table["orientation"] = orientation
                block.table["dpi"] = 300
                block.table["clipped"] = bool(info.clipped)
                if info.clipped:
                    self.warnings.append(
                        f"page {block.page}: table {block.block_id} crop touches the page edge (may be clipped)"
                    )
        # resolve caption block ids
        for block in self.blocks:
            ref = block.caption_ref
            if ref is None:
                continue
            if block.figure is not None:
                block.figure["caption_block_id"] = ref.block_id
            elif block.table is not None:
                block.table["caption_block_id"] = ref.block_id

    def finalize_diagnostics(self) -> None:
        """Emit honest warnings for low-confidence/sanitized math and clipping."""
        for block in self.blocks:
            if block.kind == "equation" and block.math is not None:
                issues = block.math.pop("_issues", [])
                if issues:
                    joined = "; ".join(str(item) for item in issues[:4])
                    self.warnings.append(
                        f"page {block.page}: equation {block.block_id} LaTeX was repaired/normalized ({joined}); "
                        f"confidence {block.math.get('confidence', 0):.2f}"
                    )
                if not block.math.get("katex_safe"):
                    self.warnings.append(
                        f"page {block.page}: equation {block.block_id} LaTeX is not KaTeX-safe "
                        f"(confidence {block.math.get('confidence', 0):.2f}); use the image crop"
                    )
                latex = block.math.get("latex", "")
                if any(ord(ch) > 127 for ch in latex):
                    self.warnings.append(
                        f"page {block.page}: equation {block.block_id} LaTeX still contains non-ASCII glyphs"
                    )
                if block.math.get("confidence", 0) >= 0.5 and not block.math.get("katex_safe"):
                    block.math["confidence"] = 0.35
        if self.inline_issues:
            unique = sorted({issue.split(":")[0] for issue in self.inline_issues})
            examples = "; ".join(list(dict.fromkeys(self.inline_issues))[:3])
            self.warnings.append(
                f"{len(self.inline_issues)} inline math segment(s) were repaired or kept as plain text "
                f"to stay KaTeX-safe ({', '.join(unique[:3])}; e.g. {examples[:240]})"
            )

    # -- glossary -----------------------------------------------------------

    def build_glossary(self) -> None:
        text_parts: List[str] = []
        for block in self.blocks:
            if block.kind in ("title", "abstract", "heading", "paragraph"):
                if block.text:
                    text_parts.append(block.text)
        corpus = " ".join(text_parts)
        corpus = re.sub(r"\\\(.*?\\\)", " ", corpus)
        corpus = re.sub(r"\\[a-zA-Z]+", " ", corpus)
        corpus = re.sub(r"[`*_{}\\]", " ", corpus)
        word_re = re.compile(r"[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*")
        words = [w for w in word_re.findall(corpus)]
        lowered = [w.lower() for w in words]
        counts: Counter = Counter()
        surface: Dict[str, str] = {}
        for word, low in zip(words, lowered):
            if len(word) < 3 and not (len(word) >= 2 and word.isupper()):
                continue
            if low in STOPWORDS or low in GENERIC_ACADEMIC:
                continue
            if re.fullmatch(r"[0-9]+", word):
                continue
            counts[low] += 1
            if low not in surface or (word.isupper() and not surface[low].isupper()):
                surface[low] = word
        # bigrams
        bigrams: Counter = Counter()
        bigram_surface: Dict[str, str] = {}
        for i in range(len(words) - 1):
            a, b = words[i], words[i + 1]
            la, lb = a.lower(), b.lower()
            if len(a) < 3 or len(b) < 3:
                continue
            if la in STOPWORDS or lb in STOPWORDS:
                continue
            if la in GENERIC_ACADEMIC or lb in GENERIC_ACADEMIC:
                continue
            key = f"{la} {lb}"
            bigrams[key] += 1
            bigram_surface.setdefault(key, f"{a} {b}")
        candidates: List[Tuple[float, int, str, str]] = []
        for term, count in counts.items():
            if count < 3:
                continue
            candidates.append((float(count), count, surface[term], term))
        for key, count in bigrams.items():
            if count < 3:
                continue
            candidates.append((count * 1.3, count, bigram_surface[key], key))
        candidates.sort(key=lambda item: (-item[0], -item[1], item[2]))
        if len(candidates) < 8:
            # relax thresholds rather than return too few terms
            for term, count in counts.items():
                if count >= 2 and term not in {c[3] for c in candidates}:
                    candidates.append((float(count), count, surface[term], term))
            for key, count in bigrams.items():
                if count >= 2 and key not in {c[3] for c in candidates}:
                    candidates.append((count * 1.3, count, bigram_surface[key], key))
            candidates.sort(key=lambda item: (-item[0], -item[1], item[2]))
        glossary: List[dict] = []
        seen: set = set()
        for _score, _count, display, key in candidates:
            if display in seen:
                continue
            seen.add(display)
            context = self._glossary_context(key, text_parts)
            glossary.append({"term": display, "count": int(_count), "context": context})
            if len(glossary) >= 40:
                break
        self.glossary = glossary

    def _glossary_context(self, term: str, parts: Sequence[str]) -> str:
        pattern = re.compile(r"(?<![A-Za-z0-9])" + re.escape(term) + r"(?![A-Za-z0-9])", re.I)
        for part in parts:
            match = pattern.search(part)
            if not match:
                continue
            start = max(0, match.start() - 160)
            end = min(len(part), match.end() + 200)
            snippet = part[start:end]
            sentences = re.split(r"(?<=[.!?。！？])\s+", snippet)
            best = snippet.strip()
            for sentence in sentences:
                if pattern.search(sentence):
                    best = sentence.strip()
                    break
            return best[:220]
        return ""

    # -- output -------------------------------------------------------------

    # -- PT-06: reading style per block -------------------------------------

    def _style_body_metrics(self) -> Tuple[float, float]:
        """``(bodySize, bodyLeading)`` in pt for the whole document.

        Body size is the character-weighted mode of the paragraph/abstract/other
        span sizes (rounded to half a point, contract §5); the leading comes from
        the per-page estimator collected while parsing (median over pages).
        """
        sizes: Counter = Counter()
        for block in self.blocks:
            if block.kind not in ("paragraph", "abstract", "other"):
                continue
            for line in block.lines or []:
                for span in line.spans:
                    text = (span.text or "").strip()
                    if not text or float(span.size) <= 0:
                        continue
                    sizes[round(float(span.size) * 2) / 2] += len(text)
        body_size = 0.0
        if sizes:
            # (count, -size): deterministic tie-break towards the smaller size.
            body_size = float(max(sizes, key=lambda size: (sizes[size], -size)))
        if body_size <= 0:
            estimates = [stats[0] for stats in self.page_body_stats.values() if stats[0] > 0]
            body_size = _median_style(estimates) if estimates else 0.0
        if body_size <= 0:
            body_size = 10.0
        leadings = [stats[1] for stats in self.page_body_stats.values() if stats[1] > 0]
        body_leading = _median_style(leadings) if leadings else 1.25 * body_size
        return float(body_size), float(body_leading)

    def _style_lines(self, block: Block) -> List[pp.Line]:
        """Block lines usable for style, in reading order, same page preferred."""
        lines = [line for line in (block.lines or []) if (line.text or "").strip()]
        if not lines:
            return []
        same_page = [line for line in lines if int(line.page_no) == int(block.page)]
        chosen = same_page or lines
        return sorted(chosen, key=lambda line: (line.page_no, line.y0, line.x0))

    def _style_flow_key(self, block: Block) -> Tuple[int, float, float]:
        """``(columnIndex, flowLeft, flowRight)`` for a block's column.

        Contract §5: the block column is the column rectangle with the largest
        x-overlap with the block bbox; a block that spans the page content width
        (full-width title/figure/abstract) uses the page content bounds and the
        pseudo-column ``-1``. A single-column page uses one flow (``-2``) so
        vertical spacing is still measured between adjacent blocks.
        """
        x0, _y0, x1, _y1 = block.bbox
        columns = self._style_columns(int(block.page))
        if not columns:
            return (-2, float(x0), float(x1))
        content_left = min(float(column[0]) for column in columns)
        content_right = max(float(column[1]) for column in columns)
        if len(columns) == 1:
            # One flow: vertical spacing between adjacent blocks stays measurable.
            return (-2, content_left, content_right)
        content_width = content_right - content_left
        if content_width > 0 and (float(x1) - float(x0)) >= 0.75 * content_width:
            return (-1, content_left, content_right)
        best_index = 0
        best_overlap = -1.0
        for index, (left, right) in enumerate(columns):
            overlap = max(0.0, min(float(x1), float(right)) - max(float(x0), float(left)))
            if overlap > best_overlap:
                best_overlap = overlap
                best_index = index
        left, right = columns[best_index]
        return (best_index, float(left), float(right))

    def _style_columns(self, page_no: int) -> List[Tuple[float, float]]:
        """Column bounds for one page: the reading-order layout, widened when a
        narrow (5-12pt) gutter hid a real two-column layout from the generic
        detector. Never affects reading order -- style measurement only."""
        layout = self.page_layouts.get(page_no)
        columns: List[Tuple[float, float]] = (
            [(float(left), float(right)) for left, right in layout.columns]
            if layout is not None and layout.columns
            else []
        )
        if len(columns) > 1:
            return columns
        width = self.page_widths.get(page_no) or (
            max((column[1] for column in columns), default=0.0)
        )
        detected = detect_style_columns(self.page_kept_lines.get(page_no) or [], width)
        if detected:
            return detected
        return columns

    def _style_align(
        self,
        block: Block,
        lines: Sequence[pp.Line],
        flow_left: float,
        flow_right: float,
    ) -> str:
        """Deterministic alignment from geometry (contract §5)."""
        # Display equations are centered by construction; their bounding box
        # usually includes the right-aligned equation number, which would defeat
        # a bbox-center test (contract §4.3 rule 2: equation -> center).
        if block.kind == "equation":
            return "center"
        # Reference entries are left-aligned (hanging indent); a line fragment
        # touching the right margin must never turn the reference right-aligned.
        if block.kind in ("reference", "reference_heading"):
            return "left"
        flow_width = flow_right - flow_left
        if flow_width <= 0:
            flow_width = max(1.0, float(block.bbox[2]) - float(block.bbox[0]))
        block_left, block_right = float(block.bbox[0]), float(block.bbox[2])
        block_center = (block_left + block_right) / 2.0
        flow_center = (flow_left + flow_right) / 2.0
        # Centered short blocks: title/authors/heading/caption/equation/front
        # matter (contract §5: |block center - column center| <= 6% column width).
        if block.kind in _STYLE_CENTER_KINDS:
            if (
                (block_right - block_left) <= 1.02 * flow_width + 1.0
                and abs(block_center - flow_center) <= 0.06 * flow_width
            ):
                return "center"
            return "left"
        if len(lines) < 2:
            return "left"
        left_edges = sorted(float(line.x0) for line in lines)
        right_edges = sorted(float(line.x1) for line in lines)
        # The first line may carry the paragraph indent; measure the body edge.
        body_lefts = left_edges[1:] if len(left_edges) > 2 else left_edges
        body_left = _median_style(body_lefts)
        body_right = _median_style(right_edges)
        tolerance = max(1.5, 0.02 * flow_width)
        left_ok = abs(body_left - flow_left) <= tolerance
        right_ok = abs(body_right - flow_right) <= tolerance
        if block.kind in _STYLE_JUSTIFY_KINDS and left_ok and right_ok:
            return "justify"
        if right_ok and not left_ok:
            return "right"
        return "left"

    def _style_for_block(
        self,
        block: Block,
        body_size: float,
        body_leading: float,
        flow: Tuple[int, float, float],
    ) -> dict:
        """One block's style; measurable fields override the kind fallback."""
        _column, flow_left, flow_right = flow
        style = infer_block_style(block.kind, block.level)
        lines = self._style_lines(block)
        if not lines:
            # figure/table (no text layer) and any line-less block keep the
            # contract kind defaults; numbers still normalised/clamped.
            style["lineHeight"] = _round_style(
                _clamp_style(
                    body_leading / body_size if body_size else _DEFAULT_LINE_HEIGHT,
                    1.0,
                    2.4,
                )
            )
            return style
        base_sizes: List[float] = []
        total_chars = 0
        bold_chars = 0
        italic_chars = 0
        for line in lines:
            base = 0.0
            try:
                base = float(line.metrics().base_size)
            except Exception:  # noqa: BLE001 - metrics is best effort
                base = 0.0
            if base <= 0:
                base = pp.median_span_size(line)
            if base > 0:
                base_sizes.append(base)
            for span in line.spans:
                text = (span.text or "").strip()
                if not text:
                    continue
                count = len(text)
                total_chars += count
                flags = int(getattr(span, "flags", 0) or 0)
                if flags & 16:  # PyMuPDF bold flag
                    bold_chars += count
                if flags & 2:  # PyMuPDF italic flag
                    italic_chars += count
        block_size = _median_style(base_sizes) or body_size
        ratio = block_size / body_size if body_size > 0 else 1.0
        style["size"] = _round_style(_clamp_style(ratio, 0.65, 2.6))
        if total_chars:
            style["weight"] = "bold" if bold_chars / total_chars >= 0.6 else "normal"
            style["italic"] = bool(italic_chars / total_chars >= 0.6)
        align = self._style_align(block, lines, flow_left, flow_right)
        style["align"] = align
        em = block_size if block_size > 0 else body_size
        first_indent = 0.0
        left_indent = 0.0
        if align in ("left", "justify") and block.kind in _STYLE_INDENT_KINDS and em > 0:
            block_left = min(float(line.x0) for line in lines)
            if len(lines) >= 2 and _style_starts_paragraph(block.text):
                # Relative to the block's own left edge: a wholly indented block
                # carries its offset in leftIndent, never twice in firstIndent.
                first_x0 = float(lines[0].x0)
                indent = (first_x0 - block_left) / em
                # Clear indentation relative to the column, inside the range real
                # paragraphs use: a larger offset is a flow artefact, not a
                # paragraph first-line indent (contract §5 asks for the paragraph
                # indent, not a fragment's x offset).
                if indent > 0.35 and indent <= 3.0 and (first_x0 - flow_left) > 0.35 * em:
                    first_indent = _clamp_style(indent, 0.0, 3.0)
            left_indent = _clamp_style((block_left - flow_left) / em, 0.0, 8.0)
        style["firstIndent"] = _round_style(first_indent)
        style["leftIndent"] = _round_style(left_indent)
        gaps: List[float] = []
        for previous, following in zip(lines, lines[1:]):
            if int(previous.page_no) != int(following.page_no):
                continue
            gap = float(following.baseline) - float(previous.baseline)
            if gap > 0.3 * body_size:
                gaps.append(gap)
        if gaps:
            line_height = _median_style(gaps) / body_size
        else:
            line_height = body_leading / body_size if body_size > 0 else _DEFAULT_LINE_HEIGHT
        style["lineHeight"] = _round_style(_clamp_style(line_height, 1.0, 2.4))
        if block.kind in _STYLE_LIST_KINDS:
            list_kind, list_marker = detect_list_marker(block.text)
            style["listKind"] = list_kind
            style["listMarker"] = list_marker
        return style

    def _apply_style_spacing(
        self,
        index: int,
        body_size: float,
        flows: Sequence[Tuple[int, float, float]],
    ) -> None:
        """Measure spaceBefore/After against same-page/same-column neighbours."""
        block = self.blocks[index]
        style = block.style
        if style is None or body_size <= 0:
            return
        before = float(style.get("spaceBefore", 0.0))
        after = float(style.get("spaceAfter", 0.0))
        if index > 0:
            previous = self.blocks[index - 1]
            if (
                int(previous.page) == int(block.page)
                and flows[index - 1][0] == flows[index][0]
            ):
                gap = float(block.bbox[1]) - float(previous.bbox[3])
                if gap >= 0:
                    before = _clamp_style(gap / body_size, 0.0, 4.0)
        if index + 1 < len(self.blocks):
            following = self.blocks[index + 1]
            if (
                int(following.page) == int(block.page)
                and flows[index + 1][0] == flows[index][0]
            ):
                gap = float(following.bbox[1]) - float(block.bbox[3])
                if gap >= 0:
                    after = _clamp_style(gap / body_size, 0.0, 4.0)
        style["spaceBefore"] = _round_style(before)
        style["spaceAfter"] = _round_style(after)

    def compute_styles(self) -> None:
        """Additive per-block ``style`` + ``source.bodySize/bodyLeading``.

        Any failure (single block or the whole pass) falls back to the contract
        kind defaults and records a warning; extraction never fails because of
        the style field.
        """
        try:
            body_size, body_leading = self._style_body_metrics()
            flows = [self._style_flow_key(block) for block in self.blocks]
            for index, block in enumerate(self.blocks):
                try:
                    block.style = self._style_for_block(
                        block, body_size, body_leading, flows[index]
                    )
                except Exception:  # noqa: BLE001 - one block must not fail the pass
                    self.style_warnings += 1
                    block.style = infer_block_style(block.kind, block.level)
            for index in range(len(self.blocks)):
                try:
                    self._apply_style_spacing(index, body_size, flows)
                except Exception:  # noqa: BLE001 - spacing is best effort
                    self.style_warnings += 1
            for block in self.blocks:
                block.style = self._normalize_style(
                    block.style, infer_block_style(block.kind, block.level)
                )
            self.source["bodySize"] = _round_style(body_size)
            self.source["bodyLeading"] = _round_style(body_leading)
            if self.style_warnings:
                self.warnings.append(
                    f"{self.style_warnings} block(s) fell back to the default reading style"
                )
        except Exception as error:  # noqa: BLE001 - style is additive only
            self.warnings.append(f"reading styles skipped ({error})")
            # Keep the additive contract even on a catastrophic style failure:
            # every block gets a legal default style and the document keeps its
            # bodySize/bodyLeading audit fields.
            try:
                body_size, body_leading = self._style_body_metrics()
            except Exception:  # noqa: BLE001 - audit values are best effort
                body_size, body_leading = 10.0, 12.0
            self.source["bodySize"] = _round_style(body_size)
            self.source["bodyLeading"] = _round_style(body_leading)
            for block in self.blocks:
                block.style = self._normalize_style(
                    block.style, infer_block_style(block.kind, block.level)
                )

    @staticmethod
    def _normalize_style(style: Optional[dict], fallback: dict) -> dict:
        """Final clamp/validate pass so every emitted style is in contract range."""
        source = style if isinstance(style, dict) else {}
        normalized = {
            "size": _round_style(
                _clamp_style(_as_float(source.get("size"), fallback["size"]), 0.65, 2.6)
            ),
            "weight": "bold" if source.get("weight") == "bold" else "normal",
            "italic": bool(source.get("italic", fallback["italic"])),
            "align": (
                source.get("align")
                if source.get("align") in STYLE_ALIGNS
                else fallback["align"]
            ),
            "firstIndent": _round_style(
                # Extraction records real paragraph indents only: <=3em. The
                # reader host still accepts up to 6em for compatibility (§4.3).
                _clamp_style(
                    _as_float(source.get("firstIndent"), fallback["firstIndent"]), 0.0, 3.0
                )
            ),
            "leftIndent": _round_style(
                _clamp_style(
                    _as_float(source.get("leftIndent"), fallback["leftIndent"]), 0.0, 8.0
                )
            ),
            "lineHeight": _round_style(
                _clamp_style(
                    _as_float(source.get("lineHeight"), fallback["lineHeight"]), 1.0, 2.4
                )
            ),
            "spaceBefore": _round_style(
                _clamp_style(
                    _as_float(source.get("spaceBefore"), fallback["spaceBefore"]), 0.0, 4.0
                )
            ),
            "spaceAfter": _round_style(
                _clamp_style(
                    _as_float(source.get("spaceAfter"), fallback["spaceAfter"]), 0.0, 4.0
                )
            ),
            "listKind": (
                source.get("listKind")
                if source.get("listKind") in STYLE_LIST_KINDS
                else "none"
            ),
            "listMarker": "",
        }
        if normalized["listKind"] != "none":
            marker = str(source.get("listMarker") or "")
            normalized["listMarker"] = marker[:16]
            if not normalized["listMarker"]:
                normalized["listKind"] = "none"
        return normalized

    def build_payload(self) -> dict:
        # Mechanically remove runs of standalone non-prose fragments that sit
        # between real text blocks. Besides line-wrapped sub/superscripts such
        # as two consecutive "\(i\)" lines, this catches equation numbers,
        # control-only remnants and bare numeric table scraps. A run is safe to
        # drop only when both flanks are substantial text/display content, so
        # genuine prose is preserved.
        def fragment_only(item) -> bool:
            if getattr(item, "kind", "") not in ("paragraph", "other"):
                return False
            text = (getattr(item, "text", "") or "").strip()
            if not text:
                return True
            if len(text) > 80:
                return False
            # A block containing any letter (Latin or CJK) is treated as content.
            return not any(ch.isalpha() for ch in text)

        math_only = fragment_only
        text_ok = lambda item: bool(item) and len((getattr(item, "text", "") or "").strip()) > 20
        kept = []
        dropped = []
        index = 0
        while index < len(self.blocks):
            block = self.blocks[index]
            if not math_only(block):
                kept.append(block)
                index += 1
                continue
            end = index
            while end < len(self.blocks) and math_only(self.blocks[end]):
                end += 1
            previous = kept[-1] if kept else None
            following = self.blocks[end] if end < len(self.blocks) else None
            if text_ok(previous) and text_ok(following):
                for fragment in self.blocks[index:end]:
                    dropped.append({
                        "page": getattr(fragment, "page", None),
                        "bbox": list(getattr(fragment, "bbox", []) or []),
                        "text": (getattr(fragment, "text", "") or "").strip(),
                    })
                index = end
                continue
            kept.append(block)
            index += 1
        self.blocks = kept
        if dropped:
            warnings = self.source.setdefault("warnings", [])
            warnings.append(f"dropped {len(dropped)} orphan non-prose fragment block(s)")
            self.source["skipped_math_fragments"] = dropped
        blocks = [block.to_json() for block in self.blocks]
        return {
            "schema_version": SCHEMA_VERSION,
            "source": self.source,
            "pages": self.pages_meta,
            "blocks": blocks,
            "glossary_candidates": getattr(self, "glossary", []),
        }

    def _validate_asset(
        self, label: str, payload: dict, out_dir: str
    ) -> tuple:
        """Open an asset PNG and check its dimensions/orientation metadata."""
        image = payload.get("image", "")
        if not image or not os.path.isfile(os.path.join(out_dir, image)):
            raise RuntimeError(f"missing {label} image")
        path = os.path.join(out_dir, image)
        pix = fitz.Pixmap(path)
        width = payload.get("width")
        height = payload.get("height")
        if not isinstance(width, int) or not isinstance(height, int):
            raise RuntimeError(f"bad {label} pixel size metadata")
        if (pix.width, pix.height) != (width, height):
            raise RuntimeError(
                f"{label} pixel size mismatch: metadata {width}x{height} "
                f"vs image {pix.width}x{pix.height}"
            )
        rotation = payload.get("rotation")
        if rotation not in (0, 90, 180, 270):
            raise RuntimeError(f"bad {label} rotation: {rotation!r}")
        orientation = payload.get("orientation")
        expected = fl.orientation_for(pix.width, pix.height)
        if orientation != expected:
            raise RuntimeError(
                f"{label} orientation mismatch: {orientation!r} vs {expected!r}"
            )
        return pix.width, pix.height

    def _degrade_or_raise(self, message: str) -> None:
        """Tolerant mode records a contract defect instead of aborting extraction.

        Data-integrity invariants stay hard errors; layout/caption artefacts are
        reported in ``source.degraded`` (and the job warnings) so the job can run
        and the verifiers can still judge the output.
        """
        if self.tolerant:
            if message not in self.degraded:
                self.degraded.append(message)
            return
        raise RuntimeError(message)

    def repair_contract_issues(self, payload: dict) -> None:
        """Repair known layout artefacts in place before writing the payload.

        - pure inline-math paragraphs are merged into an adjacent text block
          (or reclassified as ``other``) instead of aborting;
        - leaked footnote URLs are stripped from a paragraph;
        - table captions are synced with / attached to a caption block where
          possible, otherwise the defect is recorded.
        Every change is appended to ``source.degraded`` and job warnings.
        """
        blocks = payload.get("blocks", [])
        if not blocks:
            return
        pure_inline_re = re.compile(r"^(?:\\\(.*?\\\)\s*)+$", re.S)
        placeholder_re = re.compile(r"^\s*<.*>\s*$", re.S)

        # 1) pure inline-math paragraphs: merge into a neighbour, else reclassify.
        index = 0
        while index < len(blocks):
            block = blocks[index]
            if block.get("kind") != "paragraph":
                index += 1
                continue
            text = (block.get("text") or "").strip()
            if not text or not pure_inline_re.match(text):
                index += 1
                continue
            inners = re.findall(r"\\\((.*?)\\\)", text, re.S)
            if inners and all(placeholder_re.match(item) for item in inners):
                index += 1
                continue
            substantive = any(
                len(re.sub(r"[\\\s{}]", "", item)) > 3 for item in inners
            )
            if substantive:
                # Derivation lines made only of inline maths are legitimate
                # content, but they are not prose: keeping them as
                # ``paragraph`` misrepresents them (the contract forbids a
                # paragraph that is nothing but inline formulas).  ``other``
                # renders exactly the same text and keeps the LaTeX.
                block["kind"] = "other"
                self.degraded.append(
                    f"kept inline-math paragraph {block.get('id')} in the text flow "
                    f"as other (rendered inline)"
                )
                index += 1
                continue
            merged_into = None
            for direction in (-1, 1):
                neighbor_index = index + direction
                if not (0 <= neighbor_index < len(blocks)):
                    continue
                neighbor = blocks[neighbor_index]
                if neighbor.get("kind") not in ("paragraph", "other", "caption"):
                    continue
                neighbor_text = (neighbor.get("text") or "").strip()
                if not neighbor_text:
                    continue
                if direction < 0:
                    neighbor["text"] = neighbor_text + " " + text
                else:
                    neighbor["text"] = text + " " + neighbor_text
                merged_into = neighbor.get("id")
                del blocks[index]
                break
            if merged_into:
                self.degraded.append(
                    f"merged pure inline-math paragraph {block.get('id')} into {merged_into}"
                )
                continue
            block["kind"] = "other"
            self.degraded.append(
                f"reclassified pure inline-math paragraph {block.get('id')} as other (text kept)"
            )
            index += 1

        by_id = {block.get("id"): block for block in blocks}

        # 2) footnote URLs leaked into a paragraph: strip the leaked URL text.
        footnote_urls: set[str] = set()
        for block in blocks:
            if block.get("kind") != "footnote":
                continue
            for match in re.findall(r"https?://[^\s)\]}>\"']+", block.get("text") or "", re.I):
                footnote_urls.add(match.rstrip(".,;:'\"").lower())
        for block in blocks:
            if block.get("kind") != "paragraph":
                continue
            text = (block.get("text") or "").strip()
            if not text:
                continue
            leaked = [
                url for url in re.findall(r"https?://[^\s)\]}>\"']+", text, re.I)
                if url.rstrip(".,;:'\"").lower() in footnote_urls
            ]
            if not leaked:
                continue
            cleaned = text
            for url in leaked:
                cleaned = cleaned.replace(url, " ")
            cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
            if cleaned:
                block["text"] = cleaned
                self.degraded.append(
                    f"stripped leaked footnote URL(s) from paragraph {block.get('id')}"
                )
            else:
                block["kind"] = "other"
                self.degraded.append(
                    f"reclassified URL-only paragraph {block.get('id')} as other (text kept)"
                )

        # 3) figure/table captions: sync with the referenced caption block or
        #    attach the nearest caption block on the same page.
        #
        # A multi-panel figure legitimately has one caption for several panels
        # (and PyMuPDF/pdffigures split panels into separate image blocks), so
        # several containers may reference the *same* caption block.  The
        # visible caption text is never duplicated: no synthetic caption block
        # is created and no existing block is rewritten, the containers simply
        # carry the caption text/ID of the block that renders it.
        caption_blocks = [block for block in blocks if block.get("kind") == "caption"]

        def _bbox_of(candidate: dict) -> List[float]:
            raw = candidate.get("bbox") or [0, 0, 0, 0]
            return [float(raw[0]), float(raw[1]), float(raw[2]), float(raw[3])]

        def _vertical_gap(rect: List[float], cap_rect: List[float]) -> float:
            if rect[3] <= cap_rect[1]:
                return cap_rect[1] - rect[3]
            if cap_rect[3] <= rect[1]:
                return rect[1] - cap_rect[3]
            return 0.0

        for block in blocks:
            kind = block.get("kind")
            if kind not in ("table", "figure"):
                continue
            info = block.get("table") if kind == "table" else block.get("figure")
            if not isinstance(info, dict):
                continue
            caption = re.sub(r"\s+", " ", (info.get("caption") or "")).strip()
            cap_block = by_id.get(info.get("caption_block_id") or "")
            if cap_block is not None and cap_block.get("kind") != "caption":
                cap_block = None
            if cap_block is not None:
                cap_text = re.sub(r"\s+", " ", (cap_block.get("text") or "")).strip()
                if cap_text and cap_text != caption:
                    info["caption"] = cap_text
                    self.degraded.append(
                        f"synced {kind} {block.get('id')} caption from caption block {cap_block.get('id')}"
                    )
                    caption = cap_text
            if cap_block is None or not caption:
                bbox = _bbox_of(block)
                page_captions = [
                    other
                    for other in caption_blocks
                    if other.get("page") == block.get("page")
                    and len(re.sub(r"\s+", " ", (other.get("text") or "")).strip()) >= 12
                ]
                candidate = None
                best_gap = None
                for other in page_captions:
                    text = re.sub(r"\s+", " ", (other.get("text") or "")).strip()
                    gap = _vertical_gap(bbox, _bbox_of(other))
                    if best_gap is None or gap < best_gap:
                        best_gap, candidate = gap, other
                # A page with a single caption has no pairing ambiguity (a
                # composite figure's panels share it), so it may be farther
                # than the tight same-figure window.
                max_gap = 220.0 if len(page_captions) > 1 else 520.0
                if candidate is not None and best_gap is not None and best_gap <= max_gap:
                    cap_block = candidate
                    info["caption_block_id"] = candidate.get("id")
                    info["caption"] = re.sub(
                        r"\s+", " ", (candidate.get("text") or "")
                    ).strip()
                    caption = info["caption"]
                    self.degraded.append(
                        f"attached nearest caption block {candidate.get('id')} to {kind} {block.get('id')} "
                        f"(shared caption, gap {best_gap:.0f}pt)"
                    )
            if len(caption) < 12:
                self.degraded.append(
                    f"{kind} {block.get('id')} caption missing/too short (kept the crop)"
                )

        if self.degraded:
            payload.setdefault("source", {})
            existing = list(payload["source"].get("warnings") or [])
            payload["source"]["warnings"] = existing + [
                "tolerant extraction: " + entry for entry in self.degraded
            ]
            payload["source"]["degraded"] = list(self.degraded)
            self.warnings.extend(
                "tolerant extraction: " + entry for entry in self.degraded
            )

    def write_and_validate(self, payload: dict) -> None:
        out_path = os.path.join(self.out_dir, "extraction.json")
        text = json.dumps(payload, ensure_ascii=False, indent=1, allow_nan=False)
        with open(out_path, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.write("\n")
        # re-load and validate the contract invariants
        with open(out_path, "r", encoding="utf-8") as handle:
            loaded = json.load(handle)
        if loaded.get("schema_version") != SCHEMA_VERSION:
            raise RuntimeError("schema_version mismatch")
        pages = loaded.get("pages", [])
        if not pages:
            raise RuntimeError("no pages in payload")
        for page in pages:
            if int(page.get("rotation", 0)) not in (0, 90, 180, 270):
                raise RuntimeError(f"bad page rotation: {page.get('rotation')!r}")
        ids = [block["id"] for block in loaded.get("blocks", [])]
        if len(ids) != len(set(ids)):
            raise RuntimeError("duplicate block ids")
        # Dropping orphan math fragments intentionally leaves gaps in the
        # original id sequence; ids must stay unique and monotonically ordered so
        # references remain stable.
        try:
            numbers = [int(block_id[1:]) for block_id in ids]
        except (TypeError, ValueError):
            raise RuntimeError("block ids are not bNNNN values") from None
        if numbers != sorted(set(numbers)):
            raise RuntimeError("block ids are not stable/ordered")
        for block in loaded.get("blocks", []):
            for value in block.get("bbox", []):
                if not isinstance(value, (int, float)) or not math.isfinite(value):
                    raise RuntimeError(f"non-finite bbox in {block['id']}")
            if block["kind"] == "equation":
                math_dict = block.get("math") or {}
                image = math_dict.get("image", "")
                if not image or not os.path.isfile(os.path.join(self.out_dir, image)):
                    raise RuntimeError(f"missing equation image for {block['id']}")
                conf = math_dict.get("confidence", 0)
                if not isinstance(conf, (int, float)) or not math.isfinite(conf) or not 0 <= conf <= 1:
                    raise RuntimeError(f"bad confidence in {block['id']}")
                latex = math_dict.get("latex", "")
                if not isinstance(latex, str):
                    raise RuntimeError(f"bad latex in {block['id']}")
                if any(ord(ch) > 127 for ch in latex):
                    raise RuntimeError(f"non-ASCII latex in {block['id']}")
                problems = mc.validate_latex(latex) if latex else ["empty latex"]
                if not problems and not math_dict.get("katex_safe"):
                    raise RuntimeError(f"katex_safe flag wrong for {block['id']}")
                if problems and math_dict.get("katex_safe"):
                    raise RuntimeError(f"katex_safe flag wrong for {block['id']}")
                if conf >= 0.5 and problems:
                    raise RuntimeError(
                        f"high-confidence equation {block['id']} has unparseable LaTeX"
                    )
                number = math_dict.get("number", "")
                if not isinstance(number, str):
                    raise RuntimeError(f"bad math.number in {block['id']}")
                if number and not re.fullmatch(r"\d{1,3}", number):
                    raise RuntimeError(f"bad math.number format in {block['id']}")
                source_text = math_dict.get("source_text", "")
                if not isinstance(source_text, str):
                    raise RuntimeError(f"bad math.source_text in {block['id']}")
                source_lines = math_dict.get("source_lines", [])
                if not isinstance(source_lines, list) or any(
                    not isinstance(line, str) for line in source_lines
                ):
                    raise RuntimeError(f"bad math.source_lines in {block['id']}")
                for field_name in ("context_before", "context_after"):
                    value = math_dict.get(field_name, "")
                    if not isinstance(value, str):
                        raise RuntimeError(f"bad math.{field_name} in {block['id']}")
                    if len(value) > 600:
                        raise RuntimeError(f"math.{field_name} too long in {block['id']}")
            if block["kind"] == "figure":
                self._validate_asset("figure", block.get("figure") or {}, self.out_dir)
            if block["kind"] == "table":
                table_dict = block.get("table") or {}
                self._validate_asset("table", table_dict, self.out_dir)
                rows = table_dict.get("rows", [])
                if not isinstance(rows, list) or any(not isinstance(row, list) for row in rows):
                    raise RuntimeError(f"bad table rows in {block['id']}")
                if not isinstance(table_dict.get("html", ""), str):
                    raise RuntimeError(f"bad table html in {block['id']}")

        # --- inline math must be whole; verbatim blocks must be well formed --
        pure_inline_re = re.compile(r"^(?:\\\(.*?\\\)\s*)+$", re.S)
        placeholder_inline_re = re.compile(r"^\s*<.*>\s*$", re.S)
        for block in loaded.get("blocks", []):
            if block.get("kind") == "paragraph":
                stripped = (block.get("text") or "").strip()
                if stripped and pure_inline_re.match(stripped):
                    inners = re.findall(r"\\\((.*?)\\\)", stripped, re.S)
                    # Prompt templates legitimately carry a line that is only a
                    # placeholder such as "\(<post>\)"; only orphan formula
                    # fragments (the page-break defect) are rejected.
                    substantive = any(
                        len(re.sub(r"[\\\s{}]", "", item)) > 3 for item in inners
                    )
                    if not substantive and not all(
                        placeholder_inline_re.match(item) for item in inners
                    ):
                        # Only tiny orphan fragments are defects; a derivation
                        # line of inline maths renders inline and is kept.
                        self._degrade_or_raise(
                            f"orphan inline-math fragment paragraph in {block['id']}: {stripped[:60]!r}"
                        )
            if block.get("kind") in ("paragraph", "other", "caption", "heading", "abstract"):
                text_value = block.get("text") or ""
                opens = len(re.findall(r"\\\(", text_value))
                closes = len(re.findall(r"\\\)", text_value))
                if opens != closes:
                    raise RuntimeError(
                        f"unbalanced inline math in {block['id']}: {opens} open vs {closes} close"
                    )
            if block.get("kind") == "code":
                text_value = block.get("text") or ""
                if "\n" not in text_value:
                    raise RuntimeError(f"code block lost line structure in {block['id']}")
                if block.get("code_lang") not in ("python", "code"):
                    raise RuntimeError(f"bad code_lang in {block['id']}")
            if block.get("kind") == "footnote":
                if not (block.get("text") or "").strip():
                    raise RuntimeError(f"empty footnote block in {block['id']}")
        # Footnote URLs must not leak into body paragraphs.  A body paragraph
        # may legitimately start with its own URL (data/code availability lines),
        # so only a URL that also appears in a footnote block counts as leakage.
        footnote_urls: set[str] = set()
        for block in loaded.get("blocks", []):
            if block.get("kind") != "footnote":
                continue
            for match in re.findall(r"https?://[^\s)\]}>\"']+", block.get("text") or "", re.I):
                footnote_urls.add(match.rstrip(".,;:'\"").lower())
        for block in loaded.get("blocks", []):
            if block.get("kind") != "paragraph":
                continue
            text_value = (block.get("text") or "").strip()
            if not re.match(r"^(?:\\\(\d+\\\)|\(\d+\)|\d+)?\s*https?://", text_value):
                continue
            leaked = [
                url for url in re.findall(r"https?://[^\s)\]}>\"']+", text_value, re.I)
                if url.rstrip(".,;:'\"").lower() in footnote_urls
            ]
            if leaked:
                self._degrade_or_raise(f"footnote URL leaked into paragraph {block['id']}")

        # --- caption integrity: complete captions, never leaked into body ---- #
        blocks = loaded.get("blocks", [])
        by_id = {block.get("id"): block for block in blocks}
        body_text = re.sub(
            r"\s+",
            " ",
            " \n".join(
                block.get("text") or ""
                for block in blocks
                if block.get("kind") in ("paragraph", "heading", "abstract", "other")
            ),
        ).strip().lower()
        for block in blocks:
            if block.get("kind") != "caption":
                continue
            caption = re.sub(r"\s+", " ", (block.get("text") or "")).strip()
            if len(caption) < 12:
                self._degrade_or_raise(f"caption text too short in {block.get('id')}")
            if re.search(r"[A-Za-z]-$", caption):
                self._degrade_or_raise(
                    f"caption appears truncated in {block.get('id')}: {caption[-40:]!r}"
                )
        for block in blocks:
            if block.get("kind") != "table":
                continue
            table_dict = block.get("table") or {}
            caption = re.sub(r"\s+", " ", (table_dict.get("caption") or "")).strip()
            if len(caption) < 12:
                self._degrade_or_raise(f"table caption missing/too short for {block['id']}")
            cap_block = by_id.get(table_dict.get("caption_block_id") or "")
            if cap_block is None or cap_block.get("kind") != "caption":
                self._degrade_or_raise(f"table caption block missing for {block['id']}")
            else:
                cap_block_text = re.sub(r"\s+", " ", (cap_block.get("text") or "")).strip()
                if cap_block_text != caption:
                    self._degrade_or_raise(f"table caption mismatch for {block['id']}")
            if re.search(r"[A-Za-z]-$", caption):
                self._degrade_or_raise(
                    f"table caption appears truncated for {block['id']}: {caption[-40:]!r}"
                )
            tail = caption[-60:].lower()
            if len(tail) >= 30 and tail in body_text:
                self._degrade_or_raise(
                    f"table caption leaked into body text for {block['id']}: {tail!r}"
                )

    def report(self, payload: dict) -> None:
        kinds = Counter(block["kind"] for block in payload["blocks"])
        eq_conf = [
            block["math"]["confidence"]
            for block in payload["blocks"]
            if block["kind"] == "equation"
        ]
        eq_safe = sum(
            1
            for block in payload["blocks"]
            if block["kind"] == "equation" and block["math"].get("katex_safe")
        )
        rotations = Counter(page.get("rotation", 0) for page in payload["pages"])
        orientations = Counter(
            (block.get("figure") or block.get("table") or {}).get("orientation", "")
            for block in payload["blocks"]
            if block["kind"] in ("figure", "table")
        )
        print(f"{PROGRESS} wrote {os.path.join(self.out_dir, 'extraction.json')}")
        print(
            f"{PROGRESS} blocks: {len(payload['blocks'])} "
            + ", ".join(f"{k}={v}" for k, v in sorted(kinds.items()))
        )
        print(
            f"{PROGRESS} equations={len(eq_conf)}"
            + (f" (mean confidence {sum(eq_conf)/len(eq_conf):.2f}, katex_safe={eq_safe})" if eq_conf else "")
            + f", figures={kinds.get('figure', 0)}, tables={kinds.get('table', 0)}, "
            f"glossary_terms={len(payload['glossary_candidates'])}, warnings={len(self.warnings)}"
        )
        eq_blocks = [block for block in payload["blocks"] if block["kind"] == "equation"]
        numbered = sum(1 for block in eq_blocks if (block.get("math") or {}).get("number"))
        with_lines = sum(1 for block in eq_blocks if (block.get("math") or {}).get("source_lines"))
        print(
            f"{PROGRESS} equation metadata: numbered={numbered}/{len(eq_blocks)}, "
            f"source_lines={with_lines}/{len(eq_blocks)}"
        )
        print(
            f"{PROGRESS} page rotations: {dict(sorted(rotations.items()))}; "
            f"asset orientations: {dict(sorted((k, v) for k, v in orientations.items() if k))}"
        )
        if self.source.get("title"):
            print(f"{PROGRESS} title: {self.source['title']}")
        if self.source.get("authors"):
            print(f"{PROGRESS} authors: {', '.join(self.source['authors'][:8])}")
        if self.sample_inline:
            sample = self.sample_inline
            if len(sample) > 220:
                sample = sample[:220] + "..."
            print(f"{PROGRESS} sample inline math paragraph: {sample}")
        if self.degraded:
            print(f"{PROGRESS} tolerant repairs: {len(self.degraded)} (see source.degraded)")
            for entry in self.degraded[:5]:
                print(f"{PROGRESS}   - {entry}")


def fallback_text_extract(pdf_path: str, out_dir: str) -> bool:
    """Last-resort plain text-layer extraction when layout processing crashes.

    One paragraph block per PyMuPDF text block. Quality is explicitly degraded
    (no layout/equation classification), but the job can still translate and
    render instead of refusing the paper. Scanned pages without a text layer
    still yield nothing here; that remains an OCR boundary, not a layout guard.
    """
    try:
        import fitz  # PyMuPDF
    except ImportError:
        return False
    try:
        os.makedirs(os.path.join(out_dir, "assets"), exist_ok=True)
        doc = fitz.open(pdf_path)
        pages_meta: List[dict] = []
        blocks: List[dict] = []
        counter = 0
        for page in doc:
            pages_meta.append(
                {
                    "number": page.number + 1,
                    "width": round(float(page.rect.width), 2),
                    "height": round(float(page.rect.height), 2),
                    "rotation": int(page.rotation or 0),
                    "display_width": round(float(page.rect.width), 2),
                    "display_height": round(float(page.rect.height), 2),
                }
            )
            for raw in page.get_text("blocks"):
                if len(raw) < 5:
                    continue
                text = str(raw[4] or "").strip()
                if not text:
                    continue
                counter += 1
                blocks.append(
                    {
                        "id": f"b{counter:04d}",
                        "kind": "paragraph",
                        "page": page.number + 1,
                        "bbox": [round(float(value), 2) for value in raw[:4]],
                        "text": text,
                    }
                )
        page_count = len(pages_meta)
        doc.close()
        warning = (
            "tolerant fallback: layout extraction failed; used plain text-layer blocks "
            "(no equation/figure/table classification)"
        )
        payload = {
            "schema_version": SCHEMA_VERSION,
            "source": {
                "path": os.path.abspath(pdf_path),
                "page_count": page_count,
                "title": os.path.splitext(os.path.basename(pdf_path))[0],
                "authors": [],
                "abstract": "",
                "warnings": [warning],
                "degraded": [warning],
            },
            "pages": pages_meta,
            "blocks": blocks,
            "glossary_candidates": [],
        }
        with open(
            os.path.join(out_dir, "extraction.json"), "w", encoding="utf-8", newline="\n"
        ) as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=1, allow_nan=False)
            handle.write("\n")
        print(f"{PROGRESS} warning: {warning}")
        return True
    except Exception as fallback_error:  # noqa: BLE001 - last resort must not raise
        print(f"{PROGRESS} fallback extraction failed: {fallback_error}", file=sys.stderr)
        return False


def main(argv: Sequence[str]) -> int:
    args = [value for value in argv[1:] if value != "--strict"]
    strict = len(args) != len(argv[1:])
    if len(args) != 2:
        print(
            f"usage: {sys.executable} {os.path.basename(sys.argv[0])} <input.pdf> <out-dir> [--strict]",
            file=sys.stderr,
        )
        return 1
    try:
        extractor = Extractor(args[0], args[1], tolerant=not strict)
        return extractor.run()
    except Exception as exc:  # noqa: BLE001 - CLI boundary
        import traceback

        traceback.print_exc()
        print(f"{PROGRESS} error: {exc}", file=sys.stderr)
        if strict:
            # --strict is a development gate: a contract/hard-invariant failure
            # must surface as a non-zero exit, never as a silent plain-text
            # fallback payload (which would make the failure look like a PASS).
            print(
                f"{PROGRESS} error: strict mode refuses the plain-text fallback; "
                f"extraction contract failed",
                file=sys.stderr,
            )
            return 1
        # A layout/heuristic crash must not make the paper untranslatable: fall
        # back to plain text-layer blocks so the job can still run (degraded).
        if os.path.isfile(args[0]) and fallback_text_extract(args[0], args[1]):
            return 0
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
