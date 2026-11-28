"""Math heuristics for the paper PDF extractor.

Converts PyMuPDF text spans into LaTeX-flavoured inline math, and rebuilds
display equations from positioned fragments.  Everything here is best-effort:
the extractor keeps the rendered equation image as the ground truth and reports
an honest confidence for the reconstructed LaTeX.
"""

from __future__ import annotations

import os

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

# Fonts that carry TeX math glyphs in academic PDFs (substring match).
#
# Classification is two-tier, see :func:`is_math_font`:
#   1. *strong* maths evidence (:data:`MATH_FONT_STRONG_HINTS`) wins first:
#      only maths faces carry CMMI/CMSY/CMEX/... or a "*Math"/"*MATH" family
#      name (LatinModernMath, LMMath, XITSMath, TeXGyrePagellaMath, NewCMMath,
#      STIXTwoMath ...).  This must be checked *before* the text-face
#      protection, otherwise a real TeX Gyre Math face would be classified as
#      text merely because its family name contains "TEX";
#   2. TeX **text** faces listed in :data:`MATH_TEXT_FONT_HINTS` are protected:
#      Computer Modern roman/bold (CMR10, CMBX12, CMB10) typeset body prose,
#      and TeX Gyre Pagella/Termes/Heros/... plus STIX Two Text are the default
#      body fonts of Typst/LaTeX documents whose family name embeds "TEX" or
#      "STIX".  Classifying those as maths turns every paragraph of such a
#      paper into one giant inline formula (the real 92-page Typst paper hit
#      exactly this).  Their glyphs may still appear inside a formula for
#      digits/\text words/parentheses, but a line set in them is prose;
#   3. the legacy substring hints below (including the bare "TEX"/"STIX")
#      stay as a last resort for unknown faces, so a genuine maths font that
#      the two tiers above did not anticipate is still recognized.
MATH_FONT_HINTS = (
    "CMMI",
    "CMSY",
    "CMEX",
    "CMBSY",
    "MSAM",
    "MSBM",
    "EUFM",
    "EUSM",
    "STIX",
    "MATH",
    "TEX",
    "SYMBOL",
    "MTMI",
    "MTSY",
    "MTEX",
    "EULER",
    "MATHEMATICALPI",
    "LMMATH",
    "LATINMODERNMATH",
    "XITSMATH",
    "ASANA",
    "EUCLID",
)
# Unambiguous maths evidence: a face carrying one of these substrings is maths
# even when a text-family hint also matches.  "MATH" covers the *Math/*MATH
# family suffix (LMMath, XITSMath, STIXTwoMath, TeXGyrePagellaMath, NewCMMath,
# LatinModernMath ...), which is why "TEX"/"STIX" can stay in the legacy hints
# without the text families above being misclassified.
MATH_FONT_STRONG_HINTS = (
    "CMMI",
    "CMSY",
    "CMEX",
    "CMBSY",
    "MSAM",
    "MSBM",
    "EUFM",
    "EUSM",
    "MATH",
    "MTMI",
    "MTSY",
    "MTEX",
    "EULER",
    "MATHEMATICALPI",
    "ASANA",
    "EUCLID",
)
# TeX text faces (substring match).  Their glyphs may appear *inside* a formula
# (digits, \text words, parentheses) but a line set in them is prose, not
# display maths.  ``CMBSY`` (bold math symbols) is the one CMB* face that does
# carry maths; :func:`is_text_font` checks strong maths evidence first.
MATH_TEXT_FONT_HINTS = (
    # Computer Modern text faces.
    "CMR",
    "CMBX",
    "CMB",
    "CMSS",
    "CMSL",
    "CMTI",
    "CMTT",
    "CMU",
    # TeX Gyre text families (Pagella/Termes/Heros/Bonum/Schola/Adventor/
    # Chorus/Cursor/...).  Typst and modern LaTeX papers use these as body
    # fonts and their family name embeds "TEX".
    "TEXGYRE",
    "PAGELLA",
    "TERMES",
    "HEROS",
    "BONUM",
    "SCHOLA",
    "ADVENTOR",
    "CHORUS",
    "CURSOR",
    # Latin Modern text faces (the maths variant is "LatinModernMath", caught by
    # the strong "MATH" hint first).
    "LATINMODERNROMAN",
    "LATINMODERNSANS",
    "LATINMODERNTEXT",
    "LATINMODERNSERIF",
    # STIX Two Text / STIXGeneral are text faces; STIXTwoMath / STIXSize* are
    # maths and are caught by the strong "MATH" hint first.
    "STIXTWOTEXT",
    "STIXTEXT",
    "STIXGENERAL",
)
# Fonts that superficially match a hint above but are regular text (typewriter).
MATH_FONT_EXCLUDE = ("SFTT", "SFIT", "SFTI", "NIMBUS", "TIMES", "ARIAL", "HELV")

MATH_FUNCS = {
    "sin", "cos", "tan", "cot", "sec", "csc",
    "arcsin", "arccos", "arctan",
    "sinh", "cosh", "tanh", "coth",
    "log", "ln", "exp", "max", "min", "sup", "inf",
    "lim", "det", "dim", "ker", "deg", "gcd", "Pr", "arg", "hom",
}

# Upright multi-letter math words commonly found in papers.  Everything else
# that is all-uppercase is treated as a product of italic variables (QK, W V).
UPRIGHT_ACRONYMS = {
    "PE", "FFN", "MLP", "RNN", "LSTM", "GRU", "CNN", "GAN", "VAE", "ELBO",
    "SGD", "MSE", "MAE", "RMSE", "KL", "BLEU", "ROUGE", "PPL", "OOV", "BPE",
    "AR", "MA", "ARMA", "ARIMA", "ACF", "PACF", "AIC", "BIC", "SIC", "ADF",
    "GARCH", "ARCH", "MLE", "OLS", "GLS", "IV", "GPU", "CPU", "TPU", "MHA",
    "FF", "AE", "RNN", "EM", "MAP", "MCMC", "SDE", "ODE", "PDE", "HMM",
    "CRF", "SVM", "kNN", "NLL", "KL", "ECE", "AUC", "ROC", "PR",
}

# Computer-Modern style fonts whose letters are mathematical italics.
ITALIC_MATH_HINTS = ("CMMI", "CMMIB", "EUFM", "MATHITALIC", "STIXITALIC", "LMMATHIT")

# Unicode -> LaTeX.  Keys are single characters.
_LATEX = {
    # Greek lower
    "α": r"\alpha", "β": r"\beta", "γ": r"\gamma", "δ": r"\delta",
    "ε": r"\varepsilon", "ϵ": r"\epsilon", "ζ": r"\zeta", "η": r"\eta",
    "θ": r"\theta", "ϑ": r"\vartheta", "ι": r"\iota", "κ": r"\kappa",
    "λ": r"\lambda", "μ": r"\mu", "ν": r"\nu", "ξ": r"\xi",
    "ο": r"\mathrm{o}", "π": r"\pi", "ϖ": r"\varpi", "ρ": r"\rho",
    "ϱ": r"\varrho", "σ": r"\sigma", "ς": r"\varsigma", "τ": r"\tau",
    "υ": r"\upsilon", "φ": r"\varphi", "ϕ": r"\phi", "χ": r"\chi",
    "ψ": r"\psi", "ω": r"\omega",
    # Greek upper
    "Γ": r"\Gamma", "Δ": r"\Delta", "Θ": r"\Theta", "Λ": r"\Lambda",
    "Ξ": r"\Xi", "Π": r"\Pi", "Σ": r"\Sigma", "Υ": r"\Upsilon",
    "Φ": r"\Phi", "Ψ": r"\Psi", "Ω": r"\Omega",
    "Α": r"\mathrm{A}", "Β": r"\mathrm{B}", "Ε": r"\mathrm{E}",
    "Ζ": r"\mathrm{Z}", "Η": r"\mathrm{H}", "Ι": r"\mathrm{I}",
    "Κ": r"\mathrm{K}", "Μ": r"\mathrm{M}", "Ν": r"\mathrm{N}",
    "Ρ": r"\mathrm{P}", "Τ": r"\mathrm{T}", "Χ": r"\mathrm{X}",
    # Operators / relations
    "±": r"\pm", "∓": r"\mp", "×": r"\times", "÷": r"\div",
    "⋅": r"\cdot", "·": r"\cdot", "∗": r"\ast", "⋆": r"\star",
    "∘": r"\circ", "⊗": r"\otimes", "⊕": r"\oplus", "⊖": r"\ominus",
    "≤": r"\leq", "≥": r"\geq", "≠": r"\neq", "≈": r"\approx",
    "≡": r"\equiv", "≃": r"\simeq", "≅": r"\cong", "∼": r"\sim",
    "∝": r"\propto", "≪": r"\ll", "≫": r"\gg", "≜": r"\triangleq",
    "∈": r"\in", "∉": r"\notin", "∋": r"\ni", "⊂": r"\subset",
    "⊃": r"\supset", "⊆": r"\subseteq", "⊇": r"\supseteq",
    "∪": r"\cup", "∩": r"\cap", "∖": r"\setminus", "∅": r"\emptyset",
    "∀": r"\forall", "∃": r"\exists", "¬": r"\neg", "∧": r"\wedge",
    "∨": r"\vee", "⊢": r"\vdash", "⊨": r"\models", "⊥": r"\perp",
    "∥": r"\parallel", "∣": r"\mid", "∤": r"\nmid",
    # Arrows
    "→": r"\rightarrow", "←": r"\leftarrow", "↔": r"\leftrightarrow",
    "⇒": r"\Rightarrow", "⇐": r"\Leftarrow", "⇔": r"\Leftrightarrow",
    "↦": r"\mapsto", "↑": r"\uparrow", "↓": r"\downarrow",
    "⟶": r"\longrightarrow", "⟵": r"\longleftarrow",
    # Relation/annotation symbols common in modern papers but missing from the
    # original table: they were dropped from display equations ("dropped N
    # unmapped glyph(s)") and left blank boxes in the rendered PDF.
    "≔": ":=", "⇀": r"\rightharpoonup", "⋄": r"\diamond",
    "⊧": r"\models", "⊭": r"\nvDash", "⊤": r"\top",
    "⌀": r"\emptyset", "▷": r"\triangleright", "⊲": r"\vartriangleleft",
    "⟺": r"\Longleftrightarrow", "□": r"\square",
    # Large operators / misc
    "∑": r"\sum", "∏": r"\prod", "∐": r"\coprod", "∫": r"\int",
    "∬": r"\iint", "∮": r"\oint", "∂": r"\partial", "∇": r"\nabla",
    "∞": r"\infty", "ℓ": r"\ell", "ℏ": r"\hbar", "ℵ": r"\aleph",
    "…": r"\ldots", "⋯": r"\cdots", "⋮": r"\vdots", "⋱": r"\ddots",
    "⟨": r"\langle", "⟩": r"\rangle", "⌈": r"\lceil", "⌉": r"\rceil",
    "⌊": r"\lfloor", "⌋": r"\rfloor", "°": r"^{\circ}", "′": "'",
    "″": "''", "†": r"\dagger", "‡": r"\ddagger", "§": r"\S",
    "⋆": r"\star", "√": r"\sqrt{}", "⏟": "", "⏞": "",
    "⋃": r"\bigcup", "⋂": r"\bigcap", "⊔": r"\sqcup", "≺": r"\prec",
    "≻": r"\succ", "⪰": r"\succeq", "⪯": r"\preceq", "≼": r"\preccurlyeq",
    "≽": r"\succcurlyeq", "∥": r"\parallel", "⫽": r"\parallel",
    "−": "-", "×": r"\times", "÷": r"\div",
    "ℝ": r"\mathbb{R}", "ℕ": r"\mathbb{N}", "ℤ": r"\mathbb{Z}",
    "ℂ": r"\mathbb{C}", "ℚ": r"\mathbb{Q}", "ℙ": r"\mathbb{P}",
    "ℒ": r"\mathcal{L}", "ℱ": r"\mathcal{F}", "ℋ": r"\mathcal{H}",
    # Letterlike symbols (U+2100-U+214F) that NFKC cannot express as LaTeX:
    # a fraktur/script/greek-styled single letter keeps its explicit command.
    "ℑ": r"\Im", "ℜ": r"\Re", "℘": r"\wp", "℧": r"\mho",
    "ℳ": r"\mathcal{M}", "ℭ": r"\mathfrak{C}", "ℌ": r"\mathfrak{H}",
    "ℎ": "h",  # PLANCK CONSTANT is the italic variable h
    # Base characters produced by NFKC of Unicode mathematical alphanumerics
    # (U+1D400-U+1D7FF) that would otherwise be unmapped.
    "ı": "i",  # mathtalic dotless i
    "ȷ": "j",  # mathtalic dotless j
    "Ο": r"\mathrm{O}",  # Greek capital Omicron (NFKC of bold/italic math omicron)
    "Ϝ": r"\digamma", "ϝ": r"\digamma",
    "½": r"\frac{1}{2}", "¼": r"\frac{1}{4}", "¾": r"\frac{3}{4}",
    "−": "-", "–": r"\text{--}", "—": r"\text{---}", "‐": "-", "‑": "-",
    "−": "-",  # duplicated on purpose (unicode minus appears in several forms)
    "\u00a0": " ", "\u2009": " ", "\u202f": " ", "\u2002": " ",
    # Superscript digits / signs
    "⁰": "^{0}", "¹": "^{1}", "²": "^{2}", "³": "^{3}", "⁴": "^{4}",
    "⁵": "^{5}", "⁶": "^{6}", "⁷": "^{7}", "⁸": "^{8}", "⁹": "^{9}",
    "⁺": "^{+}", "⁻": "^{-}", "⁼": "^{=}", "⁽": "^{(}", "⁾": "^{)}",
    "ⁿ": "^{n}", "ⁱ": "^{i}",
    # Subscript digits
    "₀": "_{0}", "₁": "_{1}", "₂": "_{2}", "₃": "_{3}", "₄": "_{4}",
    "₅": "_{5}", "₆": "_{6}", "₇": "_{7}", "₈": "_{8}", "₉": "_{9}",
    "₊": "_{+}", "₋": "_{-}", "₌": "_{=}", "₍": "_{(", "₎": "_{)}",
    "ₐ": "_{a}", "ₑ": "_{e}", "ₒ": "_{o}", "ₓ": "_{x}", "ₕ": "_{h}",
    "ₖ": "_{k}", "ₗ": "_{l}", "ₘ": "_{m}", "ₙ": "_{n}", "ₚ": "_{p}",
    "ₛ": "_{s}", "ₜ": "_{t}",
}

