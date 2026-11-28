#!/usr/bin/env python3
"""Verify the rendered deliverable of a paper-translator job (PDF + HTML layer).

This is the third permanent contract checker (PLUGIN-REVIEW-FIX-01): the
extraction checker validates the source-side payload and verify_job.mjs
validates the HTML/JSON contract, but neither could see that the delivered PDF
had an English abstract card or formula glyphs scaled down to ~6 pt.  This tool
inspects the real PDF with PyMuPDF.

It also guards the render deliverable itself: render-meta.fallback must be
false (a crashed renderer used to ship the traceback page and no PDF),
translated.html / translated.print.html must exist, the HTML must not contain
prose rendered as maths (long ``\\mathrm{word}`` chains), and the print HTML must
be big enough for headless Chromium to produce a PDF.

Usage:
  python tools/verify_render.py <job-dir|translated.pdf>
      [--quiet]
      [--min-median-pt 9.0]        # median main-glyph size of formula bands
      [--max-small-share 0.35]     # share of bands with main glyph < 8 pt
      [--min-main-pt 5.5]          # hard floor for any formula band

Exit code 0 = all checks passed; 1 = at least one failure.
"""

from __future__ import annotations

import json
import os
import re
import statistics
import sys
from typing import Any

import fitz

SUB_OR_SUPER_MIN_PT = 8.0
BAND_Y_TOLERANCE_PT = 10.0
CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
LATIN_RE = re.compile(r"[A-Za-z]")
# A run of consecutive \mathrm{word} groups is how prose captured as maths is
# rendered (the TeX Gyre font bug produced 38k \mathrm in the fallback HTML).
PROSE_MATH_CHAIN_RE = re.compile(r"(?:\\mathrm\{[A-Za-z][A-Za-z'\-]*\}\s*){8,}")
PROSE_MATH_WORD_RE = re.compile(r"\\mathrm\{([A-Za-z][A-Za-z'\-]*)\}")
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
PROSE_MATH_CHAIN_STOPWORDS = 4
# A real translated document may keep a formula-shaped label or two, but a page
# full of prose \mathrm chains means the prose was rendered as maths.
MAX_PROSE_MATH_CHAINS = 10
MATH_FUNC_WORDS = frozenset(
    """
    log lg ln exp sin cos tan cot sec csc max min lim sup inf det tr arg mod
    dim ker deg gcd st
    """.split()
)


def prose_math_chain_count(text: str) -> int:
    """Number of monster ``\\mathrm{word}`` chains that read as prose sentences."""
    hits = 0
    for match in PROSE_MATH_CHAIN_RE.finditer(str(text or "")):
        words = [word.lower() for word in PROSE_MATH_WORD_RE.findall(match.group(0))]
        if sum(1 for word in words if word in PROSE_STOPWORDS) >= PROSE_MATH_CHAIN_STOPWORDS:
            hits += 1
    return hits


def read_json(path: str) -> dict[str, Any]:
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def load_job(target: str) -> tuple[str, str]:
    if os.path.isdir(target):
        return target, os.path.join(target, "translated.pdf")
    return os.path.dirname(os.path.abspath(target)), target


def formula_bands(doc) -> list[dict[str, float]]:
    """Cluster KaTeX glyphs into display-formula bands and return main sizes."""
    bands: list[dict[str, float]] = []
    for page_index, page in enumerate(doc):
        spans: list[tuple[float, float]] = []
        for block in page.get_text("dict").get("blocks", []):
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    font = str(span.get("font") or "")
                    if "KaTeX" not in font:
                        continue
                    size = float(span.get("size") or 0)
                    if size <= 0 or size > 48:
                        continue
                    bbox = span.get("bbox") or [0, 0, 0, 0]
                    center = (float(bbox[1]) + float(bbox[3])) / 2.0
                    spans.append((center, size))
        spans.sort(key=lambda item: item[0])
        cluster: list[tuple[float, float]] = []
        for center, size in spans:
            if cluster and center - cluster[-1][0] <= BAND_Y_TOLERANCE_PT:
                cluster.append((center, size))
            else:
                if len(cluster) >= 2:
                    bands.append({
                        "page": page_index + 1,
                        "main_pt": max(size for _, size in cluster),
                    })
                cluster = [(center, size)]
        if len(cluster) >= 2:
            bands.append({
                "page": page_index + 1,
                "main_pt": max(size for _, size in cluster),
            })
    return bands


def _renderer_version(render_meta: dict[str, Any]) -> tuple[int, ...]:
    """Parse 'dsh-paper-translator/paper-render 2.1.0' into (2, 1, 0)."""
    text = str(render_meta.get("renderer") or "")
    match = re.search(r"(\d+(?:\.\d+)*)\s*$", text)
    if not match:
        return (0,)
    try:
        return tuple(int(part) for part in match.group(1).split("."))
    except ValueError:
        return (0,)


