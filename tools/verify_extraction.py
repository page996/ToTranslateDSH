#!/usr/bin/env python3
"""Verify the extractor output of a paper-translator job.

Permanent regression tool for the real extraction contract: every display
equation carries KaTeX-valid LaTeX and its own evidence, inline maths stays
balanced, verbatim code/footnote blocks are well formed, and figure/table
captions are paired.  Run it on a job's extraction.json after a real job (or
after an offline `extract_paper.py` run).

Usage:
  python tools/verify_extraction.py <extraction.json|job-dir>
      [--expect-equations N] [--expect-numbered M]
      [--expect-code N] [--expect-footnotes N]
      [--expect-tables N] [--expect-figures N]
      [--quiet]

`--quiet` prints only the PASS/FAIL verdict (failure details are printed first
when the check fails), which is how the host job stores its automatic result.

Exit code 0 = all checks passed; 1 = at least one failure (details printed).
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
from typing import Any

# Font classification is a pure function of python/mathconv.py.  Importing it
# here makes the TeX-Gyre / STIX-Two-Text regression (every prose paragraph
# wrapped in one giant \(...\) maths run) permanently checkable without a job
# fixture: the checker runs from the plugin's tools/ directory, so ../python is
# always next to it.
_PYTHON_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "python"
)
if _PYTHON_DIR not in sys.path:
    sys.path.insert(0, _PYTHON_DIR)
try:
    import mathconv
except Exception:  # noqa: BLE001 - reported as a failed check, never a crash
    mathconv = None

NUMBERED_RE = re.compile(r"^\d{1,3}$")
PURE_INLINE_RE = re.compile(r"^(?:\\\(.*?\\\)\s*)+$", re.S)
PLACEHOLDER_RE = re.compile(r"^\s*<.*>\s*$", re.S)
URL_RE = re.compile(r"https?://[^\s)\]}>\"']+", re.I)
INLINE_RE = re.compile(r"\\\((.*?)\\\)", re.S)
LATEX_COMMAND_RE = re.compile(r"\\[A-Za-z]+")
WORD_RE = re.compile(r"[A-Za-z]{3,}")
KEPT_INLINE_RE = re.compile(
    r"(?:kept inline-math paragraph|reclassified pure inline-math paragraph) ([\w-]+)"
)
# Fonts the extractor must classify as TeX *text* faces (their glyphs typeset
# prose).  They all used to match a broad "TEX"/"STIX" maths hint.
TEXT_FONT_CASES = (
    "TeXGyrePagella-Regular",
    "TeXGyreTermes-Regular",
    "TeXGyreHeros-Regular",
    "TeXGyreBonum-Regular",
    "TeXGyreSchola-Regular",
    "TeXGyreAdventor-Regular",
    "TeXGyreChorus",
    "TeXGyreCursor",
    "STIXTwoText",
    "STIXTwoText-Italic",
    "STIXGeneral",
    "LatinModernRoman10-Regular",
    "CMR10",
    "CMBX12",
    "CMTI10",
)
# Fonts the extractor must classify as maths (strong evidence must win over the
# text-family protection: TeXGyrePagellaMath contains "TEX").
MATH_FONT_CASES = (
    "TeXGyrePagellaMath",
    "TeXGyreTermesMath",
    "LatinModernMath",
    "LMMathItalic10-Regular",
    "STIXTwoMath",
    "NewCMMath-Book",
    "CMMI10",
    "CMSY10",
    "CMEX10",
    "CMBSY10",
    "MSAM10",
    "MSBM10",
    "EUFM10",
    "XITSMath-Regular",
    "AsanaMath",
)
# A run of consecutive \mathrm{word} groups is how prose captured as maths
# renders.  The catastrophic TeX-Gyre bug produced hundreds of blocks with long
# chains ("\mathrm{Modern} \mathrm{software} \mathrm{from} ..."), so the
# regression only fails on *monster* chains: several prose stopwords inside a
# run of at least eight \mathrm words.  Short runs (a math label, a variable
# name) stay warnings.
PROSE_MATH_CHAIN_RE = re.compile(r"(?:\\mathrm\{[A-Za-z][A-Za-z'\-]*\}\s*){8,}")
PROSE_MATH_WORD_RE = re.compile(r"\\mathrm\{([A-Za-z][A-Za-z'\-]*)\}")
PROSE_MATH_CHAIN_STOPWORDS = 4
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
    """.split()
)
# Extracted-prose share regression: the TeX-Gyre bug turned 566 body paragraphs
# into kind="other" maths fragments.  Only a payload where "other" dominates the
# translatable prose (>=100 other blocks and prose below half of them) is a
# collapse; ordinary derivation-heavy papers stay below the floor.
OTHER_BLOCK_FLOOR = 100
PROSE_OTHER_RATIO = 0.5
# Fraction of display equations whose text layer reads as prose/TOC line.  A
# handful of legitimately odd formulas is tolerated; a systematic misdetection
# (144 "equations" of which 11 were prose in the broken run) is a failure.
EQUATION_PROSE_SHARE_LIMIT = 0.05
# Math vocabulary that may legitimately appear as lowercase words inside inline
# maths; anything else is a prose word that was captured as maths.
MATH_WORD_WHITELIST = frozenset(
    """
    log exp max min sup inf lim sin cos tan cot sec csc sinh cosh tanh
    det dim arg rank tr diag softmax relu sigmoid var cov std mean sum
    prod int frac sqrt text mathrm mathcal mathbb mathbf left right cdot
    times quad qquad theta phi psi beta alpha gamma delta epsilon lambda
    sigma omega mu nu rho tau eta xi zeta kappa iota pi ref data model
    policy reward loss prob likelihood init where
    """.split()
)
# Minimum text volume for a real paper payload.  The previous floor (pages>0,
# blocks>0) still accepted a crafted 1-page/1-block/1-word payload, so a
# collapsed extraction could be certified; real papers in the corpus carry
# >=28k characters in >=98 blocks (slices >=hundreds).
def _finite_number(value: Any) -> bool:
    """True for a finite int/float (JSON non-finite values must never pass)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value))


MIN_TEXT_CHARS = 500

# Review-fix contract (PLUGIN-REVIEW-FIX-01): layout cleanup and equation
# grouping semantics.  A removed block must record why it was removed and where
# its content went; an unnumbered continuation line must be merged into its
# numbered formula; a long abstract must be a real translatable block.
CLEANUP_ACTIONS = frozenset({
    "absorbed_label",
    "dropped_redundant_label",
    "absorbed_into_equation",
    "dropped_covered",
})
CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
MATH_FUNC_WORDS = frozenset(
    """
    log lg ln exp sin cos tan cot sec csc max min lim sup inf det tr arg mod
    dim ker deg gcd st
    """.split()
)
MATH_SYMBOL_RE = re.compile(
    r"[+\-\u2212=<>|/(){}\[\]\u03b1-\u03c9\u0391-\u03a9]"
)


def normalize_math_text(text: str) -> str:
    """Lowercase, drop LaTeX commands/space so evidence matching is robust."""
    value = str(text or "").lower()
    value = re.sub(r"\\[a-zA-Z]+", " ", value)
    return re.sub(r"[\s{}$\\|]", "", value)


def equation_evidence(block: dict) -> str:
    math = block.get("math") if isinstance(block.get("math"), dict) else {}
    parts = [
        str(math.get("source_text") or ""),
        str(math.get("latex") or ""),
        *[str(line) for line in (math.get("source_lines") or [])],
    ]
    return "\n".join(parts)


def bbox_gap(a, b) -> float:
    ax1, ay1, ax2, ay2 = [float(v) for v in (list(a) + [0, 0, 0, 0])[:4]]
    bx1, by1, bx2, by2 = [float(v) for v in (list(b) + [0, 0, 0, 0])[:4]]
    if by1 >= ay2:
        return by1 - ay2
    if ay1 >= by2:
        return ay1 - by2
    return 0.0


def bbox_x_overlap(a, b) -> float:
    ax1, _, ax2, _ = [float(v) for v in (list(a) + [0, 0, 0, 0])[:4]]
    bx1, _, bx2, _ = [float(v) for v in (list(b) + [0, 0, 0, 0])[:4]]
    return min(ax2, bx2) - max(ax1, bx1)


def is_math_fragment_block(block: dict) -> bool:
    """Short standalone block that is only a math residue (never prose)."""
    kind = str(block.get("kind") or "")
    if kind not in {"paragraph", "other", "heading"}:
        return False
    text = str(block.get("text") or "").strip()
    if not text or len(text) > 40 or CJK_RE.search(text):
        return False
    if kind == "heading" and re.fullmatch(r"\d+(?:\.\d+)*\.?", text):
        return False
    plain = re.sub(r"\\[a-zA-Z]+", " ", text)
    words = re.findall(r"[A-Za-z]+", plain)
    for word in words:
        lowered = word.lower()
        if len(lowered) == 1:
            continue
        if lowered not in MATH_FUNC_WORDS:
            return False
    if not words and not MATH_SYMBOL_RE.search(text):
        return False
    return True


def prose_math_chain_count(text: str) -> int:
    """Number of monster ``\\mathrm{word}`` chains that read as prose sentences."""
    hits = 0
    for match in PROSE_MATH_CHAIN_RE.finditer(str(text or "")):
        words = [
            word.lower() for word in PROSE_MATH_WORD_RE.findall(match.group(0))
        ]
        stopwords = sum(1 for word in words if word in PROSE_STOPWORDS)
        if stopwords >= PROSE_MATH_CHAIN_STOPWORDS:
            hits += 1
    return hits


def equation_text_prose_evidence(block: dict) -> list[str]:
    """Prose stopwords of a display equation whose text layer carries no maths.

    Mirrors the extractor's prose-equation demotion rule: a formula needs maths
    evidence (maths glyphs, a relation/operator or a maths-font span) and the
    check here can only see the text layer, so a text layer without any maths
    glyph/structure that reads like a sentence was never a formula.
    """
    math = block.get("math") if isinstance(block.get("math"), dict) else {}
    text = str(math.get("source_text") or "")
    if mathconv is not None:
        glyphs = mathconv.math_glyph_count(text)
        structure = mathconv.has_structure_char(text)
    else:
        glyphs = sum(1 for char in text if char in MATH_SYMBOL_RE.pattern)
        structure = bool(re.search(r"[=<>+\-\u2212\u00b1\u00d7\u00f7\u2192\u21a6\u21c0]", text))
    if glyphs >= 2 or structure:
        return []
    return [
        token
        for token in re.findall(r"[A-Za-z]{2,}", text)
        if token.islower() and token in PROSE_STOPWORDS
    ]



def normalize_url(url: str) -> str:
    """Strip trailing punctuation so a body URL matches its footnote occurrence."""
    return url.rstrip(".,;:'\"").lower()


def load_extraction(target: str) -> tuple[dict[str, Any], str]:
    if os.path.isdir(target):
        path = os.path.join(target, "extraction.json")
    else:
        path = target
    with open(path, encoding="utf-8") as handle:
        payload = json.load(handle)
    if not isinstance(payload, dict) or not isinstance(payload.get("blocks"), list):
        raise SystemExit(f"invalid extraction payload: {path}")
    return payload, path


def main(argv: list[str]) -> int:
    if len(argv) < 2 or argv[1] in {"-h", "--help"}:
        print(__doc__)
        return 0
    target = argv[1]
    expects: dict[str, int] = {}
    quiet = False
    index = 2
    while index < len(argv):
        flag = argv[index]
        if flag == "--quiet":
            quiet = True
            index += 1
            continue
        if not flag.startswith("--expect-") or index + 1 >= len(argv):
            print(f"unknown argument: {flag}")
            return 2
        key = flag[len("--expect-"):].replace("-", "_")
        expects[key] = int(argv[index + 1])
        index += 2

    extraction, path = load_extraction(target)
    blocks = extraction["blocks"]
    failures: list[str] = []
    checks = 0

    def check(condition: bool, message: str) -> None:
        nonlocal checks
        checks += 1
        if not condition:
            failures.append(message)

    # Minimum-content gate: an empty/plain-text payload must FAIL.  Without it
    # the contract is satisfiable vacuously ("PASS (2 checks)") by the zero-page
    # and crash fallback paths, so a PASS would not prove that a paper was
    # extracted at all.
    pages = extraction.get("pages")
    check(isinstance(pages, list) and len(pages) > 0, "payload has no pages")
    check(len(blocks) > 0, "payload has no blocks")
    # Content floor: one block / a handful of characters is a collapsed
    # extraction, not a paper.  The old floor accepted a crafted one-block
    # payload (independent verifier §7.1/7.2).  Real papers carry >=28k chars.
    text_chars = sum(
        len(str(block.get("text") or "").strip())
        for block in blocks
        if isinstance(block, dict)
    )
    check(
        text_chars >= MIN_TEXT_CHARS,
        f"payload carries only {text_chars} characters of text (extraction collapsed)",
    )
    check(len(blocks) >= 2, "payload has a single block (extraction collapsed)")

    # ---- table-of-contents entries (structural contract) -------------------
    # A toc_entry has no dot-leader text (the renderer draws the leader) and no
    # printed page number in `text`; the number/level/page live in their own
    # fields so the title can be translated without touching the structure.
    for block in blocks:
        if not isinstance(block, dict) or str(block.get("kind")) != "toc_entry":
            continue
        block_id = str(block.get("id") or "?")
        text = str(block.get("text") or "").strip()
        check(bool(text), f"{block_id}: toc_entry has empty title text")
        check(
            "\n" not in text and not re.search(r"(?:\s*\.){4,}\s*\d+\s*$", text),
            f"{block_id}: toc_entry title still carries dot leaders/page number",
        )
        toc_page = str(block.get("toc_page") or "").strip()
        check(
            bool(re.fullmatch(r"\d{1,3}", toc_page)),
            f"{block_id}: toc_entry toc_page is not a 1-3 digit page number: {toc_page!r}",
        )
        level = block.get("level")
        check(
            isinstance(level, int) and 1 <= level <= 4,
            f"{block_id}: toc_entry level is not 1-4: {level!r}",
        )

    # ---- PT-06: per-block reading style (ReaderModelV2 §4.3 / extraction §5) --
    # The style field is additive: legacy extractions without it stay valid.  If
    # ANY block carries a style (i.e. this extraction is from the styled
    # extractor), every block must carry one, and every value must be a clamped
    # number/enum from the contract so the reader can trust it without guessing.
    style_source = extraction.get("source") if isinstance(extraction.get("source"), dict) else {}
    styled_blocks = [
        block for block in blocks
        if isinstance(block, dict) and isinstance(block.get("style"), dict)
    ]
    if styled_blocks:
        style_aligns = {"left", "justify", "center", "right"}
        style_weights = {"normal", "bold"}
        style_list_kinds = {"none", "bullet", "ordered"}
        style_required = (
            "size", "weight", "italic", "align", "firstIndent", "leftIndent",
            "lineHeight", "spaceBefore", "spaceAfter", "listKind", "listMarker",
        )
        check(
            len(styled_blocks) == len(blocks),
            f"{len(blocks) - len(styled_blocks)} block(s) carry no style in a styled extraction",
        )
        body_size = style_source.get("bodySize")
        body_leading = style_source.get("bodyLeading")
        check(
            _finite_number(body_size) and float(body_size) > 0,
            f"source.bodySize is missing/invalid: {body_size!r}",
        )
        check(
            _finite_number(body_leading) and float(body_leading) > 0,
            f"source.bodyLeading is missing/invalid: {body_leading!r}",
        )
        style_failures: list[str] = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            block_id = block.get("id")
            style = block.get("style")
            if not isinstance(style, dict):
                continue
            missing = [key for key in style_required if key not in style]
            if missing:
                style_failures.append(f"{block_id}: style misses {','.join(missing)}")
                continue
            for key, low, high in (
                ("size", 0.65, 2.6),
                ("firstIndent", 0.0, 6.0),
                ("leftIndent", 0.0, 8.0),
                ("lineHeight", 1.0, 2.4),
                ("spaceBefore", 0.0, 4.0),
                ("spaceAfter", 0.0, 4.0),
            ):
                value = style.get(key)
                if not _finite_number(value):
                    style_failures.append(
                        f"{block_id}: style.{key} is not a finite number ({value!r})"
                    )
                elif not low <= float(value) <= high:
                    style_failures.append(
                        f"{block_id}: style.{key}={value} outside [{low}, {high}]"
                    )
                elif round(float(value), 3) != float(value):
                    style_failures.append(
                        f"{block_id}: style.{key}={value} has more than 3 decimals"
                    )
            if style.get("weight") not in style_weights:
                style_failures.append(f"{block_id}: bad style.weight {style.get('weight')!r}")
            if not isinstance(style.get("italic"), bool):
                style_failures.append(f"{block_id}: style.italic is not boolean")
            if style.get("align") not in style_aligns:
                style_failures.append(f"{block_id}: bad style.align {style.get('align')!r}")
            list_kind = style.get("listKind")
            list_marker = style.get("listMarker")
            if list_kind not in style_list_kinds:
                style_failures.append(f"{block_id}: bad style.listKind {list_kind!r}")
            elif not isinstance(list_marker, str):
                style_failures.append(f"{block_id}: style.listMarker is not a string")
            elif list_kind == "none" and list_marker:
                style_failures.append(
                    f"{block_id}: style.listMarker set while listKind is none"
                )
            elif list_kind != "none" and not list_marker:
                style_failures.append(
                    f"{block_id}: listKind {list_kind} has no listMarker"
                )
        check(
            not style_failures,
            "invalid reading style(s): " + "; ".join(style_failures[:6]),
        )
        # Contract §5 acceptance: a detected title is set larger than body text.
        title_sizes = [
            float(block["style"].get("size", 0))
            for block in blocks
            if isinstance(block, dict)
            and block.get("kind") == "title"
            and isinstance(block.get("style"), dict)
        ]
        if title_sizes:
            check(
                max(title_sizes) > 1.02,
                f"title block style.size is not larger than body text: {max(title_sizes)}",
            )

    # ---- font classification regression (root cause of unreadable output) --
    # TeX Gyre / Latin Modern / STIX Two Text body fonts embed "TEX"/"STIX" in
    # their family name; treating them as maths wrapped every prose paragraph in
    # one giant \(...\) run.  These are pure-function checks: no fixture needed.
    if mathconv is None:
        check(
            False,
            "python/mathconv.py is not importable; font classification cannot be verified",
        )
    else:
        for font_name in TEXT_FONT_CASES:
            check(
                mathconv.is_text_font(font_name),
                f"font classifier: {font_name!r} must be a TeX text face",
            )
            check(
                not mathconv.is_math_font(font_name),
                f"font classifier: {font_name!r} must not be a maths face",
            )
        for font_name in MATH_FONT_CASES:
            check(
                mathconv.is_math_font(font_name),
                f"font classifier: {font_name!r} must be a maths face",
            )
            check(
                not mathconv.is_text_font(font_name),
                f"font classifier: {font_name!r} must not be a TeX text face",
            )

    # `source.degraded` is the extractor's own record of tolerated layout
    # defects; the contract must read it, otherwise a catastrophic fallback or a
    # silently demoted equation looks like a clean extraction.
    source_meta = extraction.get("source") if isinstance(extraction.get("source"), dict) else {}
    degraded_records = [str(item) for item in (source_meta.get("degraded") or [])]
    degraded_text = " ".join(degraded_records).lower()
    fallback_markers = (
        "tolerant fallback",
        "plain text-layer blocks",
        "layout extraction failed",
    )
    check(
        not any(marker in degraded_text for marker in fallback_markers),
        "extraction used the plain-text layout fallback (no layout/equation/figure extraction)",
    )
    demoted_records = [
        record for record in degraded_records if "demoted to other" in record.lower()
    ]
    check(
        not demoted_records,
        "display equation demoted to 'other' (unparseable KaTeX)"
        + (f": {demoted_records[0][:160]}" if demoted_records else ""),
    )
    kept_inline_ids = {
        match
        for record in degraded_records
        for match in KEPT_INLINE_RE.findall(record)
    }
    # Title cleanliness: the page-1 "Abstract" heading must never be glued onto
    # the title, and a title must never be a prose \(\mathrm{...}\) run.
    source_title = str(source_meta.get("title") or "").strip()
    if source_title:
        check(
            not re.search(
                r"(?:\s+|^)(?:abstract|摘\s*要)\s*$|\\mathrm\{abstract\}",
                source_title,
                re.I,
            ),
            f"source.title swallowed the Abstract heading: {source_title[:100]!r}",
        )
        check(
            "\\mathrm" not in source_title and "\\(" not in source_title,
            "source.title is LaTeX-wrapped prose (font classification broken): "
            f"{source_title[:100]!r}",
        )
    math_warnings: list[str] = []

    by_kind: dict[str, list[dict[str, Any]]] = {}
    for block in blocks:
        by_kind.setdefault(str(block.get("kind")), []).append(block)

    # ---- prose captured as maths (TeX-Gyre font-bug signature) -------------
    prose_blocks = len(by_kind.get("paragraph", [])) + len(by_kind.get("abstract", []))
    other_blocks = by_kind.get("other", [])
    check(
        not (
            len(other_blocks) >= OTHER_BLOCK_FLOOR
            and prose_blocks < PROSE_OTHER_RATIO * len(other_blocks)
        ),
        f"prose collapsed into maths fragments: {len(other_blocks)} 'other' blocks vs "
        f"only {prose_blocks} prose paragraph(s)",
    )
    for block in blocks:
        kind = str(block.get("kind"))
        if kind not in {
            "paragraph", "abstract", "heading", "caption", "title", "other",
            "reference", "footnote", "toc_entry",
        }:
            continue
        chains = prose_math_chain_count(str(block.get("text") or ""))
        if chains:
            check(
                False,
                f"{block.get('id')}: {chains} prose sentence(s) captured as inline "
                "maths (long \\mathrm{word} chain)",
            )

    equations = by_kind.get("equation", [])
    numbers: list[str] = []
    number_items: list[tuple[int, str, str, int, float]] = []  # (value, id, signature, page, y0)
    equation_prose_blocks: list[tuple[str, list[str], str]] = []
    for block in equations:
        block_id = block.get("id", "?")
        math = block.get("math") if isinstance(block.get("math"), dict) else {}
        latex = str(math.get("latex") or "").strip()
        source_lines = math.get("source_lines")
        number = str(math.get("number") or "").strip()
        confidence = math.get("confidence")
        check(bool(latex), f"{block_id}: equation has no LaTeX")
        check(not re.search(r"\\tag\s*\{", latex), f"{block_id}: LaTeX contains \\tag")
        check(latex.isascii() or not latex, f"{block_id}: LaTeX is not ASCII")
        check(bool(math.get("katex_safe")), f"{block_id}: katex_safe is false")
        check(
            number == "" or bool(NUMBERED_RE.match(number)),
            f"{block_id}: equation number is not a plain positive integer: {number!r}",
        )
        if number and NUMBERED_RE.match(number):
            numbers.append(number)
            signature = re.sub(r"\s+", "", str(math.get("source_text") or ""))
            bbox = block.get('bbox') if isinstance(block.get('bbox'), list) else [0, 0, 0, 0]
            number_items.append((
                int(number), block_id, signature,
                int(block.get('page') or 0), float(bbox[1] if len(bbox) > 1 else 0),
            ))
        check(
            isinstance(source_lines, list) and bool(source_lines),
            f"{block_id}: math.source_lines missing (model-repair evidence)",
        )
        if isinstance(source_lines, list):
            check(
                all(isinstance(line, str) for line in source_lines),
                f"{block_id}: math.source_lines must be strings",
            )
        for field in ("context_before", "context_after"):
            value = math.get(field, "")
            check(isinstance(value, str) and len(value) <= 600, f"{block_id}: bad math.{field}")
        if isinstance(confidence, (int, float)):
            check(0.0 <= float(confidence) <= 1.0, f"{block_id}: confidence out of range")
        prose_evidence = equation_text_prose_evidence(block)
        if prose_evidence:
            equation_prose_blocks.append(
                (block_id, prose_evidence, str(math.get("source_text") or ""))
            )
    # A display equation is a formula, not a sentence/TOC row.  A handful of odd
    # formulas is tolerated; a systematic misdetection (the broken run had 11)
    # means the display-equation detector is firing on prose again.
    if equations:
        prose_share = len(equation_prose_blocks) / len(equations)
        check(
            not (
                len(equation_prose_blocks) >= 3
                and prose_share > EQUATION_PROSE_SHARE_LIMIT
            ),
            f"{len(equation_prose_blocks)}/{len(equations)} display equations read as "
            f"prose/TOC lines ({prose_share:.0%}, limit {EQUATION_PROSE_SHARE_LIMIT:.0%}): "
            + "; ".join(
                f"{block_id} {prose[:4]!r}"
                for block_id, prose, _text in equation_prose_blocks[:3]
            ),
        )
    # Equation numbers are the labels printed in the source document, not a
    # completeness invariant: a paper may leave some displays unnumbered, and
    # appendices / supplements commonly restart their numbering (SIREN: body
    # 1..10 then appendix 1..26) or restate a previous equation under its
    # original number (Flow Matching restates Eq. 15 in the appendix).  The
    # contract therefore checks what is actually wrong in extraction:
    #   - a duplicate number whose equation text differs from the earlier one,
    #   - a number that decreases without starting a new run at 1,
    # and reports gaps/restarts as informational warnings instead of failures.
    # This keeps the real defects (merged/split/mis-attributed numbers) while a
    # legitimate document-scoped numbering scheme is not rejected.
    numbering_warnings: list[str] = []
    run_seen: dict[int, str] = {}
    previous: int | None = None
    previous_page = -1
    previous_y = -1.0
    runs = 0
    # In-order run tracking for the closed numbering-gap rule: a gap is a real
    # extraction defect when a later label continues the same run ("1,2,4,5"),
    # because a printed equation was missed; a gap that ends the run (or follows
    # a restart/restatement) stays a warning.  `previous` cannot be used for
    # this because out-of-order restatements/pairs move it backwards.
    last_seq_value: int | None = None
    open_gaps: list[tuple[int, int, str]] = []
    for value, block_id, signature, page, y0 in number_items:
        def accept(current: int) -> None:
            nonlocal previous, previous_page, previous_y
            previous = current
            previous_page = page
            previous_y = y0
        # Document-scoped numbering: an appendix/supplement may restart at (1)
        # on a later page.  A mid-run repeat on the same page is a real defect.
        if previous is not None and value <= previous and value == 1 and page > previous_page:
            runs += 1
            run_seen = {1: signature}
            numbering_warnings.append(
                f"{block_id}: numbering restarts at (1) on page {page} (document-scoped numbering accepted)"
            )
            accept(value)
            last_seq_value = value
            open_gaps.clear()
            continue
        if (
            previous is not None
            and value <= previous
            and page == previous_page
            and y0 > 0
            and previous_y > 0
            and abs(y0 - previous_y) <= 6.0
        ):
            # Two labels printed on the same baseline group (side-by-side
            # derivation/annotation layout): document order is ambiguous, so the
            # pair is reported but not treated as a decreasing sequence.  It also
            # must not move the in-order run pointer.
            numbering_warnings.append(
                f"{block_id}: equation ({value}) printed beside ({previous}) on the same baseline"
            )
            accept(value)
            continue
        if previous is not None and value <= previous:
            if value in run_seen:
                if (
                    signature
                    and run_seen[value]
                    and signature == run_seen[value]
                    and page != previous_page
                ):
                    numbering_warnings.append(
                        f"{block_id}: equation ({value}) restates the same source equation; duplicate label accepted"
                    )
                    accept(value)
                    continue
                failures.append(f"{block_id}: duplicate numbered equation ({value}) with different content")
                accept(value)
                continue
            failures.append(
                f"{block_id}: equation number {value} follows {previous} without a numbering restart"
            )
            accept(value)
            continue
        # In-order run: this is where a gap means a missing printed display.
        if last_seq_value is not None:
            if value > last_seq_value + 1:
                open_gaps.append((last_seq_value, value, block_id))
                numbering_warnings.append(
                    f"{block_id}: numbering gap after ({last_seq_value}) -> ({value})"
                )
            elif value == last_seq_value + 1 and open_gaps:
                for gap_previous, gap_value, _gap_block in open_gaps:
                    failures.append(
                        f"{_gap_block}: numbering gap after ({gap_previous}) -> ({gap_value}) "
                        f"continues at ({value}); a printed equation is missing"
                    )
                open_gaps.clear()
        if last_seq_value is None:
            if value != 1:
                numbering_warnings.append(f"numbering starts at ({value}) instead of (1)")
        if last_seq_value is None or value > last_seq_value:
            last_seq_value = value
        accept(value)
        run_seen.setdefault(value, signature)
    if numbering_warnings:
        for warning in numbering_warnings[:12]:
            print(f"  warn: {warning}")

    # Inline maths must stay whole; a paragraph may not be a bare formula
    # fragment (page-break defect) unless it is a prompt placeholder such as
    # "\(<post>\)".
    # A body URL is only a defect when it is a footnote URL that leaked into the
    # body; real papers legitimately cite URLs in paragraphs.
    footnote_urls: set[str] = set()
    for block in by_kind.get("footnote", []):
        for url in URL_RE.findall(str(block.get("text") or "")):
            footnote_urls.add(normalize_url(url))
    for block in blocks:
        kind = block.get("kind")
        if kind not in {"paragraph", "heading", "caption", "abstract", "other", "toc_entry"}:
            continue
        block_id = str(block.get("id") or "?")
        text = str(block.get("text") or "")
        opens = len(re.findall(r"\\\(", text))
        closes = len(re.findall(r"\\\)", text))
        check(opens == closes, f"{block_id}: unbalanced inline math ({opens}/{closes})")
        if text.strip() and PURE_INLINE_RE.match(text.strip()):
            inners = INLINE_RE.findall(text)
            placeholder_only = bool(inners) and all(
                PLACEHOLDER_RE.match(inner) for inner in inners
            )
            if kind == "paragraph":
                check(
                    placeholder_only,
                    f"{block_id}: pure inline-math paragraph left in the body",
                )
            elif not placeholder_only:
                # The extractor keeps substantive derivation lines in the flow
                # as `other` (rendered inline) instead of failing.  That is
                # legitimate, but it must not become a silent bypass of the
                # pure-inline check: a substantive relabelling has to be
                # recorded in source.degraded, and prose captured as maths is
                # surfaced.  Short isolated fragments (page-edge notations such
                # as "\(y,y'\in J\)") are `other` by construction, not
                # reclassified paragraphs, so the record is required only for
                # substantive blocks.
                if len(text.strip()) > 40:
                    check(
                        block_id in kept_inline_ids,
                        f"{block_id}: pure inline-math 'other' block has no source.degraded "
                        f"record (silent reclassification)",
                    )
                unknown: set[str] = set()
                for inner in inners:
                    plain = LATEX_COMMAND_RE.sub(" ", inner)
                    plain = re.sub(r"[{}_^$]", " ", plain)
                    for word in WORD_RE.findall(plain):
                        lowered = word.lower()
                        if word.islower() and lowered not in MATH_WORD_WHITELIST:
                            unknown.add(lowered)
                if len(unknown) >= 3:
                    math_warnings.append(
                        f"{block_id}: prose captured as inline maths: "
                        f"{', '.join(sorted(unknown)[:6])}"
                    )
        if kind in {"paragraph", "abstract", "heading", "caption"}:
            leaked = [url for url in URL_RE.findall(text) if normalize_url(url) in footnote_urls]
            check(
                not leaked,
                f"{block_id}: footnote URL leaked into body text" + (f" ({leaked[0]})" if leaked else ""),
            )
    if math_warnings:
        for warning in math_warnings[:12]:
            print(f"  warn: {warning}")

    code_blocks = by_kind.get("code", [])
    for block in code_blocks:
        text = str(block.get("text") or "")
        # A one-line verbatim snippet is legitimate; only a multi-line source
        # must keep its line structure (same rule as verify_job.mjs; the old
        # unconditional newline check rejected valid one-line snippets).
        check(bool(text.strip()), f"{block.get('id')}: empty code block")
        check(block.get("code_lang") in {"python", "code"}, f"{block.get('id')}: bad code_lang")
    footnote_blocks = by_kind.get("footnote", [])
    for block in footnote_blocks:
        check(bool(str(block.get("text") or "").strip()), f"{block.get('id')}: empty footnote")

    tables = by_kind.get("table", [])
    figures = by_kind.get("figure", [])
    captions = by_kind.get("caption", [])
    # Caption contract (documented correction, auditor finding X8):
    # one printed caption may describe several panels of a multi-panel figure,
    # and PyMuPDF/pdffigures splits those panels into separate containers.  The
    # old `len(captions) >= tables+figures` count assumed a 1:1 caption:panel
    # pairing and produced false positives on glow/siren/resnet composites
    # (3-4 panels under one caption).  The product supports one caption for
    # multiple panels, so the real invariants are:
    #   (a) every figure/table container has non-empty caption text;
    #   (b) no caption block is lost (each is still in the payload);
    #   (c) every caption block is referenced by at least one container, so no
    #       visible caption is orphaned or silently dropped.
    # This stays strict for genuinely missing/empty captions.
    for block in tables + figures:
        info = block.get("table") if block.get("kind") == "table" else block.get("figure")
        info = info if isinstance(info, dict) else {}
        check(bool(str(info.get("caption") or "").strip()), f"{block.get('id')}: missing caption")
    caption_ids = {str(block.get("id")) for block in captions}
    referenced_caption_ids: set[str] = set()
    for block in tables + figures:
        info = block.get("table") if block.get("kind") == "table" else block.get("figure")
        info = info if isinstance(info, dict) else {}
        ref = str(info.get("caption_block_id") or "")
        if ref:
            check(ref in caption_ids, f"{block.get('id')}: caption_block_id {ref} does not resolve to a caption block")
            referenced_caption_ids.add(ref)
    for block in captions:
        # (b) a caption block must keep its text: dropping/emptying the block
        # would lose the visible caption of the figure/table.
        check(bool(str(block.get("text") or "").strip()), f"{block.get('id')}: empty caption block (caption text lost)")
    # (c) caption blocks are never lost from the payload; they are either
    # referenced by a container or kept as their own (still rendered) block.
    # When containers and caption blocks coexist at least one linkage must
    # exist, otherwise the caption pairing itself is broken.
    if captions and (tables or figures):
        check(
            len(referenced_caption_ids) > 0,
            "no figure/table references any caption block (caption pairing broken)",
        )

    # ---- abstract / front-matter contract (PLUGIN-REVIEW-FIX-01) -----------
    source_abstract = str(source_meta.get("abstract") or "").strip()
    abstract_blocks = by_kind.get("abstract", [])
    page_count = len(pages) if isinstance(pages, list) else 0
    abstract_ids = {str(block.get("id")) for block in abstract_blocks}
    if source_abstract and page_count > 1:
        check(
            len(abstract_blocks) == 1,
            f"source.abstract has {len(source_abstract)} chars but extraction carries "
            f"{len(abstract_blocks)} abstract block(s)",
        )
        if abstract_blocks:
            abstract = abstract_blocks[0]
            abstract_text = str(abstract.get("text") or "").strip()
            check(
                len(abstract_text) >= 150,
                f"{abstract.get('id')}: abstract block is too short "
                f"({len(abstract_text)} chars)",
            )
            check(
                abstract_text == source_abstract
                or abstract_text in source_abstract
                or source_abstract in abstract_text,
                f"{abstract.get('id')}: abstract block text does not match source.abstract",
            )
            letters = sum(1 for char in abstract_text if char.isalpha())
            check(
                letters / max(1, len(abstract_text)) >= 0.45,
                f"{abstract.get('id')}: abstract block is mostly symbols (no real prose)",
            )
        check(
            str(source_meta.get("abstract_block_id") or "") in abstract_ids,
            "source.abstract_block_id does not resolve to the abstract block",
        )
    if abstract_blocks and not source_abstract:
        check(False, "abstract block exists but source.abstract is empty")
    for block in by_kind.get("front_matter", []):
        check(
            bool(str(block.get("text") or "").strip()),
            f"{block.get('id')}: empty front_matter block",
        )

    # ---- layout cleanup contract (removal must be provenance-checked) ------
    cleanup = source_meta.get("cleanup")
    if cleanup is None:
        cleanup = []
    check(isinstance(cleanup, list), "source.cleanup must be a list")
    cleanup_entries = [entry for entry in cleanup if isinstance(entry, dict)]
    check(
        len(cleanup_entries) == len(cleanup),
        "source.cleanup contains non-object entries",
    )
    equation_by_id = {str(block.get("id")): block for block in equations}
    for entry in cleanup_entries:
        entry_id = str(entry.get("blockId") or entry.get("text") or "?")[:40]
        action = str(entry.get("action") or "")
        check(
            action in CLEANUP_ACTIONS,
            f"cleanup {entry_id}: unknown action {action!r}",
        )
        check(
            bool(str(entry.get("evidence") or "")),
            f"cleanup {entry_id}: missing evidence string (provenance unknown)",
        )
        if action in {"absorbed_label", "absorbed_into_equation"}:
            into = str(entry.get("into") or "")
            check(
                into in equation_by_id,
                f"cleanup {entry_id}: target equation {into!r} does not resolve",
            )
            if into in equation_by_id:
                normalized = normalize_math_text(str(entry.get("text") or ""))
                evidence = normalize_math_text(equation_evidence(equation_by_id[into]))
                check(
                    bool(normalized) and normalized in evidence,
                    f"cleanup {entry_id}: text content is not present in {into} "
                    "(removing the block would have lost formula content)",
                )
    PURE_INLINE_PARA_RE = re.compile(r"^(?:\\\(.*?\\\)\s*)+$", re.S)

    def nearest_equation(index: int, block: dict) -> bool:
        """Mirror the extractor's cleanup adjacency: at most 2 blocks on each side."""
        for direction in (-1, 1):
            cursor = index + direction
            steps = 0
            while 0 <= cursor < len(blocks) and steps < 3:
                candidate = blocks[cursor]
                if str(candidate.get("kind")) == "equation":
                    if str(candidate.get("page")) != str(block.get("page")):
                        return False
                    gap = bbox_gap(block.get("bbox") or [0, 0, 0, 0],
                                   candidate.get("bbox") or [0, 0, 0, 0])
                    overlap = bbox_x_overlap(block.get("bbox") or [0, 0, 0, 0],
                                             candidate.get("bbox") or [0, 0, 0, 0])
                    board = block.get("bbox") or [0, 0, 0, 0]
                    cbox = candidate.get("bbox") or [0, 0, 0, 0]
                    x_gap = max(0.0, float(cbox[0]) - float(board[2]),
                                float(board[0]) - float(cbox[2]))
                    return gap <= 36.0 and (overlap > 0 or x_gap <= 160.0)
                if str(candidate.get("kind")) in {
                    "title", "authors", "abstract", "reference", "reference_heading"
                }:
                    return False
                cursor += direction
                steps += 1
        return False

    for index, block in enumerate(blocks):
        if not is_math_fragment_block(block):
            continue
        text = str(block.get("text") or "").strip()
        # Non-pure blocks that carry inline-math markers are inline content (or an
        # already-repaired sentence), not a raw display-equation residue.
        if "\\(" in text and not PURE_INLINE_PARA_RE.match(text):
            continue
        if not nearest_equation(index, block):
            continue
        check(
            False,
            f"{block.get('id')}: standalone math fragment block remains next to a "
            f"formula (kind={block.get('kind')}, text={text[:30]!r})",
        )

    # ---- equation grouping contract (continuation lines merged) ------------
    def starts_with_continuation_operator(block: dict) -> bool:
        math = block.get("math") if isinstance(block.get("math"), dict) else {}
        lines = [
            str(line).strip()
            for line in (math.get("source_lines") or [])
            if str(line).strip()
        ]
        first = lines[0] if lines else str(math.get("source_text") or "").strip()
        return bool(re.match(r"^(?:=|\+|\u2212|-|\u2013|\u2014|\\sum|\\displaystyle)", first))

    for index, block in enumerate(equations):
        if str((block.get("math") or {}).get("number") or "").strip():
            continue
        if index == 0:
            continue
        previous = equations[index - 1]
        if not str((previous.get("math") or {}).get("number") or "").strip():
            continue
        if str(previous.get("page")) != str(block.get("page")):
            continue
        prev_box = previous.get("bbox") or [0, 0, 0, 0]
        box = block.get("bbox") or [0, 0, 0, 0]
        gap = bbox_gap(prev_box, box)
        if (
            gap <= 60.0
            and bbox_x_overlap(prev_box, box) > 0
            and starts_with_continuation_operator(block)
        ):
            check(
                False,
                f"{block.get('id')}: unnumbered equation continues "
                f"{previous.get('id')} ({gap:.1f}pt below) but was not merged into the formula",
            )

    if "equations" in expects:
        check(len(equations) == expects["equations"], f"expected {expects['equations']} equations, got {len(equations)}")
    if "numbered" in expects:
        check(len(numbers) == expects["numbered"], f"expected {expects['numbered']} numbered equations, got {len(numbers)}")
    if "code" in expects:
        check(len(code_blocks) == expects["code"], f"expected {expects['code']} code blocks, got {len(code_blocks)}")
    if "footnotes" in expects:
        check(len(footnote_blocks) == expects["footnotes"], f"expected {expects['footnotes']} footnotes, got {len(footnote_blocks)}")
    if "tables" in expects:
        check(len(tables) == expects["tables"], f"expected {expects['tables']} tables, got {len(tables)}")
    if "figures" in expects:
        check(len(figures) == expects["figures"], f"expected {expects['figures']} figures, got {len(figures)}")

    if quiet:
        # Only the verdict is part of the machine contract; details are printed
        # before the final FAIL line so a human can still debug the failure.
        if failures:
            for failure in failures[:10]:
                print(f"  - {failure}")
            print(f"FAIL ({len(failures)}/{checks} checks failed)")
            return 1
        print(f"PASS ({checks} checks)")
        return 0

    print(f"verify_extraction: {path}")
    print(f"  blocks={len(blocks)} equations={len(equations)} numbered={len(numbers)} "
          f"code={len(code_blocks)} footnotes={len(footnote_blocks)} "
          f"tables={len(tables)} figures={len(figures)}")
    if failures:
        print(f"  FAIL ({len(failures)}/{checks})")
        for failure in failures[:40]:
            print(f"    - {failure}")
        return 1
    print(f"  PASS ({checks} checks)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