# Unicode Mathematical Alphanumeric Symbols (U+1D400-U+1D7FF): PDF text layers
# of Typst/LuaLaTeX documents carry the *styled* letters (𝛾, 𝑓, 𝖨𝗇𝖺𝖼𝗍𝗂𝗏𝖾,
# 𝒱, 𝔇) instead of plain Greek/ASCII.  They are absent from _LATEX, so the old
# converter dropped them: inline math lost its variables ("(_{1},_{1}),
# \cdots,(_{},_{})", "_{}=_{}(_{-1})") and display equations reported "dropped N
# unmapped glyph(s)".  NFKC maps every one of them to a plain base character;
# the Unicode style decides how the base run is rendered (see
# :func:`_math_alnum_style`): italic -> variables, upright bold/sans/mono ->
# upright word (\mathrm / \mathtt), script/fraktur/double-struck -> \mathcal /
# \mathfrak / \mathbb.
MATH_ALNUM_MIN = 0x1D400
MATH_ALNUM_MAX = 0x1D7FF
MATH_LETTERLIKE_MIN = 0x2100
MATH_LETTERLIKE_MAX = 0x214F

# Characters that strongly indicate mathematical content (used to promote a
# plain-font span into an inline math run).  Text punctuation such as en/em
# dashes is deliberately excluded so prose is not misread as formulas.
MATH_CHARS = frozenset(
    "αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩ"
    "≤≥≠≈≡≃≅∼∝≪≫±∓×÷⋅·∗∘⊗⊕⊖"
    "∈∉∋⊂⊃⊆⊇∪∩∖∅∀∃¬∧∨⊢⊨⊥∥∣∤"
    "→←↔⇒⇐⇔↦↑↓⟶⟵"
    "∑∏∐∫∬∮∂∇∞ℓℏℵ…⋯⋮⋱"
    "⟨⟩⌈⌉⌊⌋√∛"
    "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ"
    "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ"
    "ℝℕℤℂℚℙℒℱℋℍℑℜ℘℧"
    "−"
)
MATH_CHARS |= frozenset("<>=")  # '<' '>' '=' strongly suggest a formula
# Styled letters/digits are maths evidence too: without them a text-face span
# such as "𝑣" is left as raw prose and never promoted to \(v\).
MATH_CHARS |= frozenset(chr(code) for code in range(MATH_ALNUM_MIN, MATH_ALNUM_MAX + 1))

CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
SQRT_MARK = "\x00SQRT\x00"
ASCII_LETTERS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")


@dataclass
class Glyph:
    """One decoded PDF glyph with canonical Unicode text and LaTeX hint.

    PyMuPDF decodes text using the font's builtin encoding.  Computer Modern
    maths fonts (CMMI/CMSY/CMEX/MSBM) expose most glyphs through builtin
    encodings, so MuPDF's fallback turns ``\\sum`` into ``X``/``P`` and drops
    large delimiters entirely.  A :class:`Glyph` restores the intended
    character (and, where the plain character is ambiguous, the LaTeX command)
    from the font program's encoding plus the font's ToUnicode CMap.
    """

    text: str = ""
    latex: str = ""
    kind: str = ""  # "", delim_l, delim_r, under_l, under_r, over_l, over_r, bigop, cal, bb, radical, unknown
    name: str = ""
    raw: str = ""


@dataclass
class Piece:
    """A text fragment from a PDF span, used for math assembly."""

    text: str
    font: str
    size: float
    flags: int
    bbox: Tuple[float, float, float, float]
    origin: Tuple[float, float]
    glyphs: Tuple[Glyph, ...] = ()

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
    def baseline(self) -> float:
        return self.origin[1]

    @property
    def is_bold(self) -> bool:
        return bool(self.flags & 16) or "bold" in self.font.lower() or "medi" in self.font.lower()

    @property
    def is_italic(self) -> bool:
        return bool(self.flags & 2)


def is_text_font(font: str) -> bool:
    """True for TeX *text* faces (Computer Modern roman/bold/sans/typewriter,
    TeX Gyre text families, STIX Two Text/STIXGeneral, Latin Modern text).

    Strong maths evidence is checked first so that e.g. TeXGyrePagellaMath or
    LatinModernMath is never protected as a text face by its "TEX"/"LATIN"
    family name.
    """
    name = (font or "").upper()
    if not name:
        return False
    if any(hint in name for hint in MATH_FONT_STRONG_HINTS):
        return False  # CMMI/CMSY/... or a "*Math"/"*MATH" family -> maths
    if any(bad in name for bad in MATH_FONT_EXCLUDE):
        return True
    return any(hint in name for hint in MATH_TEXT_FONT_HINTS)


def is_math_font(font: str) -> bool:
    """True when ``font`` is a maths face (strong evidence + protected text).

    Order matters: strong maths evidence first, then the text-face protection,
    then the TeX encoding family (OML/OMS/OMX/MSAM/MSBM/EUFM), and only then
    the legacy substring hints (which still contain the broad "TEX"/"STIX" but
    can no longer override a known text family).
    """
    name = (font or "").upper()
    if not name:
        return False
    if any(hint in name for hint in MATH_FONT_STRONG_HINTS):
        return True
    if is_text_font(name):
        return False
    if tex_font_family(name) in ("oml", "oms", "omx", "msbm", "msam", "eufm"):
        return True
    return any(hint in name for hint in MATH_FONT_HINTS)


def contains_math_char(text: str) -> bool:
    return any(ch in MATH_CHARS for ch in text)


def math_glyph_count(text: str) -> int:
    """Number of characters that are unambiguous maths glyphs.

    Used as a fallback evidence signal for display equations in papers whose
    formulas are set in a text face (so the font ratio is not decisive).
    """
    return sum(1 for ch in text or "" if ch in MATH_CHARS)


# Operators/relations that structure a formula.  A line that is centered or
# indented, wide, and carries one of these next to maths glyphs is a display
# equation even when most of its characters come from a text font.
STRUCTURE_CHARS = frozenset(
    "=<>+−-±∓×÷⋅·∗∘⊗⊕⊖≤≥≠≈≡≃≅∼∝≪≫∈∉∋⊂⊃⊆⊇∪∩∖∑∏∫∬∮∂∇→←↔⇒⇐⇔↦"
)


def has_structure_char(text: str) -> bool:
    return any(ch in STRUCTURE_CHARS for ch in text or "")


def contains_cjk(text: str) -> bool:
    return bool(CJK_RE.search(text))


# ---------------------------------------------------------------------------
# TeX font decoding (OMS / OML / OT1 / OMX / MSBM)
# ---------------------------------------------------------------------------

# Font-name prefix -> TeX encoding family.  Longest prefixes first.
TEX_FONT_FAMILY_HINTS: Tuple[Tuple[str, str], ...] = (
    ("CMEX", "omx"),
    ("CMSY", "oms"),
    ("CMMI", "oml"),
    ("CMSL", "ot1"),
    ("CMBX", "ot1"),
    ("CMTI", "ot1"),
    ("CMSS", "ot1"),
    ("CMTT", "ot1"),
    ("CMR", "ot1"),
    ("MSBM", "msbm"),
    ("MSAM", "msam"),
    ("EUFM", "eufm"),
    ("EUSM", "eufm"),
)


def tex_font_family(font_name: str) -> str:
    """Return the TeX encoding family for a Computer-Modern-style font name."""
    if not font_name:
        return ""
    name = font_name.split("+")[-1].upper().replace("-", "").replace(" ", "")
    for hint, family in TEX_FONT_FAMILY_HINTS:
        if name.startswith(hint):
            return family
    return ""


_GREEK_NAMES: Dict[str, str] = {
    "alpha": "\u03b1", "beta": "\u03b2", "gamma": "\u03b3", "delta": "\u03b4",
    "epsilon": "\u03b5", "epsilon1": "\u03f5", "zeta": "\u03b6", "eta": "\u03b7",
    "theta": "\u03b8", "theta1": "\u03d1", "iota": "\u03b9", "kappa": "\u03ba",
    "lambda": "\u03bb", "mu": "\u03bc", "nu": "\u03bd", "xi": "\u03be",
    "omicron": "\u03bf", "pi": "\u03c0", "pi1": "\u03d6", "rho": "\u03c1",
    "rho1": "\u03f1", "sigma": "\u03c3", "sigma1": "\u03c2", "tau": "\u03c4",
    "upsilon": "\u03c5", "phi": "\u03c6", "phi1": "\u03d5", "chi": "\u03c7",
    "psi": "\u03c8", "omega": "\u03c9",
    "Gamma": "\u0393", "Delta": "\u0394", "Theta": "\u0398", "Lambda": "\u039b",
    "Xi": "\u039e", "Pi": "\u03a0", "Sigma": "\u03a3", "Upsilon": "\u03a5",
    "Phi": "\u03a6", "Psi": "\u03a8", "Omega": "\u03a9",
    "Omegainv": "\u2126",
}

# Adobe-glyph-name style text glyphs shared by OT1 and the maths fonts.
_GLYPH_TEXT: Dict[str, str] = {
    "space": " ", "exclam": "!", "quotedbl": '"', "numbersign": "#",
    "dollar": "$", "percent": "%", "ampersand": "&", "quotesingle": "'",
    "parenleft": "(", "parenright": ")", "asterisk": "*", "plus": "+",
    "comma": ",", "hyphen": "-", "period": ".", "slash": "/",
    "zero": "0", "one": "1", "two": "2", "three": "3", "four": "4",
    "five": "5", "six": "6", "seven": "7", "eight": "8", "nine": "9",
    "colon": ":", "semicolon": ";", "less": "<", "equal": "=", "greater": ">",
    "question": "?", "at": "@", "bracketleft": "[", "backslash": "\\",
    "bracketright": "]", "asciicircum": "^", "underscore": "_", "grave": "`",
    "braceleft": "{", "bar": "|", "braceright": "}", "asciitilde": "~",
    "quoteleft": "\u2018", "quoteright": "\u2019",
    "quotedblleft": "\u201c", "quotedblright": "\u201d",
    "endash": "\u2013", "emdash": "\u2014", "bullet": "\u2022",
    "circumflex": "^", "tilde": "~", "dotaccent": "\u02d9",
    "ring": "\u02da", "cedilla": "\u00b8", "hungarumlaut": "\u02dd",
    "ogonek": "\u02db", "caron": "\u02c7", "breve": "\u02d8",
    "macron": "\u00af", "dagger": "\u2020", "daggerdbl": "\u2021",
    "section": "\u00a7", "paragraph": "\u00b6", "degree": "\u00b0",
    "dotlessi": "\u0131", "dotlessj": "\u0237",
    "fi": "fi", "fl": "fl", "ff": "ff", "ffi": "ffi", "ffl": "ffl",
    "germandbls": "\u00df", "ae": "\u00e6", "oe": "\u0153",
    "AE": "\u00c6", "OE": "\u0152", "Oslash": "\u00d8", "oslash": "\u00f8",
    "Lslash": "\u0141", "lslash": "\u0142", "copyright": "\u00a9",
    "registered": "\u00ae", "sterling": "\u00a3", "yen": "\u00a5",
    # maths relations / operators (OMS / OML)
    "minus": "\u2212", "periodcentered": "\u00b7", "multiply": "\u00d7",
    "divide": "\u00f7", "plusminus": "\u00b1", "minusplus": "\u2213",
    "lessequal": "\u2264", "greaterequal": "\u2265", "notequal": "\u2260",
    "approxequal": "\u2248", "equivalence": "\u2261", "similar": "\u223c",
    "proportional": "\u221d", "element": "\u2208", "notelement": "\u2209",
    "universal": "\u2200", "existential": "\u2203", "logicalnot": "\u00ac",
    "logicaland": "\u2227", "logicalor": "\u2228", "intersection": "\u2229",
    "union": "\u222a", "unionmulti": "\u228e", "emptyset": "\u2205",
    "infinity": "\u221e", "partialdiff": "\u2202", "nabla": "\u2207",
    "gradient": "\u2207", "arrowright": "\u2192", "arrowleft": "\u2190",
    "arrowdblright": "\u21d2", "arrowdblleft": "\u21d0",
    "arrowdblboth": "\u21d4", "arrowboth": "\u2194", "mapsto": "\u21a6",
    "arrowup": "\u2191", "arrowdown": "\u2193",
    "summation": "\u2211", "product": "\u220f", "integral": "\u222b",
    "contintegral": "\u222e", "radical": "\u221a", "prime": "\u2032",
    "asteriskmath": "\u2217", "star": "\u22c6", "dotmath": "\u22c5",
    "circlemultiply": "\u2297", "circleplus": "\u2295",
    "circleminus": "\u2296", "circlebartop": "\u2299",
    "triangle": "\u25b3", "triangleleft": "\u25c1", "triangleright": "\u25b7",
    "angleleft": "\u27e8", "angleright": "\u27e9",
    "aleph": "\u2135", "weierstrass": "\u2118", "Rfractur": "\u211c",
    "Ifractur": "\u2111", "latticetop": "\u22a4", "perpendicular": "\u22a5",
    "follows": "\u227b", "precedes": "\u227a",
    "followsequal": "\u2ab0", "precedesequal": "\u2aaf",
    "negationslash": "\u00ac",
}