def main(argv: list[str]) -> int:
    args = [value for value in argv[1:]]
    if not args or args[0] in {"-h", "--help"}:
        print(__doc__)
        return 0
    target = args[0]
    quiet = "--quiet" in args
    # 9.0 pt: the auto-fit on dense pages legitimately shrinks display formulas
    # (the real 92-page paper: median 9.26 pt, 82 % of bands >= 8 pt, min 7.40 pt
    # -- all readable; the defect this check was added for was ~6 pt).  The hard
    # floor (--min-main-pt 5.5) and the small-share limit stay strict, and an
    # explicit CLI value still overrides the default.
    min_median_pt = 9.0
    max_small_share = 0.35
    min_main_pt = 5.5
    for index, arg in enumerate(args):
        if arg == "--min-median-pt" and index + 1 < len(args):
            min_median_pt = float(args[index + 1])
        if arg == "--max-small-share" and index + 1 < len(args):
            max_small_share = float(args[index + 1])
        if arg == "--min-main-pt" and index + 1 < len(args):
            min_main_pt = float(args[index + 1])

    job_dir, pdf_path = load_job(target)
    failures: list[str] = []
    checks = 0

    def check(condition: bool, message: str) -> None:
        nonlocal checks
        checks += 1
        if not condition:
            failures.append(message)

    render_meta: dict[str, Any] = {}
    try:
        render_meta = read_json(os.path.join(job_dir, "render-meta.json"))
    except Exception as error:  # noqa: BLE001 - report it as a failed check
        check(False, f"render-meta.json is unreadable: {error}")
    translations: dict[str, Any] = {}
    try:
        translations = read_json(os.path.join(job_dir, "translations.json"))
    except Exception:  # noqa: BLE001 - optional here (verify_job owns it)
        translations = {}

    # ---- HTML deliverables (the old failure mode: traceback fallback page) --
    # render-meta.fallback=true / a missing translated.print.html is the render
    # crash path: the job then ships the "Fallback rendering: <traceback>" page
    # and no Chromium PDF.  These checks run before the PDF check so the real
    # cause is reported even when translated.pdf is missing.
    html_path = os.path.join(job_dir, "translated.html")
    print_path = os.path.join(job_dir, "translated.print.html")
    check(
        not bool(render_meta.get("fallback")),
        "renderer reported fallback=true (traceback HTML, no document): "
        + str(render_meta.get("reason") or "")[:200],
    )
    check(os.path.isfile(html_path), "translated.html is missing")
    check(
        os.path.isfile(print_path),
        "translated.print.html is missing (headless Chromium cannot produce a PDF)",
    )
    if render_meta:
        check(
            render_meta.get("print_html") == "translated.print.html",
            f"render-meta.print_html is {render_meta.get('print_html')!r}, "
            "expected 'translated.print.html'",
        )
    if os.path.isfile(html_path):
        try:
            with open(html_path, encoding="utf-8", errors="replace") as handle:
                html_text = handle.read()
        except OSError as error:  # noqa: BLE001 - report as a failed check
            check(False, f"translated.html is unreadable: {error}")
        else:
            check(
                "Fallback rendering:" not in html_text,
                "translated.html is the traceback fallback page",
            )
            chains = prose_math_chain_count(html_text)
            check(
                chains <= MAX_PROSE_MATH_CHAINS,
                f"translated.html carries {chains} prose \\mathrm chains: prose was "
                f"rendered as maths (limit {MAX_PROSE_MATH_CHAINS})",
            )
    if os.path.isfile(print_path):
        try:
            print_size = os.path.getsize(print_path)
        except OSError:
            print_size = 0
        check(
            print_size > 10_000,
            f"translated.print.html is only {print_size} bytes (empty print page)",
        )

    check(os.path.isfile(pdf_path), "translated.pdf is missing")
    if not os.path.isfile(pdf_path):
        _finish(checks, failures, quiet, job_dir)
        return 1
    doc = fitz.open(pdf_path)
    page_count = doc.page_count
    check(page_count >= 1, "translated.pdf contains no pages")
    expected_pages = render_meta.get("pdf_pages")
    if isinstance(expected_pages, int) and expected_pages > 0:
        check(
            expected_pages == page_count,
            f"render-meta.pdf_pages={expected_pages} but the PDF has {page_count} pages",
        )

    # fonts / images --------------------------------------------------------
    fonts: set[str] = set()
    image_count = 0
    for page in doc:
        for font in page.get_fonts(full=True):
            basefont = str(font[3] if len(font) > 3 else "")
            if basefont:
                fonts.add(basefont.split("+")[-1])
        image_count += len(page.get_images(full=True))
    equations = (render_meta.get("math") or {}).get("display_equations") or 0
    if equations:
        check(
            any("KaTeX" in name for name in fonts),
            "PDF does not embed any KaTeX font although the paper has formulas",
        )
    assets = render_meta.get("assets") if isinstance(render_meta.get("assets"), dict) else {}
    inserted = int(assets.get("inserted") or 0)
    check(
        image_count <= inserted + 2,
        f"PDF embeds {image_count} raster images but only {inserted} original figure/table "
        "crops are expected (possible equation screenshot fallback)",
    )

    # abstract contract -----------------------------------------------------
    abstract_meta = render_meta.get("abstract") if isinstance(render_meta.get("abstract"), dict) else None
    renderer_version = _renderer_version(render_meta)
    if renderer_version < (2, 1):
        # Jobs rendered before PLUGIN-REVIEW-FIX-01 do not carry the abstract
        # block contract; the abstract rule only applies to the new renderer.
        abstract_meta = None
    else:
        check(abstract_meta is not None, "render-meta.abstract is missing (renderer contract)")
    if abstract_meta:
        target_lang = str(abstract_meta.get("target_lang") or render_meta.get("target_lang") or "").lower()
        source_has_abstract = bool(abstract_meta.get("source"))
        translated = bool(abstract_meta.get("translated"))
        rendered = bool(abstract_meta.get("rendered"))
        if target_lang.startswith("zh"):
            if source_has_abstract:
                check(
                    translated,
                    "source paper has an abstract but the rendered abstract is not translated",
                )
            if rendered:
                return_cjk = re.search(r"[\u3400-\u4dbf\u4e00-\u9fff]", json.dumps(translations.get("meta") or {}, ensure_ascii=False))
                check(bool(return_cjk), "rendered abstract has no Chinese text (English abstract leaked)")
        meta_abstract = str((translations.get("meta") or {}).get("abstract") or "").strip()
        if meta_abstract and target_lang.startswith("zh"):
            check(bool(CJK_RE.search(meta_abstract)), "translations.meta.abstract is not Chinese")
            if rendered:
                first_page_text = doc[0].get_text() + (doc[1].get_text() if page_count > 1 else "")
                sample = "".join(CJK_RE.findall(meta_abstract))[:24]
                missing = "".join(char for char in sample if char not in first_page_text)
                check(not missing, "abstract card text is not present on the first pages of the PDF")

    # Note: standalone math-residue *paragraphs* are detected structurally on the
    # rendered HTML by verify_job.mjs; scanning raw PDF text lines here would
    # false-positive on equation numbers ("(1)") and on KaTeX inline-math glyph
    # layout, so this tool intentionally leaves that to the HTML contract.

    # formula readability ---------------------------------------------------
    bands = formula_bands(doc)
    if bands:
        sizes = [band["main_pt"] for band in bands]
        median_pt = statistics.median(sizes)
        small = [band for band in bands if band["main_pt"] < SUB_OR_SUPER_MIN_PT]
        small_share = len(small) / len(bands)
        check(
            median_pt >= min_median_pt,
            f"formula main-glyph median is {median_pt:.2f} pt (< {min_median_pt} pt); "
            "dense pages are still scaled down",
        )
        check(
            small_share <= max_small_share,
            f"{len(small)}/{len(bands)} formula bands ({small_share * 100:.0f}%) use main glyphs "
            f"< {SUB_OR_SUPER_MIN_PT} pt (limit {max_small_share * 100:.0f}%)",
        )
        check(
            min(sizes) >= min_main_pt,
            f"smallest formula main glyph is {min(sizes):.2f} pt (< {min_main_pt} pt hard floor)",
        )
        if not quiet:
            print(f"  formula bands={len(bands)} median={median_pt:.2f}pt "
                  f"small<{SUB_OR_SUPER_MIN_PT:g}pt={len(small)} "
                  f"min={min(sizes):.2f}pt")
    else:
        check(equations == 0, "paper has display equations but the PDF has no KaTeX formula bands")

    # CJK coverage ----------------------------------------------------------
    target_lang = str(render_meta.get("target_lang") or "").lower()
    if target_lang.startswith("zh"):
        cjk_chars = 0
        latin_chars = 0
        for page in doc:
            text = page.get_text()
            cjk_chars += len(CJK_RE.findall(text))
            latin_chars += len(LATIN_RE.findall(text))
        ratio = cjk_chars / max(1, cjk_chars + latin_chars)
        check(
            ratio >= 0.35,
            f"PDF CJK coverage is only {ratio:.2f} (body looks untranslated)",
        )
        if not quiet:
            print(f"  cjk_ratio={ratio:.3f} pages={page_count} images={image_count}")

    doc.close()
    return _finish(checks, failures, quiet, job_dir)


def _finish(checks: int, failures: list[str], quiet: bool, job_dir: str) -> int:
    if quiet:
        if failures:
            for failure in failures[:10]:
                print(f"  - {failure}")
            print(f"FAIL ({len(failures)}/{checks} checks failed)")
            return 1
        print(f"PASS ({checks} checks)")
        return 0
    print(f"verify_render: {job_dir}")
    if failures:
        print(f"  FAIL ({len(failures)}/{checks})")
        for failure in failures[:40]:
            print(f"    - {failure}")
        return 1
    print(f"  PASS ({checks} checks)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