# Big-operator glyph names (OMX) -> canonical Unicode; LaTeX falls back to
# _LATEX mapping of the Unicode character.
_OMX_BIGOPS: Dict[str, str] = {
    "summationtext": "\u2211", "summationdisplay": "\u2211",
    "producttext": "\u220f", "productdisplay": "\u220f",
    "coproducttext": "\u2210", "coproductdisplay": "\u2210",
    "integraltext": "\u222b", "integraldisplay": "\u222b",
    "integraloptext": "\u222b", "integralopdisplay": "\u222b",
    "uniontext": "\u22c3", "uniondisplay": "\u22c3",
    "intersectiontext": "\u22c2", "intersectiondisplay": "\u22c2",
    "unionsqtext": "\u2294", "unionsqdisplay": "\u2294",
    "intersectionsqtext": "\u2293", "intersectionsqdisplay": "\u2293",
    "summationdisplay": "\u2211",
    "circleplustext": "\u2295", "circleplusdisplay": "\u2295",
    "circlemultiplytext": "\u2297", "circlemultiplydisplay": "\u2297",
    "logicalandtext": "\u22c0", "logicalanddisplay": "\u22c0",
    "logicalortext": "\u22c1", "logicalordisplay": "\u22c1",
}

# Stretchy horizontal brace pieces (\underbrace / \overbrace).  An underbrace
# is built from two upward-curving *end* tips plus a downward middle cusp; an
# overbrace has the mirrored arrangement, so only the outer tips identify the
# brace orientation:
#   underbrace: bracehtipupleft ... bracehtipupright  (middle: down* pair)
#   overbrace:  bracehtipdownleft ... bracehtipdownright (middle: up* pair)
_OMX_BRACE_TIPS: Dict[str, Tuple[str, str]] = {
    "bracehtipupleft": ("\u23df", "under_l"),
    "bracehtipupright": ("\u23df", "under_r"),
    "bracehtipdownleft": ("\u23de", "over_l"),
    "bracehtipdownright": ("\u23de", "over_r"),
}

_OMX_DELIM_RE = re.compile(
    r"^(paren|bracket|brace|angle|floor|ceiling|slash|backslash)"
    r"(left|right)(big|Big|bigg|Bigg|ex|tp|bt|mid|btp|ext)?$"
)
_OMX_DELIM_CHARS: Dict[str, Tuple[str, str]] = {
    "paren": ("(", ")"),
    "bracket": ("[", "]"),
    "brace": ("{", "}"),
    "angle": ("\u27e8", "\u27e9"),
    "floor": ("\u230a", "\u230b"),
    "ceiling": ("\u2308", "\u2309"),
    "slash": ("/", "/"),
    "backslash": ("\\", "\\"),
}


def _glyph_mapping(family: str, name: str) -> Optional[Tuple[str, str, str]]:
    """Map a TeX glyph name to ``(canonical_text, latex_override, kind)``."""
    if not name:
        return None
    if name in _GREEK_NAMES:
        return (_GREEK_NAMES[name], "", "")
    if family == "omx":
        if name in _OMX_BIGOPS:
            return (_OMX_BIGOPS[name], "", "bigop")
        tip = _OMX_BRACE_TIPS.get(name)
        if tip is not None:
            return (tip[0], "", tip[1])
        match = _OMX_DELIM_RE.match(name)
        if match is not None:
            pair = _OMX_DELIM_CHARS.get(match.group(1))
            if pair is not None:
                side = match.group(2)
                if side == "left":
                    return (pair[0], "", "delim_l")
                return (pair[1], "", "delim_r")
        if name.startswith("radical"):
            return ("\u221a", "", "radical")
        if name.startswith("arrow"):
            text = _GLYPH_TEXT.get(name)
            if text:
                return (text, "", "")
        return None
    if family == "oms":
        if len(name) == 1 and "A" <= name <= "Z":
            return (name, "\\mathcal{" + name + "}", "cal")
        if name in _GLYPH_TEXT:
            return (_GLYPH_TEXT[name], "", "")
        return None
    if family == "msbm":
        if len(name) == 1 and "A" <= name <= "Z":
            return (name, "\\mathbb{" + name + "}", "bb")
        if name in _GLYPH_TEXT:
            return (_GLYPH_TEXT[name], "", "")
        return None
    if family == "oml":
        if name in _GLYPH_TEXT:
            return (_GLYPH_TEXT[name], "", "")
        if len(name) == 1 and name.isalpha():
            return (name, "", "")
        return None
    # OT1 / MSAM / EUFM and generic text fonts
    if name in _GLYPH_TEXT:
        return (_GLYPH_TEXT[name], "", "")
    if len(name) == 1 and name.isalpha():
        return (name, "", "")
    return None


def _parse_hex_bytes(value: str) -> bytes:
    value = value.strip().strip("<>")
    if len(value) % 2:
        value = "0" + value
    try:
        return bytes.fromhex(value)
    except ValueError:
        return b""


def _parse_tounicode_cmap(stream: bytes) -> Dict[int, str]:
    """Parse a ToUnicode CMap into ``code -> unicode string``."""
    mapping: Dict[int, str] = {}
    try:
        text = stream.decode("latin-1")
    except Exception:  # noqa: BLE001 - defensive
        return mapping
    for block in re.finditer(r"beginbfchar(.*?)endbfchar", text, re.S):
        for src, dst in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block.group(1)):
            code_bytes = _parse_hex_bytes(src)
            dst_bytes = _parse_hex_bytes(dst)
            if not code_bytes:
                continue
            code = int.from_bytes(code_bytes, "big")
            mapping[code] = "".join(chr(int.from_bytes(dst_bytes[i : i + 2], "big")) for i in range(0, len(dst_bytes), 2))
    for block in re.finditer(r"beginbfrange(.*?)endbfrange", text, re.S):
        body = block.group(1)
        for match in re.finditer(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", body):
            lo = int.from_bytes(_parse_hex_bytes(match.group(1)), "big")
            hi = int.from_bytes(_parse_hex_bytes(match.group(2)), "big")
            dst = int.from_bytes(_parse_hex_bytes(match.group(3)), "big")
            if hi - lo > 512:
                continue
            for offset in range(hi - lo + 1):
                mapping[lo + offset] = chr(dst + offset)
    return mapping


@dataclass
class FontInfo:
    name: str
    family: str
    code2name: Dict[int, str]
    unicode2code: Dict[int, int]


class FontDecoder:
    """Decode PyMuPDF characters using embedded Type1 encodings for TeX fonts.

    Only fonts whose names identify a TeX encoding family are processed; other
    fonts keep PyMuPDF's decoded text unchanged.
    """

    def __init__(self, doc) -> None:
        self.by_name: Dict[str, FontInfo] = {}
        if doc is None:
            return
        discovered: Dict[Tuple[int, str, str], None] = {}
        try:
            for page_no in range(doc.page_count):
                page = doc[page_no]
                try:
                    fonts = page.get_fonts(full=True)
                except Exception:  # noqa: BLE001 - malformed page
                    continue
                for entry in fonts:
                    try:
                        xref = int(entry[0])
                        basefont = str(entry[3] or "")
                    except (TypeError, ValueError, IndexError):
                        continue
                    stripped = basefont.split("+")[-1]
                    family = tex_font_family(stripped)
                    if not family:
                        continue
                    discovered[(xref, stripped, family)] = None
        except Exception:  # noqa: BLE001 - defensive: decoding is best effort
            return
        for (xref, stripped, family) in discovered:
            info = self._load_font(doc, xref, stripped, family)
            if info is None:
                continue
            self.by_name.setdefault(stripped, info)
            self.by_name.setdefault(stripped.lower(), info)

    def _load_font(self, doc, xref: int, name: str, family: str) -> Optional[FontInfo]:
        code2name: Dict[int, str] = {}
        try:
            font_data = doc.extract_font(xref)
            buffer = font_data[3] if len(font_data) > 3 else b""
            if buffer:
                text = buffer.decode("latin-1", "ignore")
                start = text.find("/Encoding")
                if start >= 0:
                    end = text.find("readonly def", start)
                    segment = text[start:end if end > 0 else start + 20000]
                    for match in re.finditer(r"dup\s+(\d+)\s*/([^\s/]+)\s+put", segment):
                        code2name[int(match.group(1))] = match.group(2)
        except Exception:  # noqa: BLE001 - font program may be unparsable
            pass
        code2unicode: Dict[int, str] = {}
        try:
            key = doc.xref_get_key(xref, "ToUnicode")
            if key and key[0] == "xref":
                target = int(key[1].split()[0])
                code2unicode = _parse_tounicode_cmap(doc.xref_stream(target) or b"")
        except Exception:  # noqa: BLE001
            code2unicode = {}
        unicode2code: Dict[int, int] = {}
        for code, char in sorted(code2unicode.items()):
            if len(char) != 1:
                continue
            if code in code2name:
                unicode2code.setdefault(ord(char), code)
        for code in sorted(code2name):
            if code in code2unicode and len(code2unicode[code]) == 1:
                unicode2code.setdefault(ord(code2unicode[code]), code)
        if not code2name and not unicode2code:
            return None
        return FontInfo(name=name, family=family, code2name=code2name, unicode2code=unicode2code)

    def decode_span(self, font_name: str, raw_chars: Sequence[dict]) -> Tuple[str, List[Glyph]]:
        info = self.by_name.get(font_name)
        if info is None:
            stripped = str(font_name or "").split("+")[-1]
            info = self.by_name.get(stripped) or self.by_name.get(stripped.lower())
        text_parts: List[str] = []
        glyphs: List[Glyph] = []
        for raw in raw_chars:
            value = raw.get("c", "")
            for char in value:
                glyph = self._decode_char(info, char)
                text_parts.append(glyph.text)
                glyphs.append(glyph)
        return "".join(text_parts), glyphs

    def _decode_char(self, info: Optional[FontInfo], char: str) -> Glyph:
        if not char:
            return Glyph(raw=char)
        # Whitespace must stay whitespace.  Computer Modern maths fonts encode a
        # space glyph at a slot whose TeX glyph name is not a space (CMMI code 32
        # is /psi in the embedded encoding), so mapping it through the TeX table
        # turns every math-font space into "ψ" ("=ψp_{0}" instead of "= p_{0}",
        # "CONSTRUCTINGψp_{t}" instead of "CONSTRUCTING p_{t}").  MuPDF already
        # decoded the glyph as whitespace, so trust that.
        if char.isspace():
            return Glyph(text=char, raw=char)
        codepoint = ord(char)
        name = ""
        if info is not None:
            if codepoint <= 0xFF:
                name = info.code2name.get(codepoint, "")
            else:
                code = info.unicode2code.get(codepoint)
                if code is not None:
                    name = info.code2name.get(code, "")
            if name:
                mapping = _glyph_mapping(info.family, name)
                if mapping is not None:
                    text, latex, kind = mapping
                    return Glyph(text=text, latex=latex, kind=kind, name=name, raw=char)
                if info.family:
                    # Known TeX-font glyph we do not understand: never leak the
                    # builtin-encoding lookalike character into maths text.
                    if codepoint < 32 or 0x7F <= codepoint < 0xA0:
                        return Glyph(text="", kind="unknown", name=name, raw=char)
            if 0xE000 <= codepoint <= 0xF8FF:
                return Glyph(text="", kind="unknown", name=name, raw=char)
        return Glyph(text=char, raw=char)


def pieces_from_spans(spans: Iterable) -> List[Piece]:
    """Convert page spans to pieces; merge dangling ``_`` / ``^`` spans forward."""
    raw: List[Piece] = []
    for s in spans:
        text = s.text
        if not text:
            continue
        glyphs = tuple(getattr(s, "chars", ()) or ())
        raw.append(
            Piece(text, s.font, s.size, s.flags, tuple(s.bbox), tuple(s.origin), glyphs)
        )
    merged: List[Piece] = []
    i = 0
    while i < len(raw):
        piece = raw[i]
        stripped = piece.text.strip()
        dangling = stripped in ("_", "^") or stripped.endswith("_") or stripped.endswith("^")
        if dangling and i + 1 < len(raw):
            nxt = raw[i + 1]
            bbox = (
                min(piece.x0, nxt.x0),
                min(piece.y0, nxt.y0),
                max(piece.x1, nxt.x1),
                max(piece.y1, nxt.y1),
            )
            merged.append(
                Piece(
                    piece.text + nxt.text,
                    piece.font,
                    piece.size,
                    piece.flags,
                    bbox,
                    piece.origin,
                    piece.glyphs + nxt.glyphs,
                )
            )
            i += 2
            continue
        merged.append(piece)
        i += 1
    return merged


# Formatting characters that must never reach the LaTeX: variation selectors
# (𝒞︀), soft hyphens and zero-width joiners are invisible in the PDF text.
_INVISIBLE_CHARS = frozenset(
    [chr(code) for code in range(0xFE00, 0xFE10)]
    + ["\u00ad", "\u200b", "\u200c", "\u200d", "\u2060", "\ufeff"]
)

# Styled mathematical letters whose base is a *variable*: italic faces.
_VARIABLE_MATH_STYLES = frozenset({"italic", "bold_italic", "sans_italic"})
# Styled letters that carry their own LaTeX command per base letter.
_SCRIPT_MATH_COMMANDS = {"script": "mathcal", "fraktur": "mathfrak", "double": "mathbb"}


def _nfkc_math_base(ch: str) -> Optional[str]:
    """NFKC base character of a Unicode maths symbol, or None outside the range."""
    if not ch or len(ch) != 1:
        return None
    code = ord(ch)
    if not (
        MATH_ALNUM_MIN <= code <= MATH_ALNUM_MAX
        or MATH_LETTERLIKE_MIN <= code <= MATH_LETTERLIKE_MAX
    ):
        return None
    base = unicodedata.normalize("NFKC", ch)
    if not base or base == ch:
        return None
    return base


def _math_alnum_style(ch: str) -> str:
    """Style class of a U+1D400-U+1D7FF mathematical alphanumeric character.

    ``italic``/``bold_italic``/``sans_italic`` are variables (single letters);
    ``bold``/``sans``/``mono`` are upright text words; ``script``/``fraktur``/
    ``double`` map to ``\\mathcal``/``\\mathfrak``/``\\mathbb``.  Anything else
    (including U+2100-U+214F letterlike symbols) returns "".
    """
    if not ch or len(ch) != 1:
        return ""
    code = ord(ch)
    if not (MATH_ALNUM_MIN <= code <= MATH_ALNUM_MAX):
        return ""
    name = unicodedata.name(ch, "")
    if "MATHEMATICAL" not in name:
        return ""
    if "BOLD ITALIC" in name:
        return "bold_italic"
    if "ITALIC" in name:
        return "sans_italic" if "SANS-SERIF" in name else "italic"
    if "SANS-SERIF" in name:
        return "sans"
    if "DOUBLE-STRUCK" in name:
        return "double"
    if "SCRIPT" in name:
        return "script"
    if "FRAKTUR" in name:
        return "fraktur"
    if "MONOSPACE" in name:
        return "mono"
    if "BOLD" in name:
        return "bold"
    return "italic"


def _ascii_char_latex(ch: str) -> str:
    if ch in "\\$%&#{}":
        return "\\" + ch
    if ch == "~":
        return r"\sim"
    if ch == "_":
        return r"\_"
    if ch == "^":
        return r"\^{}"
    return ch


def _map_unicode_char(ch: str) -> Optional[str]:
    """Map one Unicode symbol to LaTeX; ``None`` when it cannot be mapped.

    The exact :data:`_LATEX` table wins first (ℤ stays ``\\mathbb{Z}``, not
    ASCII "Z"); styled Unicode maths characters (U+1D400-U+1D7FF) are rendered
    through their style, and only then is the NFKC base looked up, so
    𝒱/𝛾/𝑓/𝖨 become ``\\mathcal{V}``/``\\gamma``/``f``/``\\mathrm{I}`` instead of being
    dropped by :func:`sanitize_latex`.
    """
    if _math_alnum_style(ch):
        return _map_math_alnum_styled_char(ch)
    mapped = _LATEX.get(ch)
    if mapped is not None:
        return mapped
    base = _nfkc_math_base(ch)
    if base is None:
        return None
    mapped = _LATEX.get(base)
    if mapped is not None:
        return mapped
    if base.isascii():
        return _ascii_char_latex(base)
    return None


def _map_math_alnum_styled_char(ch: str) -> str:
    """One styled Unicode maths character -> LaTeX (used by sanitize fallback)."""
    style = _math_alnum_style(ch)
    if not style:
        return ""
    if style in _VARIABLE_MATH_STYLES:
        return _map_math_alnum_variable(ch)
    base = unicodedata.normalize("NFKC", ch)
    if len(base) != 1:
        return ""
    if style in _SCRIPT_MATH_COMMANDS:
        command = _SCRIPT_MATH_COMMANDS[style]
        if base.isascii() and base.isalnum():
            return "\\" + command + "{" + base + "}"
        return _map_unicode_char(base) or ""
    if base.isascii():
        return base if base.isdigit() else "\\mathrm{" + base + "}"
    return _map_unicode_char(base) or ""


def _map_math_alnum_variable(ch: str) -> str:
    """One italic/bold-italic styled letter -> a plain maths variable."""
    base = unicodedata.normalize("NFKC", ch)
    if len(base) != 1:
        return ""
    mapped = _map_unicode_char(base)
    if mapped is not None:
        return mapped
    return base if base.isascii() else ""


def _render_math_alnum_upright(base_word: str, style: str) -> str:
    """Upright styled run -> ``\\mathrm`` word / per-letter script command/digits."""
    if not base_word:
        return ""
    if style in _SCRIPT_MATH_COMMANDS:
        command = _SCRIPT_MATH_COMMANDS[style]
        out: List[str] = []
        for base in base_word:
            if base.isascii() and base.isalnum():
                out.append("\\" + command + "{" + base + "}")
            else:
                out.append(_map_unicode_char(base) or "")
        return "".join(out)
    if all(base.isascii() for base in base_word):
        if base_word.isdigit():
            return base_word
        if style == "mono" and len(base_word) > 1:
            return "\\mathtt{" + base_word + "}"
        return "\\mathrm{" + base_word + "}"
    return "".join(_map_unicode_char(base) or "" for base in base_word)


def _latexify_math_alnum(text: str, start: int, unknown: List[int]):
    """Render the styled Unicode maths run at ``start``; returns (latex, next)."""
    style = _math_alnum_style(text[start])
    if not style:
        return _map_char(text[start], unknown), start + 1
    if style in _VARIABLE_MATH_STYLES:
        return _map_math_alnum_variable(text[start]), start + 1
    end = start + 1
    while end < len(text) and _math_alnum_style(text[end]) == style:
        end += 1
    bases = [unicodedata.normalize("NFKC", text[index]) for index in range(start, end)]
    base_word = "".join(base for base in bases if len(base) == 1)
    return _render_math_alnum_upright(base_word, style), end


def _map_char(ch: str, unknown: List[int]) -> str:
    # C0/C1 controls are not glyphs: math fonts sometimes expose glyph IDs
    # directly (e.g. \x02, \x10), which otherwise leak into HTML/PDF text.
    if ch and (ord(ch) < 32 or 0x7f <= ord(ch) < 0xa0 or 0xe000 <= ord(ch) <= 0xf8ff):
        unknown.append(1)
        return ""
    if ch in _INVISIBLE_CHARS:
        return ""
    mapped = _map_unicode_char(ch)
    if mapped is not None:
        return mapped
    if ch.isascii():
        return _ascii_char_latex(ch)
    unknown.append(1)
    return ch


def _token_after_marker(text: str, start: int) -> Tuple[str, int]:
    """Return (token_text, next_index) for the token after ``_``/``^``."""
    if start >= len(text):
        return "", start
    if text[start] == "{":
        depth = 0
        for j in range(start, len(text)):
            if text[j] == "{":
                depth += 1
            elif text[j] == "}":
                depth -= 1
                if depth == 0:
                    return text[start + 1 : j], j + 1
        return text[start + 1 :], len(text)
    m = re.match(r"[0-9]+", text[start:])
    if m:
        return m.group(0), start + len(m.group(0))
    m = re.match(r"[A-Za-z]+", text[start:])
    if m:
        return m.group(0), start + len(m.group(0))
    return text[start], start + 1


def _is_italic_math_font(font: str) -> bool:
    name = font.upper()
    return any(hint in name for hint in ITALIC_MATH_HINTS)


def _is_blackboard_font(font: str) -> bool:
    name = font.upper()
    return "MSBM" in name or "BB" in name or "BLACKBOARD" in name


def latexify_text(
    text: str,
    unknown: List[int],
    font: str = "",
    overrides: Optional[Dict[str, str]] = None,
) -> str:
    """Convert one span's text to LaTeX-ish math text (no outer delimiters).

    ``overrides`` maps placeholder characters (used for glyphs whose canonical
    Unicode character cannot express the LaTeX command, e.g. ``\\mathbb{E}`` or
    ``\\mathcal{D}``) to explicit LaTeX commands.
    """
    out: List[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if overrides and ch in overrides:
            out.append(overrides[ch])
            i += 1
            continue
        if ch in "_^":
            token, nxt = _token_after_marker(text, i + 1)
            if token:
                inner = latexify_text(token, unknown, font, overrides)
                out.append(("_{" if ch == "_" else "^{") + inner + "}")
            else:
                out.append("\\_" if ch == "_" else "\\^{}")
            i = nxt
            continue
        if ch == "√":
            out.append(SQRT_MARK)
            i += 1
            continue
        if ch in ("Σ", "∑", "∏", "∫") and re.match(r"\s*[_^]", text[i + 1 :]):
            out.append({"Σ": "\\sum", "∑": "\\sum", "∏": "\\prod", "∫": "\\int"}[ch])
            i += 1
            continue
        if ch == "∛":
            out.append("\\sqrt[3]{}")
            i += 1
            continue
        if ch.isascii() and ch.isalpha():
            j = i
            while j < n and text[j].isascii() and text[j].isalpha():
                j += 1
            word = text[i:j]
            if _is_blackboard_font(font) and len(word) == 1 and word.isupper():
                out.append("\\mathbb{" + word + "}")
            else:
                out.append(_latex_word(word, font))
            i = j
            continue
        if ch.isascii() and (ch.isdigit() or ch == "."):
            j = i
            while j < n and text[j].isascii() and (text[j].isdigit() or text[j] == "."):
                j += 1
            out.append(text[i:j])
            i = j
            continue
        if ch == " ":
            out.append(" ")
            i += 1
            continue
        if _math_alnum_style(ch):
            # Styled Unicode maths letters/digits (𝛾, 𝑓, 𝖨𝗇𝖺𝖼𝗍𝗂𝗏𝖾, 𝒱, 𝔇).
            rendered, i = _latexify_math_alnum(text, i, unknown)
            out.append(rendered)
            continue
        out.append(_map_char(ch, unknown))
        i += 1
    return "".join(out)


_PLACEHOLDER_BASE = 0xE100


def latexify_piece(piece: "Piece", unknown: List[int]) -> Tuple[str, str]:
    """Return ``(latex, plain)`` for one piece.

    ``plain`` is the canonical Unicode linearisation used for ``source_lines``;
    ``latex`` may contain explicit commands recovered from TeX font encodings.
    """
    glyphs = piece.glyphs
    plain = piece.text
    if not glyphs:
        return latexify_text(piece.text, unknown, piece.font), plain
    overrides: Dict[str, str] = {}
    parts: List[str] = []
    next_slot = 0
    for glyph in glyphs:
        if glyph.kind == "unknown" and not glyph.text:
            unknown.append(1)
            continue
        if glyph.latex:
            marker = chr(_PLACEHOLDER_BASE + next_slot)
            next_slot += 1
            overrides[marker] = glyph.latex
            parts.append(marker)
        else:
            parts.append(glyph.text)
    text = "".join(parts)
    latex = latexify_text(text, unknown, piece.font, overrides or None)
    return latex, plain


def _latex_word(word: str, font: str = "") -> str:
    if word in MATH_FUNCS:
        return "\\" + word
    if len(word) == 1:
        return word
    if word.upper() == word and word in UPRIGHT_ACRONYMS:
        return "\\mathrm{" + word + "}"
    if word.islower() or (word[0].isupper() and not word.isupper()):
        # word-like token ("pos", "step", "Concat", "MultiHead", "LayerNorm")
        return "\\mathrm{" + word + "}"
    if _is_italic_math_font(font):
        return word  # product of italic variables, e.g. "QK"
    return "\\mathrm{" + word + "}"



def resolve_sqrt(latex: str) -> str:
    """Resolve ``SQRT_MARK`` placeholders greedily: everything after √ is radicand."""
    while SQRT_MARK in latex:
        idx = latex.index(SQRT_MARK)
        prefix = latex[:idx]
        rest = latex[idx + len(SQRT_MARK) :]
        # Back off over separators that cannot start a radicand.
        m = re.match(r"^[\s=,;:+\-]*", rest)
        lead = m.group(0) if m else ""
        radicand = rest[len(lead) :]
        latex = prefix + "\\sqrt{" + radicand + "}" + lead
    return latex


def _build_known_commands() -> set:
    commands: set = set()
    for value in _LATEX.values():
        match = re.match(r"\\([A-Za-z]+)", value)
        if match:
            commands.add(match.group(1))
    commands.update(MATH_FUNCS)
    commands.update(
        {
            "mathrm", "mathbb", "mathcal", "operatorname", "frac", "sqrt",
            "text", "textbf", "textit", "textrm", "ldots", "cdots", "vdots",
            "ddots", "dots", "langle", "rangle", "lceil", "rceil",
            "lfloor", "rfloor", "left", "right", "big", "Big", "bigg",
            "Bigg", "quad", "qquad", "overline", "underline", "underbrace",
            "overbrace", "begin", "end", "aligned", "alignedat", "split",
            "array", "displaystyle", "textstyle", "scriptstyle", "tag",
            "binom", "widetilde", "widehat", "hat", "bar", "vec", "dot",
            "ddot", "tilde", "pm", "mp", "ast", "star", "diamond", "bullet",
            "sharp", "flat", "mid", "vert", "Vert", "not", "neg", "to",
            "gets", "iff", "implies", "land", "lor", "lnot", "cup", "cap",
            "setminus", "emptyset", "varnothing", "mathrm", "mathit",
        }
    )
    return commands


KNOWN_COMMANDS = _build_known_commands()


def _build_command_sep_re() -> "re.Pattern[str]":
    alternation = "|".join(
        re.escape(cmd) for cmd in sorted(KNOWN_COMMANDS, key=len, reverse=True)
    )
    return re.compile(r"\\(" + alternation + r")")


_COMMAND_SEP_RE = _build_command_sep_re()


def _separate_control_words(latex: str) -> str:
    def repl(match: "re.Match[str]") -> str:
        end = match.end()
        if end < len(latex) and latex[end].isalpha():
            return "\\" + match.group(1) + " "
        return "\\" + match.group(1)

    return _COMMAND_SEP_RE.sub(repl, latex)


# ---------------------------------------------------------------------------
# LaTeX sanity: KaTeX-parseable output is a contract for high confidence
# ---------------------------------------------------------------------------


def _script_scan(latex: str, repair: bool) -> Tuple[List[str], str]:
    """Detect (and optionally repair) double sub/superscripts.

    Walks the LaTeX token stream keeping a per-group "scripts already used"
    state.  A new atom or an empty group resets the state; seeing the same
    script direction twice for one base is a TeX error.

    ``{}`` is an empty group, i.e. an atom: TeX (and KaTeX) accept
    ``x_{a}{}_{b}`` because the empty group starts a fresh base, and
    :func:`cleanup_math` inserts ``{}`` between adjacent scripts precisely to
    make them legal.  It must therefore reset the parent frame's script state
    instead of opening a scope.
    """
    problems: List[str] = []
    out: List[str] = []
    frames: List[dict] = [{"used": set()}]
    idx = 0
    length = len(latex)
    while idx < length:
        char = latex[idx]
        if char == "\\":
            match = re.match(r"\\([A-Za-z]+)", latex[idx:])
            if match:
                out.append(match.group(0))
                idx += len(match.group(0))
            else:
                out.append(latex[idx : idx + 2])
                idx += 2
            frames[-1]["used"].clear()
            continue
        if char in "^_":
            if char in frames[-1]["used"]:
                problems.append(
                    "double " + ("superscript" if char == "^" else "subscript")
                )
                if repair:
                    out.append("{}")
                    frames[-1]["used"].clear()
            frames[-1]["used"].add(char)
            out.append(char)
            idx += 1
            continue
        if char == "{":
            if idx + 1 < length and latex[idx + 1] == "}":
                # Empty group: an atom, not a script scope.
                out.append("{}")
                idx += 2
                frames[-1]["used"].clear()
                continue
            frames.append({"used": set()})
            out.append(char)
            idx += 1
            continue
        if char == "}":
            if len(frames) > 1:
                frames.pop()
            out.append(char)
            idx += 1
            continue
        if char.isspace():
            out.append(char)
            idx += 1
            continue
        frames[-1]["used"].clear()
        out.append(char)
        idx += 1
    return problems, "".join(out)


def validate_latex(latex: str) -> List[str]:
    """Return a list of problems that would make KaTeX reject ``latex``."""
    problems: List[str] = []
    if not latex or not latex.strip():
        return ["empty latex"]
    # balanced braces (escaped braces do not count)
    depth = 0
    idx = 0
    balanced = True
    while idx < len(latex):
        char = latex[idx]
        if char == "\\":
            idx += 2
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth < 0:
                balanced = False
                break
        idx += 1
    if not balanced or depth != 0:
        problems.append("unbalanced braces")
    non_ascii = sorted({c for c in latex if ord(c) > 127})
    if non_ascii:
        problems.append("non-ASCII character(s): " + "".join(non_ascii[:12]))
    controls = sorted({c for c in latex if ord(c) < 32 and c not in "\t\n\r"})
    if controls:
        problems.append("control character(s): " + "".join(f"\\x{ord(c):02x}" for c in controls[:12]))
    for match in re.finditer(r"\\([A-Za-z]+)", latex):
        command = match.group(1)
        if command not in KNOWN_COMMANDS:
            problems.append(f"unknown command \\{command}")
    # ``{}`` is a legal empty group (an atom that starts a fresh script base),
    # so ``x_{a}{}_{b}`` is valid and is emitted by cleanup_math/sanitize_latex
    # on purpose.  Only scripts with nothing between them are TeX errors; this
    # mirrors the ``{}`` handling in :func:`_script_scan`.
    if re.search(r"(_\{[^{}]*\})(?!\{\})(?=_)", latex):
        problems.append("double subscript")
    if re.search(r"(\^\{[^{}]*\})(?!\{\})(?=\^)", latex):
        problems.append("double superscript")
    script_problems, _repaired = _script_scan(latex, repair=False)
    problems.extend(problem for problem in script_problems if problem not in problems)
    if re.search(r"[\^_](?![A-Za-z0-9{\\])", latex):
        problems.append("dangling script marker")
    return problems


def _balance_braces(latex: str) -> Tuple[str, int]:
    out: List[str] = []
    depth = 0
    idx = 0
    removed = 0
    while idx < len(latex):
        char = latex[idx]
        if char == "\\" and idx + 1 < len(latex):
            out.append(latex[idx : idx + 2])
            idx += 2
            continue
        if char == "{":
            depth += 1
            out.append(char)
        elif char == "}":
            if depth > 0:
                depth -= 1
                out.append(char)
            else:
                removed += 1
        else:
            out.append(char)
        idx += 1
    while depth > 0:
        out.append("}")
        depth -= 1
        removed += 1
    return "".join(out), removed


def sanitize_latex(latex: str) -> Tuple[str, List[str]]:
    """Best-effort repair so the emitted LaTeX stays KaTeX-parseable.

    Only text/glyph-level repairs are used: non-ASCII glyphs are replaced by
    their LaTeX command (or dropped - never kept as look-alike characters),
    unknown commands become upright words, stray script markers are removed and
    braces are re-balanced.  Returns ``(latex, actions)``.
    """
    actions: List[str] = []
    current = latex or ""
    stripped_controls = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]", "", current)
    if stripped_controls != current:
        actions.append("stripped control characters")
        current = stripped_controls
    for _round in range(8):
        problems = validate_latex(current)
        if not problems:
            break
        before = current
        if any(ord(c) > 127 for c in current):
            replaced = 0
            dropped = 0

            def _char_repl(match: "re.Match[str]") -> str:
                nonlocal replaced, dropped
                char = match.group(0)
                if char in _INVISIBLE_CHARS:
                    # Variation selectors / soft hyphens are formatting, not glyphs.
                    return ""
                mapped = _map_unicode_char(char)
                if mapped:
                    replaced += 1
                    return mapped
                dropped += 1
                return ""

            current = re.sub(r"[^\x00-\x7f]", _char_repl, current)
            if replaced:
                actions.append(f"mapped {replaced} non-ASCII glyph(s)")
            if dropped:
                actions.append(f"dropped {dropped} unmapped glyph(s)")
        if re.search(r"(_\{[^{}]*\})(?=_)", current):
            current = re.sub(r"(_\{[^{}]*\})(?=_)", r"\1{}", current)
            actions.append("separated adjacent subscripts")
        if re.search(r"(\^\{[^{}]*\})(?=\^)", current):
            current = re.sub(r"(\^\{[^{}]*\})(?=\^)", r"\1{}", current)
            actions.append("separated adjacent superscripts")
        script_problems, repaired = _script_scan(current, repair=True)
        if repaired != current:
            current = repaired
            actions.append("repaired double scripts")
        unknown = [
            m.group(1)
            for m in re.finditer(r"\\([A-Za-z]+)", current)
            if m.group(1) not in KNOWN_COMMANDS
        ]
        if unknown:
            for command in set(unknown):
                current = re.sub(
                    "\\\\" + re.escape(command) + r"(?![A-Za-z])",
                    "\\\\mathrm{" + command + "}",
                    current,
                )
            actions.append("romanized unknown command(s): " + ", ".join(sorted(set(unknown))[:4]))
        if re.search(r"[\^_](?![A-Za-z0-9{\\])", current):
            current = re.sub(r"[\^_](?![A-Za-z0-9{\\])", "", current)
            actions.append("removed dangling script marker(s)")
        current, removed = _balance_braces(current)
        if removed:
            actions.append("re-balanced braces")
        current = _separate_control_words(current)
        current = re.sub(r"\s+", " ", current).strip()
        if current == before:
            break
    return current, actions


def plain_text_latex(source_text: str) -> str:
    """Conservative parseable fallback: glyph-mapped source text as \\text{...}."""
    unknown: List[int] = []
    mapped = latexify_text(source_text or "", unknown, font="")
    mapped = _separate_control_words(mapped)
    for command in sorted(KNOWN_COMMANDS, key=len, reverse=True):
        mapped = mapped.replace("\\" + command, "")
    mapped = re.sub(r"[{}$&#%^_\\]", " ", mapped)
    mapped = re.sub(r"\s+", " ", mapped).strip()
    return "\\text{" + mapped + "}" if mapped else ""


def cleanup_math(latex: str) -> str:
    latex = re.sub(r"\s+", " ", latex).strip()
    latex = re.sub(r"\s*=\s*", "=", latex)
    latex = re.sub(r"\(\s+", "(", latex)
    latex = re.sub(r"\s+\)", ")", latex)
    latex = re.sub(r"\s+([,;:])", r"\1", latex)
    latex = re.sub(r",\s*", ",", latex)
    # Keep control words separated from following letters: \inR -> \in R.
    latex = _separate_control_words(latex)
    # KaTeX safety: adjacent scripts would be "double superscript" errors; an
    # empty group keeps them legal without changing what is rendered.
    latex = re.sub(r"(_\{[^{}]*\})(?=_)", r"\1{}", latex)
    latex = re.sub(r"(\^\{[^{}]*\})(?=\^)", r"\1{}", latex)
    return latex


# ---------------------------------------------------------------------------
# Line-level classification helpers
# ---------------------------------------------------------------------------


@dataclass
class LineMetrics:
    base_size: float
    base_top: float
    base_baseline: float
    ref: Optional[Piece]
    math_ratio: float
    math_chars: int
    math_font_chars: int
    bold_ratio: float
    total_chars: int
    is_centered: bool = False


def is_small_caps_text(text: str, font: str, size: float, base_size: float) -> bool:
    """A text-face small-caps run (a heading/title continuation, not maths).

    TeX small caps are set as a full-size capital followed by smaller capitals
    of the same *text* face (Nimbus/Times/CMR).  Size alone therefore cannot
    mark a span as maths: the small caps continuation would turn a section
    heading ("3.1 CONSTRUCTING p_t, u_t ...") into a display equation and a
    paper title into a subscripted formula.  Only all-capital letter runs in a
    text face at script size qualify, and the caller must still check that no
    real maths glyph appears.
    """
    if is_math_font(font):
        return False
    if not (0.55 * base_size <= size <= 0.90 * base_size):
        return False
    stripped = (text or "").strip()
    if not stripped:
        return False
    letters = [ch for ch in stripped if ch.isalpha()]
    if not letters:
        return False
    if any(ch in MATH_CHARS for ch in stripped):
        return False
    return all(ch.isupper() for ch in letters)


def has_math_anchor(pieces: Sequence[Piece], index: int) -> bool:
    """True when a script-size piece is set against real maths (sub/superscript)."""
    piece = pieces[index]
    for neighbour_index in (index - 1, index + 1):
        if not (0 <= neighbour_index < len(pieces)):
            continue
        neighbour = pieces[neighbour_index]
        if is_math_font(neighbour.font) or contains_math_char(neighbour.text):
            gap = max(0.0, piece.x0 - neighbour.x1, neighbour.x0 - piece.x1)
            if gap <= 0.5 * max(piece.size, 1.0):
                return True
    return False


def line_metrics(pieces: Sequence[Piece]) -> LineMetrics:
    if not pieces:
        return LineMetrics(10.0, 0.0, 0.0, None, 0.0, 0, 0, 0.0, 0, False)
    base_size = max(p.size for p in pieces)
    candidates = [p for p in pieces if p.size >= 0.85 * base_size and p.text.strip()]
    ref = max(candidates, key=lambda p: len(p.text)) if candidates else pieces[0]
    total = 0
    math_chars = 0
    math_font_chars = 0
    bold_chars = 0
    for index, p in enumerate(pieces):
        stripped = p.text.strip()
        if not stripped:
            continue
        total += len(stripped)
        if p.is_bold:
            bold_chars += len(stripped)
        if is_math_font(p.font):
            math_font_chars += len(stripped)
            math_chars += len(stripped)
        elif (
            p.size < 0.82 * base_size
            and not is_small_caps_text(p.text, p.font, p.size, base_size)
            and has_math_anchor(pieces, index)
        ):
            # Script-size text-face glyphs count as maths only when attached to
            # an actual maths anchor (see is_small_caps_text for the reason).
            math_font_chars += len(stripped)
            math_chars += len(stripped)
        elif contains_math_char(stripped):
            math_chars += len(stripped)
    ratio = (math_chars / total) if total else 0.0
    return LineMetrics(
        base_size=base_size,
        base_top=ref.y0,
        base_baseline=ref.baseline,
        ref=ref,
        math_ratio=ratio,
        math_chars=math_chars,
        math_font_chars=math_font_chars,
        bold_ratio=(bold_chars / total) if total else 0.0,
        total_chars=total,
    )


PROSE_WORDS = frozenset(
    """
    a an the this that these those and or but if then when while for with from into
    onto over under about after before between during of in on at to by as is are was
    were be been being has have had do does did can could should would may might must
    will shall not no nor so such than too very more most less least we our you your
    it its they them their he she his her I me my one two three first second new use
    used using show shows shown results result table figure section paper method
    methods model models data set sets training loss losses function functions
    """
    .split()
)


def _prose_like_span(text: str) -> bool:
    """True when a span is ordinary prose that merely contains a math symbol.

    PyMuPDF usually returns a whole prose line as one span; a single ``×``,
    ``=`` or Greek letter must not turn that sentence into a math run, because
    the translator then keeps the whole sentence in the source language.  A run
    of several lowercase words is prose even when the stopword hits are low
    ("We presented a unified objective, called Ψ").
    """
    words = re.findall(r"[A-Za-z]{2,}", text or "")
    if len(words) < 4:
        return False
    hits = sum(1 for word in words if word.lower() in PROSE_WORDS)
    if hits >= 2 or (len(words) >= 8 and hits >= 1):
        return True
    lowercase = sum(1 for word in words if word[0].islower())
    return lowercase >= 3


def _strong_math(piece: Piece, base_size: float) -> bool:
    if is_math_font(piece.font):
        return True
    if contains_math_char(piece.text):
        # A text-font span only counts as maths when it is not a prose line with
        # an incidental symbol in it.
        if not _prose_like_span(piece.text):
            return True
    # Script size alone is NOT maths: it is also small caps, footnote text and
    # small print.  The caller promotes script pieces that touch a real maths
    # anchor (sub/superscript), see render_inline.
    return False


def _weak_math(piece: Piece) -> bool:
    stripped = piece.text.strip()
    if len(stripped) == 1 and stripped in ASCII_LETTERS:
        return stripped not in ("a", "A", "I", "i")
    return False


def _looks_mathy_plain(piece: Piece) -> bool:
    """A plain-font span that is clearly part of a formula (``E(y_t|I``).

    Cheat sheets often write math with a regular serif font and literal
    ``_``/``^`` markers; such spans are only promoted when they touch an
    existing math run (checked by the caller).
    """
    text = piece.text
    if "://" in text or len(text) > 48:
        return False
    if "_" not in text and "^" not in text:
        return False
    if re.search(r"[A-Za-z]{2,}_[A-Za-z]{2,}", text) and not re.search(r"[|=+<>()*]", text):
        return False  # code identifier such as extract_paper
    return True


@dataclass
class InlineResult:
    text: str
    math_runs: int
    unknown: int
    issues: List[str] = field(default_factory=list)


def render_inline(pieces: Sequence[Piece]) -> InlineResult:
    """Render a text line to markdown-like text with \\(...\\) inline math."""
    if not pieces:
        return InlineResult("", 0, 0)
    metrics = line_metrics(pieces)
    base_size = metrics.base_size
    base_top = metrics.base_top
    unknown: List[int] = []
    issues: List[str] = []

    # 1) find strong math pieces, expanding over weak pieces that touch them.
    n = len(pieces)
    strong = [_strong_math(p, base_size) for p in pieces]
    weak = [_weak_math(p) for p in pieces]
    is_math = list(strong)
    changed = True
    while changed:
        changed = False
        for idx in range(n):
            if is_math[idx] or not pieces[idx].text.strip():
                continue
            prev_math = idx > 0 and is_math[idx - 1]
            next_math = idx + 1 < n and is_math[idx + 1]
            if weak[idx] and (prev_math or next_math):
                gap_prev = (pieces[idx].x0 - pieces[idx - 1].x1) if prev_math else 1e9
                gap_next = (pieces[idx + 1].x0 - pieces[idx].x1) if next_math else 1e9
                if min(gap_prev, gap_next) < 1.0 * base_size:
                    is_math[idx] = True
                    changed = True
                    continue
            # CJK-adjacent single latin letters are math variables.
            if weak[idx]:
                neighbours = []
                if idx > 0:
                    neighbours.append(pieces[idx - 1].text)
                if idx + 1 < n:
                    neighbours.append(pieces[idx + 1].text)
                if any(contains_cjk(t) for t in neighbours):
                    is_math[idx] = True
                    changed = True
            if not is_math[idx] and _looks_mathy_plain(pieces[idx]):
                gap_prev = (pieces[idx].x0 - pieces[idx - 1].x1) if idx > 0 else 1e9
                gap_next = (pieces[idx + 1].x0 - pieces[idx].x1) if idx + 1 < n else 1e9
                if (idx > 0 and is_math[idx - 1] and gap_prev < 2.0) or (
                    idx + 1 < n and is_math[idx + 1] and gap_next < 2.0
                ):
                    is_math[idx] = True
                    changed = True
    # space-only pieces between math pieces belong to the math run
    for idx in range(1, n - 1):
        if pieces[idx].text.strip():
            continue
        if is_math[idx - 1] and is_math[idx + 1]:
            is_math[idx] = True

    # 2) collapse into runs (start, end) over piece indices
    runs: List[Tuple[int, int]] = []
    idx = 0
    while idx < n:
        if is_math[idx]:
            start = idx
            while idx < n and is_math[idx]:
                idx += 1
            runs.append((start, idx))
        else:
            idx += 1
    run_map: Dict[int, int] = {start: end for start, end in runs}

    # 3) build output pieces in order
    #    each entry: (text, x0, x1, is_math, leading_space, trailing_space)
    out_pieces: List[Tuple[str, float, float, bool, bool, bool]] = []
    math_runs = 0
    idx = 0
    while idx < n:
        if idx in run_map:
            end = run_map[idx]
            run = pieces[idx:end]
            latex = render_math_run(run, base_size, base_top, unknown)
            lead = run[0].text[:1].isspace()
            trail = run[-1].text[-1:].isspace()
            if latex.strip():
                problems = validate_latex(latex)
                if problems:
                    repaired, actions = sanitize_latex(latex)
                    if actions:
                        issues.append("inline math repaired: " + "; ".join(actions[:3]))
                    if validate_latex(repaired):
                        # never emit unparseable inline math: keep source as text
                        issues.append("inline math dropped to plain text: " + problems[0])
                        latex = ""
                    else:
                        latex = repaired
            if latex.strip():
                math_runs += 1
                out_pieces.append(
                    ("\\(" + latex + "\\)", run[0].x0, run[-1].x1, True, lead, trail)
                )
            else:
                out_pieces.append(
                    ("".join(p.text for p in run), run[0].x0, run[-1].x1, False, lead, trail)
                )
            idx = end
            continue
        piece = pieces[idx]
        out_pieces.append(
            (piece.text, piece.x0, piece.x1, False, piece.text[:1].isspace(), piece.text[-1:].isspace())
        )
        idx += 1

    # 4) join with spacing heuristics and escape plain text
    result: List[str] = []
    prev_x1: Optional[float] = None
    prev_had_trailing_space = False
    for text, x0, x1, is_math_piece, lead_space, trail_space in out_pieces:
        if not text or not text.strip():
            continue
        stripped = text.strip()
        if result:
            need_space = False
            if prev_had_trailing_space or lead_space:
                need_space = True
            else:
                gap = (x0 - prev_x1) if prev_x1 is not None else 0.0
                need_space = gap > 0.08 * base_size
            if stripped[0] in ".,;:!?)]}%'\u2019\u201d":
                need_space = False
            if result[-1] in "([{\u2018\u201c":
                need_space = False
            if result[-1] == " ":
                need_space = False
            if need_space:
                result.append(" ")
            result.append(stripped if is_math_piece else escape_plain_text(stripped))
        else:
            result.append(stripped if is_math_piece else escape_plain_text(stripped))
        prev_x1 = x1
        prev_had_trailing_space = trail_space
    text_out = "".join(result)
    text_out = re.sub(r"[ \t]+", " ", text_out).strip()
    return InlineResult(text_out, math_runs, sum(unknown), issues)


def _is_math_piece(text: str) -> bool:
    return text.startswith("\\(") and text.endswith("\\)")


def escape_plain_text(text: str) -> str:
    """Escape literal backslashes/dollars outside math segments."""
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ue000-\uf8ff]", "", text)
    parts = re.split(r"(\\\(.*?\\\))", text, flags=re.S)
    out: List[str] = []
    for part in parts:
        if _is_math_piece(part):
            out.append(part)
        else:
            out.append(part.replace("\\", "\\\\").replace("$", "\\$"))
    return "".join(out)


def render_math_run(
    pieces: Sequence[Piece], base_size: float, base_top: float, unknown: List[int]
) -> str:
    """Render a contiguous math run (inline) as LaTeX without delimiters.

    The same bottom-up sub/superscript assembly as display equations is used so
    nested scripts (``R^{d_{model} x d_k}``) become one script group instead of
    invalid double superscripts.
    """
    atoms: List["Atom"] = []
    for piece in pieces:
        if not piece.text.strip():
            continue
        latex, plain = latexify_piece(piece, unknown)
        atoms.append(
            Atom(latex, tuple(piece.bbox), piece.baseline, piece.size, piece.text, plain)
        )
    if not atoms:
        return ""
    local_base = max(a.size for a in atoms)
    built = _assemble_level(atoms, local_base, unknown)
    built.sort(key=lambda a: (a.x0, a.y0))
    latex = "".join(a.latex for a in built)
    latex = resolve_sqrt(latex)
    return cleanup_math(latex)


# ---------------------------------------------------------------------------
# Display equation reconstruction
# ---------------------------------------------------------------------------


@dataclass
class Atom:
    latex: str
    bbox: Tuple[float, float, float, float]
    baseline: float
    size: float
    raw: str = ""
    plain: str = ""
    kind: str = ""

    @property
    def x0(self) -> float:
        return self.bbox[0]

    @property
    def x1(self) -> float:
        return self.bbox[2]

    @property
    def y0(self) -> float:
        return self.bbox[1]

    @property
    def y1(self) -> float:
        return self.bbox[3]


@dataclass
class DisplayResult:
    latex: str
    confidence: float
    unknown: int
    source_text: str = ""
    katex_safe: bool = False
    issues: List[str] = field(default_factory=list)
    source_lines: List[str] = field(default_factory=list)


OPERATOR_ATOMS = frozenset("+-=<>()[]{},;:|/·×∗∈∉≤≥≈≠→←↔⇒⇐⇔−")


def _is_anchor_atom(atom: "Atom") -> bool:
    raw = atom.raw.strip()
    if not raw:
        return False
    if len(raw) == 1 and raw in OPERATOR_ATOMS:
        return False
    return True


def _nearest_anchor(small: Atom, atoms: Sequence[Atom]) -> Optional[int]:
    """Pick the preceding (preferred) or nearest following anchor atom."""
    best = None
    best_key = None
    for idx, atom in enumerate(atoms):
        if atom is small or not _is_anchor_atom(atom):
            continue
        if atom.x1 <= small.x0 + 0.6:
            key = (0, max(0.0, small.x0 - atom.x1), abs(atom.baseline - small.baseline))
        elif atom.x0 >= small.x1 - 0.6:
            key = (1, max(0.0, atom.x0 - small.x1), abs(atom.baseline - small.baseline))
        else:
            key = (0, 0.0, abs(atom.baseline - small.baseline))
        if best_key is None or key < best_key:
            best_key = key
            best = idx
    return best


def _direction(small: Atom, anchor: Atom, base_size: float) -> str:
    threshold = 0.10 * max(base_size, 1.0)
    if small.y0 < anchor.y0 - threshold:
        return "sup"
    return "sub"


def _trailing_script_direction(latex: str) -> Optional[str]:
    """Return 'sub'/'sup' if the LaTeX ends with a script group."""
    if not latex.endswith("}"):
        return None
    depth = 0
    idx = len(latex) - 1
    while idx >= 0:
        char = latex[idx]
        if char == "}":
            depth += 1
        elif char == "{":
            depth -= 1
            if depth == 0:
                if idx > 0 and latex[idx - 1] in "^_":
                    return "sup" if latex[idx - 1] == "^" else "sub"
                return None
        idx -= 1
    return None


def _assemble_level(atoms: List[Atom], base_size: float, unknown: List[int]) -> List[Atom]:
    """Attach sub/superscript-sized atoms to their anchors, bottom-up by size."""
    if not atoms:
        return []
    working = sorted(atoms, key=lambda a: (a.x0, a.y0))
    level = [a for a in working if a.size >= 0.82 * base_size]
    smalls = [a for a in working if a.size < 0.82 * base_size]
    if not level:
        level = [working[0]]
        smalls = working[1:]
    parents: Dict[int, Atom] = {}
    parents_by_id: Dict[int, Atom] = {}
    for small in sorted(smalls, key=lambda a: (a.size, a.x0)):
        candidates = [
            atom
            for atom in working
            if atom is not small and atom.size >= small.size * 1.05
        ]
        anchor_idx = _nearest_anchor(small, candidates)
        if anchor_idx is None:
            continue
        parents[id(small)] = candidates[anchor_idx]
    children: Dict[int, List[Atom]] = {}
    for small in smalls:
        parent = parents.get(id(small))
        if parent is None:
            continue
        children.setdefault(id(parent), []).append(small)
    roots = list(level)
    extra_roots = [s for s in smalls if id(s) not in parents]
    roots.extend(extra_roots)
    roots.sort(key=lambda a: (a.x0, a.y0))

    def build(node: Atom) -> Atom:
        kids = children.get(id(node), [])
        if not kids:
            return node
        groups: Dict[str, List[Atom]] = {}
        for kid in kids:
            direction = _direction(kid, node, node.size)
            groups.setdefault(direction, []).append(kid)
        used = {"sub": False, "sup": False}
        trailing = _trailing_script_direction(node.latex)
        if trailing:
            used[trailing] = True
        for direction in ("sub", "sup"):
            group = groups.get(direction)
            if not group:
                continue
            group.sort(key=lambda a: a.x0)
            inner_parts: List[str] = []
            inner_plain_parts: List[str] = []
            for kid in group:
                built = build(kid)
                inner_parts.append(built.latex.strip())
                inner_plain_parts.append(built.plain.strip())
                node.bbox = (
                    min(node.x0, built.x0),
                    min(node.y0, built.y0),
                    max(node.x1, built.x1),
                    max(node.y1, built.y1),
                )
            inner_latex = "".join(part for part in inner_parts if part)
            if not inner_latex:
                continue
            inner_plain = "".join(part for part in inner_plain_parts if part)
            # a Greek capital sigma that receives a script is a summation sign
            stripped_latex = node.latex.rstrip()
            for greek, operator in (("\\Sigma", "\\sum"), ("\\Pi", "\\prod")):
                if stripped_latex.endswith(greek):
                    node.latex = stripped_latex[: -len(greek)] + operator
                    break
            wrapper = ("^{" if direction == "sup" else "_{") + inner_latex + "}"
            # TeX allows one sub + one sup per base; an empty group starts a new
            # base and keeps repeated scripts parseable (e.g. x_a^b{}_{c}).
            prefix = "{}" if used[direction] else ""
            node.latex = node.latex + prefix + wrapper
            node.plain = node.plain + ("^" if direction == "sup" else "_") + "{" + inner_plain + "}"
            used[direction] = True
        return node

    built_roots = [build(root) for root in roots]
    built_roots.sort(key=lambda a: (a.x0, a.y0))
    return built_roots


def _fold_sqrt(atoms: List[Atom], base_size: float, unknown: List[int]) -> List[Atom]:
    out: List[Atom] = []
    i = 0
    while i < len(atoms):
        atom = atoms[i]
        if SQRT_MARK in atom.latex:
            limit = atom.x1 + 1.0 * base_size
            radicand: List[Atom] = []
            j = i + 1
            while j < len(atoms) and atoms[j].x0 < limit:
                radicand.append(atoms[j])
                j += 1
            inner = "".join(a.latex for a in radicand)
            inner_plain = "".join(a.plain for a in radicand)
            if radicand:
                bbox = (
                    atom.x0,
                    min([atom.y0] + [a.y0 for a in radicand]),
                    max([atom.x1] + [a.x1 for a in radicand]),
                    max([atom.y1] + [a.y1 for a in radicand]),
                )
                baseline = max(a.baseline for a in radicand)
                new_atom = Atom(
                    "\\sqrt{" + inner + "}",
                    bbox,
                    baseline,
                    base_size,
                    plain="\u221a(" + inner_plain + ")",
                )
            else:
                new_atom = Atom("\\sqrt{}", atom.bbox, atom.baseline, atom.size, plain="\u221a")
            out.append(new_atom)
            i = j
            continue
        out.append(atom)
        i += 1
    return out


def _find_main_baseline(atoms: Sequence[Atom]) -> float:
    weight: dict = {}
    for atom in atoms:
        weight[atom.baseline] = weight.get(atom.baseline, 0.0) + max(len(atom.latex), 1)
    if not weight:
        return 0.0
    return max(weight, key=lambda k: weight[k])


def _delim_char_latex(char: str) -> str:
    if char == "{":
        return "\\{"
    if char == "}":
        return "\\}"
    if char == "\\":
        return "\\backslash"
    return char or "|"


def _render_row(seq: Sequence[Atom]) -> Tuple[str, str]:
    """Render one visual row, pairing big delimiters into ``\\left..\\right``."""
    matched: Dict[int, Tuple[str, str]] = {}
    stack: List[Atom] = []
    for atom in seq:
        if atom.kind == "delim_l":
            stack.append(atom)
        elif atom.kind == "delim_r" and stack:
            left = stack.pop()
            matched[id(left)] = ("left", atom.raw)
            matched[id(atom)] = ("right", left.raw)
    latex_parts: List[str] = []
    plain_parts: List[str] = []
    for atom in seq:
        pair = matched.get(id(atom))
        if pair is not None:
            side = pair[0]
            command = "\\left" if side == "left" else "\\right"
            latex_parts.append(command + _delim_char_latex(atom.raw or atom.plain))
            plain_parts.append(atom.raw or atom.plain)
        else:
            if atom.kind in ("delim_l", "delim_r"):
                # Unpaired delimiter: emit a plain character, never a dangling
                # \left (KaTeX rejects unmatched \left).
                latex_parts.append(_delim_char_latex(atom.raw or atom.plain))
                plain_parts.append(atom.raw or atom.plain)
            else:
                latex_parts.append(atom.latex)
                plain_parts.append(atom.plain)
    return "".join(latex_parts), "".join(plain_parts)


def _assemble_row(
    atoms: Sequence[Atom], unknown: List[int], base_size: float
) -> Tuple[str, str]:
    if not atoms:
        return "", ""
    local_base = max([atom.size for atom in atoms] + [base_size])
    built = _assemble_level(list(atoms), local_base, unknown)
    built = _fold_sqrt(built, local_base, unknown)
    seq = sorted(built, key=lambda atom: (atom.x0, atom.y0))
    return _render_row(seq)


def _piece_kind(piece: "Piece") -> str:
    kinds = {glyph.kind for glyph in piece.glyphs if glyph.kind}
    if len(kinds) == 1:
        return next(iter(kinds))
    return ""


def _cluster_rows(atoms: Sequence[Atom], base_size: float) -> List[List[Atom]]:
    """Group atoms into visual rows.

    Baseline proximity alone breaks for display big operators and tall
    delimiters (their glyph baseline sits off the formula's main baseline), so a
    row also accepts atoms whose bounding boxes vertically overlap it.
    """
    if not atoms:
        return []
    tol = max(2.0, 0.65 * base_size)
    large = [atom for atom in atoms if atom.size >= 0.82 * base_size]
    smalls = [atom for atom in atoms if atom.size < 0.82 * base_size]
    if not large:
        large = list(smalls)
        smalls = []
    large.sort(key=lambda atom: (atom.baseline, atom.x0))
    rows: List[dict] = []
    for atom in large:
        best = None
        best_score = None
        for row in rows:
            delta = abs(atom.baseline - row["baseline"])
            row_y0, row_y1 = row["y0"], row["y1"]
            overlap = min(row_y1, atom.y1) - max(row_y0, atom.y0)
            min_height = min(max(0.1, row_y1 - row_y0), max(0.1, atom.y1 - atom.y0))
            overlapping = overlap > 0.35 * min_height
            if delta <= tol or overlapping:
                score = delta if delta <= tol else 0.5 * tol + abs(delta - tol)
                if best_score is None or score < best_score:
                    best = row
                    best_score = score
        if best is None:
            rows.append(
                {
                    "baseline": atom.baseline,
                    "atoms": [atom],
                    "y0": atom.y0,
                    "y1": atom.y1,
                }
            )
        else:
            best["atoms"].append(atom)
            best["y0"] = min(best["y0"], atom.y0)
            best["y1"] = max(best["y1"], atom.y1)
    # Tall atoms (a stacked delimiter, a braced run) can land in their own row
    # whose vertical extent is entirely inside another row's extent.  Merge such
    # interleaved rows so `\left[...\right]` wraps the formula instead of an
    # empty punctuation-only row.
    changed = True
    while changed and len(rows) > 1:
        changed = False
        merged_rows: List[dict] = []
        for row in rows:
            target = None
            for candidate in merged_rows:
                overlap = min(candidate["y1"], row["y1"]) - max(candidate["y0"], row["y0"])
                min_height = min(
                    candidate["y1"] - candidate["y0"], row["y1"] - row["y0"]
                )
                if min_height > 0.1 and overlap > 0.6 * min_height:
                    target = candidate
                    break
            if target is None:
                merged_rows.append(row)
            else:
                target["atoms"].extend(row["atoms"])
                target["y0"] = min(target["y0"], row["y0"])
                target["y1"] = max(target["y1"], row["y1"])
                changed = True
        rows = merged_rows
    for small in smalls:
        if not rows:
            rows.append(
                {"baseline": small.baseline, "atoms": [small], "y0": small.y0, "y1": small.y1}
            )
            continue

        def score(row: dict) -> float:
            overlap = min(row["y1"], small.y1) - max(row["y0"], small.y0)
            if overlap > 0:
                return abs(row["baseline"] - small.baseline) * 0.2
            return abs(row["baseline"] - small.baseline)

        best = min(rows, key=score)
        best["atoms"].append(small)
        best["y0"] = min(best["y0"], small.y0)
        best["y1"] = max(best["y1"], small.y1)
    rows.sort(key=lambda row: row["baseline"])
    return [row["atoms"] for row in rows]


def _collapse_delimiters(atoms: List[Atom], base_size: float) -> List[Atom]:
    """Collapse stacked CMEX delimiter pieces (tp/ex/bt) into one atom.

    TeX renders ``\\left[`` taller than one glyph by stacking pieces that share
    one x position; PyMuPDF exposes each piece as its own line, which would
    otherwise leak stray brackets into the LaTeX.
    """
    clusters: List[dict] = []
    for atom in atoms:
        if atom.kind not in ("delim_l", "delim_r"):
            continue
        side = "l" if atom.kind == "delim_l" else "r"
        char = atom.raw or atom.plain
        placed = False
        for cluster in clusters:
            if cluster["side"] != side or cluster["char"] != char:
                continue
            if abs(atom.x0 - cluster["x0"]) > 2.5:
                continue
            if atom.y0 - cluster["y1"] > 1.6 * base_size:
                continue
            if cluster["y0"] - atom.y1 > 1.6 * base_size:
                continue
            cluster["atoms"].append(atom)
            cluster["y0"] = min(cluster["y0"], atom.y0)
            cluster["y1"] = max(cluster["y1"], atom.y1)
            placed = True
            break
        if not placed:
            clusters.append(
                {
                    "side": side,
                    "char": char,
                    "x0": atom.x0,
                    "y0": atom.y0,
                    "y1": atom.y1,
                    "atoms": [atom],
                }
            )
    removed: set = set()
    extra: List[Atom] = []
    for cluster in clusters:
        members: List[Atom] = cluster["atoms"]
        if len(members) < 2:
            continue
        bbox = (
            min(atom.x0 for atom in members),
            min(atom.y0 for atom in members),
            max(atom.x1 for atom in members),
            max(atom.y1 for atom in members),
        )
        kind = "delim_l" if cluster["side"] == "l" else "delim_r"
        extra.append(
            Atom(
                latex=cluster["char"],
                bbox=bbox,
                baseline=(bbox[1] + bbox[3]) / 2.0,
                size=max(atom.size for atom in members),
                raw=cluster["char"],
                plain=cluster["char"],
                kind=kind,
            )
        )
        removed.update(id(atom) for atom in members)
    if not extra:
        return atoms
    return [atom for atom in atoms if id(atom) not in removed] + extra


def _equation_bbox(atoms: Sequence[Atom]) -> Tuple[float, float, float, float]:
    return (
        min(atom.x0 for atom in atoms),
        min(atom.y0 for atom in atoms),
        max(atom.x1 for atom in atoms),
        max(atom.y1 for atom in atoms),
    )


def _find_frac_bars(atoms: Sequence[Atom], drawings: Sequence) -> List[Tuple[float, float, float, float]]:
    if not drawings or not atoms:
        return []
    x0, y0, x1, y1 = _equation_bbox(atoms)
    bars: List[Tuple[float, float, float, float]] = []
    for drawing in drawings:
        rect = drawing.get("rect") if isinstance(drawing, dict) else drawing
        if not rect or len(rect) < 4:
            continue
        if isinstance(drawing, dict) and drawing.get("filled"):
            continue
        try:
            bx0, by0, bx1, by1 = (float(v) for v in rect[:4])
        except (TypeError, ValueError):
            continue
        width = bx1 - bx0
        height = by1 - by0
        if width < 4.0 or height > 1.6:
            continue
        if bx0 < x0 - 3 or bx1 > x1 + 3 or by0 < y0 - 3 or by1 > y1 + 3:
            continue
        bars.append((bx0, by0, bx1, by1))
    bars.sort(key=lambda bar: (bar[2] - bar[0], bar[0]))
    return bars


def _collapse_fractions(
    atoms: List[Atom],
    drawings: Sequence,
    base_size: float,
    unknown: List[int],
    feats: dict,
) -> List[Atom]:
    """Rebuild ``\\frac`` from a rule line plus the atom rows around it."""
    bars = _find_frac_bars(atoms, drawings)
    if not bars:
        return atoms
    for bar in bars:
        if len(atoms) < 2:
            break
        bar_x0, bar_y0, bar_x1, bar_y1 = bar
        bar_y = (bar_y0 + bar_y1) / 2.0
        above: List[Atom] = []
        below: List[Atom] = []
        for atom in atoms:
            if atom.x0 < bar_x0 - 1.5 or atom.x1 > bar_x1 + 1.5:
                continue
            limit = 2.2 * base_size
            if atom.y1 <= bar_y + 0.7 and atom.y0 >= bar_y - limit:
                above.append(atom)
            elif atom.y0 >= bar_y - 0.7 and atom.y1 <= bar_y + limit:
                below.append(atom)
        if not above or not below:
            continue
        if max(atom.x1 for atom in above) - min(atom.x0 for atom in above) < 1.0:
            continue
        if max(atom.x1 for atom in below) - min(atom.x0 for atom in below) < 1.0:
            continue
        num_latex, num_plain = _assemble_row(above, unknown, base_size)
        den_latex, den_plain = _assemble_row(below, unknown, base_size)
        if not num_latex.strip() or not den_latex.strip():
            continue
        used = {id(atom) for atom in above} | {id(atom) for atom in below}
        bbox = (
            min(atom.x0 for atom in above + below),
            min(atom.y0 for atom in above + below),
            max(atom.x1 for atom in above + below),
            max(atom.y1 for atom in above + below),
        )
        atoms = [atom for atom in atoms if id(atom) not in used]
        atoms.append(
            Atom(
                latex="\\frac{" + num_latex.strip() + "}{" + den_latex.strip() + "}",
                bbox=bbox,
                baseline=bar_y,
                size=base_size,
                raw="/",
                plain="(" + num_plain.strip() + ")/(" + den_plain.strip() + ")",
                kind="frac",
            )
        )
        feats["fractions"] = feats.get("fractions", 0) + 1
    return atoms


def _escape_text(text: str) -> str:
    text = re.sub(r"[^\x00-\x7f]", "", text or "")
    text = re.sub(r"([\\{}$%&#_^~])", r"\\\1", text)
    return re.sub(r"\s+", " ", text).strip()


def _assemble_label(
    atoms: Sequence[Atom], base_size: float, unknown: List[int]
) -> Tuple[str, str]:
    """Render a brace annotation as KaTeX math (labels may contain Greek/subscripts)."""
    if not atoms:
        return "", ""
    local_base = max(atom.size for atom in atoms) or base_size
    built = _assemble_level(list(atoms), local_base, unknown)
    built = _fold_sqrt(built, local_base, unknown)
    seq = sorted(built, key=lambda atom: (atom.x0, atom.y0))
    parts: List[str] = []
    plain_parts: List[str] = []
    previous_word = False
    for atom in seq:
        latex = (atom.latex or "").strip()
        if not latex:
            continue
        text = (atom.plain or "").strip()
        is_word = bool(re.fullmatch(r"[A-Za-z]{2,}", text))
        if parts and (is_word or previous_word):
            parts.append("\\ ")
        parts.append(latex)
        if text:
            plain_parts.append(text)
        previous_word = is_word
    return "".join(parts), " ".join(plain_parts)


_BRACE_KINDS = ("under_l", "under_r", "over_l", "over_r")


def _collapse_underbrace(
    atoms: List[Atom], base_size: float, unknown: List[int], feats: dict
) -> List[Atom]:
    """Rebuild ``\\underbrace{...}_{...}`` / ``\\overbrace`` runs from CMEX tips.

    The outer tips of a stretchy brace identify its orientation; the middle
    cusp pieces are the mirrored glyphs (down* for an underbrace) and must be
    swallowed into the run instead of leaking into the formula.
    """
    tips = [atom for atom in atoms if atom.kind in _BRACE_KINDS]
    if not tips:
        return atoms
    tips.sort(key=lambda atom: (atom.x0, atom.y0))
    removed: set = set()
    extra: List[Atom] = []
    min_span = 2.5 * base_size
    y_limit = 2.8 * base_size
    for brace_kind, below_label in (("under", True), ("over", False)):
        left_kind = brace_kind + "_l"
        right_kind = brace_kind + "_r"
        left_tips = [atom for atom in tips if atom.kind == left_kind]
        for tip_index, left in enumerate(left_tips):
            if id(left) in removed:
                continue
            right: Optional[Atom] = None
            for candidate in tips:
                if candidate is left or id(candidate) in removed:
                    continue
                if candidate.kind != right_kind or candidate.x0 <= left.x0:
                    continue
                if abs((candidate.y0 + candidate.y1) / 2.0 - (left.y0 + left.y1) / 2.0) > 0.9 * base_size:
                    continue
                if candidate.x0 - left.x1 < min_span:
                    continue
                right = candidate
                break
            if right is None:
                continue
            brace_y = (left.y0 + left.y1) / 2.0
            next_left = left_tips[tip_index + 1] if tip_index + 1 < len(left_tips) else None
            previous_right = None
            for candidate in tips:
                if candidate.kind == right_kind and candidate.x1 <= left.x0 and id(candidate) not in removed:
                    if previous_right is None or candidate.x1 > previous_right.x1:
                        previous_right = candidate
            x_lo_expr = left.x0 - 1.0 * base_size
            x_hi_expr = right.x1 + 1.5 * base_size
            x_lo_label = left.x0 - 3.0 * base_size
            x_hi_label = right.x1 + 3.0 * base_size
            if next_left is not None:
                boundary = (right.x1 + next_left.x0) / 2.0
                x_hi_label = min(x_hi_label, boundary)
                x_hi_expr = min(x_hi_expr, next_left.x0 - 0.5 * base_size)
            if previous_right is not None:
                boundary = (previous_right.x1 + left.x0) / 2.0
                x_lo_label = max(x_lo_label, boundary)
            expr_y_limit = max(y_limit, 8.0 * base_size)
            expr: List[Atom] = []
            label: List[Atom] = []
            span_tips: List[Atom] = []
            for atom in atoms:
                if id(atom) in removed or atom is left or atom is right:
                    continue
                if (
                    atom.kind in _BRACE_KINDS
                    and abs((atom.y0 + atom.y1) / 2.0 - brace_y) <= 0.9 * base_size
                    and left.x0 - 2.0 <= atom.x0
                    and atom.x1 <= right.x1 + 2.0
                ):
                    span_tips.append(atom)
                    continue
                if (
                    atom.kind in ("delim_l", "delim_r")
                    and atom.x0 > right.x0 + 0.5 * base_size
                ):
                    # A big delimiter that opens/closes *after* this brace (e.g.
                    # the "]" following the KL term) is outside the braced run.
                    continue
                if (
                    atom.kind in ("delim_l", "delim_r")
                    and atom.x0 < left.x0 - 0.5 * base_size
                ):
                    # A big delimiter opening *before* this brace (e.g. the "["
                    # before the braced inner term) stays outside the run.
                    continue
                if (
                    next_left is not None
                    and atom.raw.strip()[:1] in ("=", "+", "-", "\u2212", "\u2264", "\u2265", "\u21d2", "<", ">")
                    and atom.x0 > right.x0 + 0.5 * base_size
                ):
                    # Relation operator between two braced runs belongs to the
                    # next run, never to this one.
                    continue
                if below_label:
                    is_label = (
                        atom.size <= 0.9 * base_size
                        and atom.y0 >= brace_y - 0.35 * base_size
                        and atom.y1 <= brace_y + y_limit
                        and atom.x0 >= x_lo_label
                        and atom.x0 <= x_hi_label
                    )
                    if is_label:
                        label.append(atom)
                        continue
                    if (
                        atom.y1 <= brace_y + 1.0
                        and atom.y0 >= brace_y - expr_y_limit
                        and atom.x0 >= x_lo_expr
                        and atom.x1 <= x_hi_expr
                    ):
                        expr.append(atom)
                else:
                    is_label = (
                        atom.size <= 0.9 * base_size
                        and atom.y1 <= brace_y + 0.35 * base_size
                        and atom.y0 >= brace_y - y_limit
                        and atom.x0 >= x_lo_label
                        and atom.x0 <= x_hi_label
                    )
                    if is_label:
                        label.append(atom)
                        continue
                    if (
                        atom.y0 >= brace_y - 1.0
                        and atom.y1 <= brace_y + expr_y_limit
                        and atom.x0 >= x_lo_expr
                        and atom.x1 <= x_hi_expr
                    ):
                        expr.append(atom)
            if not expr:
                continue
            expr_latex, expr_plain = _assemble_row(expr, unknown, base_size)
            if not expr_latex.strip():
                continue
            label_atoms = sorted(label, key=lambda atom: (atom.y0, atom.x0))
            label_latex, label_plain = _assemble_label(label_atoms, base_size, unknown)
            latex = "\\" + brace_kind + "brace{" + expr_latex.strip() + "}"
            if label_latex:
                latex += "_{" + label_latex + "}"
                plain = expr_plain + "_{" + label_plain + "}"
                if re.search(r"[A-Za-z]{3,}", label_plain):
                    feats["prose_labels"] = feats.get("prose_labels", 0) + 1
            else:
                plain = expr_plain
            members = [left, right] + span_tips + expr + label
            bbox = (
                min(atom.x0 for atom in members),
                min(atom.y0 for atom in members),
                max(atom.x1 for atom in members),
                max(atom.y1 for atom in members),
            )
            extra.append(
                Atom(
                    latex=latex,
                    bbox=bbox,
                    baseline=(bbox[1] + bbox[3]) / 2.0,
                    size=base_size,
                    plain=plain,
                    kind="brace",
                )
            )
            removed.update(id(atom) for atom in members)
            feats["underbrace"] = feats.get("underbrace", 0) + 1
    if extra:
        atoms = [atom for atom in atoms if id(atom) not in removed] + extra
    return atoms


def build_display_equation(
    lines: Sequence,
    drawings: Optional[Sequence] = None,
    body_size: Optional[float] = None,
) -> DisplayResult:
    """Reconstruct best-effort LaTeX for a display equation from its text lines.

    Only text-layer information is used: glyph encodings from the embedded TeX
    fonts, glyph geometry for sub/superscripts and big delimiters, and the
    page's drawing rules for fraction bars.
    """
    unknown: List[int] = []
    line_list = [line for line in lines if getattr(line, "text", "").strip()]
    if not line_list:
        return DisplayResult("", 0.0, 0)
    fallback_source = " ".join(line.text.strip() for line in line_list if line.text.strip())
    if not body_size or body_size <= 0:
        sizes = [line.metrics().base_size for line in line_list]
        body_size = max(sizes) if sizes else 10.0
    atoms: List[Atom] = []
    for line in sorted(line_list, key=lambda l: (l.y0, l.x0)):
        for piece in pieces_from_spans(line.spans):
            if not piece.text.strip():
                continue
            latex, plain = latexify_piece(piece, unknown)
            if not latex.strip() and not plain.strip():
                continue
            atoms.append(
                Atom(
                    latex,
                    tuple(piece.bbox),
                    piece.baseline,
                    piece.size,
                    piece.text,
                    plain,
                    _piece_kind(piece),
                )
            )
    if not atoms:
        return DisplayResult("", 0.0, sum(unknown), fallback_source)
    base_size = max(atom.size for atom in atoms) or body_size
    feats: dict = {"fractions": 0, "rows": 0, "atoms": 0, "sqrt": 0, "ops": 0}
    atoms = _collapse_delimiters(atoms, base_size)
    if drawings:
        atoms = _collapse_fractions(atoms, drawings, base_size, unknown, feats)
    atoms = _collapse_underbrace(atoms, base_size, unknown, feats)
    rows = _cluster_rows(atoms, base_size)
    if os.environ.get("MATHCONV_DEBUG"):
        import sys as _sys

        for atom in atoms:
            print(
                f"[mc-atom] kind={atom.kind!r} raw={atom.raw!r} size={atom.size:.1f} "
                f"x=({atom.x0:.1f},{atom.x1:.1f}) y=({atom.y0:.1f},{atom.y1:.1f}) "
                f"base={atom.baseline:.1f} latex={atom.latex[:40]!r}",
                file=_sys.stderr,
            )
        for row_idx, row in enumerate(rows):
            print(
                f"[mc-row] {row_idx}: " + " | ".join(
                    f"{atom.kind or 'atom'}:{atom.raw!r}@x{atom.x0:.0f}y{atom.y0:.0f}"
                    for atom in sorted(row, key=lambda a: a.x0)
                ),
                file=_sys.stderr,
            )
    row_latex: List[str] = []
    row_plain: List[str] = []
    for row in rows:
        latex_row, plain_row = _assemble_row(row, unknown, base_size)
        latex_row = latex_row.strip()
        if latex_row or plain_row.strip():
            row_latex.append(latex_row)
            row_plain.append(re.sub(r"\s+", " ", plain_row).strip())
    if len(row_latex) > 1:
        # Drop punctuation-only rows (leftover unmatched brackets/parens from a
        # split delimiter) instead of rendering them as extra aligned rows.
        kept_latex: List[str] = []
        kept_plain: List[str] = []
        for latex_row, plain_row in zip(row_latex, row_plain):
            substantive = any(ch.isalnum() for ch in plain_row) or len(
                re.sub(r"[\s\[\]\(\)\{\}\|,.;:+\-=<>]", "", plain_row)
            ) > 1
            if substantive:
                kept_latex.append(latex_row)
                kept_plain.append(plain_row)
        if kept_plain:
            row_latex, row_plain = kept_latex, kept_plain
    feats["rows"] = len([row for row in row_latex if row])
    feats["atoms"] = sum(len(row) for row in rows)
    feats["ops"] = sum(
        1 for atom in atoms if atom.raw.strip() in ("=", "+", "-", "\u2212", "\u00b1", "\u00d7")
    )
    feats["sqrt"] = sum(1 for atom in atoms if atom.kind == "radical" or "\\sqrt" in atom.latex)

    def _visual_lines() -> List[str]:
        """Faithful per-visual-row text straight from the PDF line layer."""
        visual: List[dict] = []
        tol = max(2.0, 0.45 * base_size)
        for line in sorted(line_list, key=lambda l: (l.baseline, l.x0)):
            placed = False
            for row in visual:
                if abs(line.baseline - row["baseline"]) <= tol:
                    row["parts"].append(line)
                    placed = True
                    break
            if not placed:
                visual.append({"baseline": line.baseline, "parts": [line]})
        visual.sort(key=lambda row: row["baseline"])
        result: List[str] = []
        for row in visual:
            text = " ".join(
                part.text.strip()
                for part in sorted(row["parts"], key=lambda l: l.x0)
                if part.text.strip()
            )
            text = re.sub(r"\s+", " ", text).strip()
            if text:
                result.append(text)
        return result

    assembled_lines = [line for line in row_plain if line]
    visual_lines = _visual_lines()

    def _alnum(text: str) -> int:
        return sum(1 for ch in text if ch.isalnum())

    assembled_chars = _alnum("".join(assembled_lines))
    source_chars = _alnum("".join(visual_lines))
    coverage_loss = source_chars > 0 and assembled_chars < 0.75 * source_chars
    # Braced (underbrace/overbrace) equations carry 2-D structure (fraction
    # arguments inside exp(), annotation rows) that the linear assembled row can
    # get subtly wrong; the PDF line text is the faithful evidence for the model.
    braced = bool(feats.get("underbrace"))
    prose_labels = bool(feats.get("prose_labels"))
    structure_loss = coverage_loss or braced
    if structure_loss or not assembled_lines:
        source_lines = visual_lines
        if braced and not coverage_loss:
            issues = ["braced display structure supplied from the PDF line text"]
        else:
            issues = ["structure reconstruction covered only "
                      f"{assembled_chars}/{source_chars} glyphs; source_lines use the PDF line text"]
    else:
        source_lines = assembled_lines
        issues = []
    if not source_lines:
        source_lines = [line.text.strip() for line in line_list if line.text.strip()]
    source_text = " ".join(source_lines)
    nonempty_rows = [latex_row for latex_row in row_latex if latex_row.strip()]
    if not nonempty_rows:
        return DisplayResult("", 0.0, sum(unknown), source_text, False, [], source_lines)
    if len(nonempty_rows) == 1:
        latex = nonempty_rows[0]
    else:
        latex = "\\begin{aligned}" + " \\\\ ".join(nonempty_rows) + "\\end{aligned}"
    latex = cleanup_math(latex)
    if not latex.strip():
        return DisplayResult("", 0.0, sum(unknown), source_text, False, [], source_lines)
    confidence = 0.90
    if sum(unknown):
        confidence -= min(0.50, 0.05 * sum(unknown))
    if feats["fractions"]:
        confidence -= 0.03
    if feats["rows"] > 1:
        confidence -= 0.03
    if feats["atoms"] > 18:
        confidence -= 0.04
    if 0 < feats["atoms"] <= 2:
        confidence -= 0.15
    if "\\mathrm{where}" in latex:
        confidence -= 0.03
    if structure_loss:
        confidence = min(confidence, 0.55)
    # --- KaTeX hardening (text/glyph geometry only) ---------------------
    problems = validate_latex(latex)
    if problems:
        repaired, actions = sanitize_latex(latex)
        issues.extend(actions or ["repaired invalid LaTeX"])
        if not validate_latex(repaired):
            # conservative fallback: glyph-mapped source text, always parseable
            fallback = plain_text_latex(source_text)
            if fallback and not validate_latex(fallback):
                repaired = fallback
                issues.append("fell back to glyph-mapped source text")
            confidence = min(confidence, 0.30)
        else:
            confidence -= min(0.30, 0.10 + 0.05 * len(actions))
        latex = repaired
    katex_safe = not validate_latex(latex)
    if not katex_safe:
        confidence = min(confidence, 0.20)
        issues.append("unresolved LaTeX problems: " + "; ".join(validate_latex(latex)[:3]))
    confidence = max(0.10, min(0.95, round(confidence, 2)))
    return DisplayResult(
        latex, confidence, sum(unknown), source_text, katex_safe, issues, source_lines
    )
