#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Dependency probe for the dsh-paper-translator Python pipeline.

The DeepSeek Harness plugin spawns this script with the interpreter selected in
its Web UI "Environment" panel and parses a single JSON document from stdout:

    <python> env_probe.py

Contract
--------
* stdout carries exactly one JSON object followed by one trailing newline: no
  banner, no warnings, no BOM.  Human diagnostics go to stderr only.
* The exit status is 0 even when dependencies are missing; a missing package is
  data for the Environment panel, not a probe failure.
* The script is read-only (bytecode writing is disabled) and fast: it imports
  only ``fitz`` / ``pymupdf``, nothing heavy.

Output schema (protocol 1 -- stable, the Node side depends on these keys)::

    {
      "protocol": 1,
      "ok": true,
      "python": {"ok": true, "executable": ..., "version": "3.14.2",
                 "versionInfo": [3, 14, 2], "implementation": "CPython",
                 "platform": ..., "machine": ..., "architecture": "64bit",
                 "isVenv": false, "basePrefix": ..., "prefix": ...},
      "pip": {"ok": true, "version": "25.3", "detail": ""},
      "modules": {
        "fitz": {"ok": true, "version": "1.28.0", "package": "PyMuPDF",
                 "detail": ""},
        "pymupdf": {"ok": true, "version": "1.28.0", "detail": ""}
      }
    }

``ok`` is true only when the interpreter ran and every required module is
importable.  A ``detail`` field stays empty for a healthy entry and otherwise
carries a short ``ExceptionClass: message`` string.

Test hook (deliberately undocumented in python/README.md)
---------------------------------------------------------
``PT_ENV_PROBE_SKIP_MODULES``: when set to ``1`` / ``true`` / ``yes`` / ``on``,
the required modules are reported as missing without being imported, so the
Node side can exercise the "packages missing" install path on a machine that
does have PyMuPDF.

Requires Python 3.8+.
"""

import io
import json
import os
import platform
import struct
import sys
import traceback
import warnings
from contextlib import contextmanager

# A probe must not leave files behind, including bytecode caches written by the
# imports it performs.
sys.dont_write_bytecode = True

PROTOCOL = 1

# (import name, distribution name, whether to expose "package" in the entry)
REQUIRED_MODULES = (
    ("fitz", "PyMuPDF", True),
    ("pymupdf", "PyMuPDF", False),
)

_TRUTHY = ("1", "true", "yes", "on")


# --------------------------------------------------------------------------- #
# tiny utilities
# --------------------------------------------------------------------------- #

def _stderr(message):
    """Write one diagnostic line to stderr.  Never raises."""
    try:
        stream = sys.stderr
        if stream is None:
            return
        stream.write(str(message) + "\n")
        stream.flush()
    except Exception:
        pass


def _short_error(exc):
    """Render an exception as ``ClassName: message`` (or just the class name)."""
    name = type(exc).__name__
    try:
        message = str(exc).strip()
    except Exception:
        message = ""
    if not message:
        return name
    return name + ": " + message


def _safe(getter, default):
    """Call ``getter`` and return its value, or ``default`` on any problem."""
    try:
        value = getter()
    except Exception:
        return default
    if value is None:
        return default
    return value


@contextmanager
def _quiet_imports():
    """Keep stdout pure while importing: stdout must carry only the JSON."""
    captured = io.StringIO()
    previous = sys.stdout
    sys.stdout = captured
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            yield
    finally:
        sys.stdout = previous
        noise = captured.getvalue().strip()
        if noise:
            first_line = noise.splitlines()[0][:200]
            _stderr("env_probe: suppressed stdout noise during import: " + first_line)


# --------------------------------------------------------------------------- #
# probes
# --------------------------------------------------------------------------- #

def _metadata_version(dist_name):
    """Return ``(version, error_detail)`` using importlib.metadata.

    ``version`` is ``""`` and ``error_detail`` explains the failure when the
    distribution is not installed (or metadata is unavailable).
    """
    try:
        from importlib import metadata
    except Exception:
        # Python < 3.8 or a stripped build; fall back to the backport if present.
        try:
            import importlib_metadata as metadata  # type: ignore[no-redef]
        except Exception as exc:
            return "", _short_error(exc)
    try:
        return str(metadata.version(dist_name)), ""
    except Exception as exc:
        return "", _short_error(exc)


def _skip_modules_requested():
    raw = os.environ.get("PT_ENV_PROBE_SKIP_MODULES", "")
    return raw.strip().lower() in _TRUTHY


def _architecture():
    bits = _safe(lambda: platform.architecture()[0] or "", "")
    if bits:
        return str(bits)
    width = _safe(lambda: struct.calcsize("P") * 8, 0)
    if width:
        return "%dbit" % width
    return ""


def _probe_python():
    """Describe the running interpreter.  ``ok`` is true when it ran at all."""
    base_prefix = _safe(lambda: str(sys.base_prefix), "")
    prefix = _safe(lambda: str(sys.prefix), "")
    info = {
        "ok": True,
        "executable": _safe(lambda: str(sys.executable or ""), ""),
        "version": _safe(platform.python_version, ""),
        "versionInfo": _safe(
            lambda: [
                int(sys.version_info[0]),
                int(sys.version_info[1]),
                int(sys.version_info[2]),
            ],
            [],
        ),
        "implementation": _safe(platform.python_implementation, ""),
        "platform": _safe(platform.platform, ""),
        "machine": _safe(platform.machine, ""),
        "architecture": _architecture(),
        "isVenv": bool(prefix and base_prefix and prefix != base_prefix),
        "basePrefix": base_prefix,
        "prefix": prefix,
    }
    if not info["version"]:
        info["version"] = _safe(
            lambda: ".".join(str(part) for part in sys.version_info[:3]), ""
        )
    return info


def _probe_module(module_name, dist_name, show_package, skip):
    """Import one required module and report ``ok`` / ``version`` / ``detail``."""
    entry = {"ok": False, "version": ""}
    if show_package:
        entry["package"] = dist_name
    entry["detail"] = ""

    if skip:
        entry["detail"] = "ModuleNotFoundError: No module named '%s'" % module_name
        return entry

    try:
        with _quiet_imports():
            module = __import__(module_name)
    except Exception as exc:
        entry["detail"] = _short_error(exc)
        return entry

    # Metadata first (authoritative dist version), then the module attribute.
    version, _meta_error = _metadata_version(dist_name)
    if not version:
        version = _safe(lambda: str(getattr(module, "__version__", "") or ""), "")
    entry["ok"] = True
    entry["version"] = version
    entry["detail"] = ""
    return entry


def _probe_pip():
    """Report pip availability.  ``detail`` carries the reason on the slow path."""
    version, meta_error = _metadata_version("pip")
    if version:
        return {"ok": True, "version": version, "detail": ""}

    reason = "importlib.metadata.version('pip'): " + (meta_error or "not found")
    try:
        with _quiet_imports():
            pip_module = __import__("pip")
    except Exception as exc:
        return {
            "ok": False,
            "version": "",
            "detail": reason + "; import pip: " + _short_error(exc),
        }

    fallback_version = _safe(
        lambda: str(getattr(pip_module, "__version__", "") or ""), ""
    )
    return {"ok": True, "version": fallback_version, "detail": reason}


def _build_report():
    skip = _skip_modules_requested()
    modules = {}
    for module_name, dist_name, show_package in REQUIRED_MODULES:
        modules[module_name] = _probe_module(
            module_name, dist_name, show_package, skip
        )

    python_info = _probe_python()
    pip_info = _probe_pip()
    modules_ok = all(entry["ok"] for entry in modules.values())
    return {
        "protocol": PROTOCOL,
        "ok": bool(python_info.get("ok")) and modules_ok,
        "python": python_info,
        "pip": pip_info,
        "modules": modules,
    }


def _fallback_python():
    try:
        return _probe_python()
    except Exception:
        return {
            "ok": False,
            "executable": "",
            "version": "",
            "versionInfo": [],
            "implementation": "",
            "platform": "",
            "machine": "",
            "architecture": "",
            "isVenv": False,
            "basePrefix": "",
            "prefix": "",
        }


def _fallback_report(reason):
    """Same schema with failure details, used only if the probe itself broke."""
    modules = {}
    for module_name, dist_name, show_package in REQUIRED_MODULES:
        entry = {"ok": False, "version": ""}
        if show_package:
            entry["package"] = dist_name
        entry["detail"] = reason
        modules[module_name] = entry
    return {
        "protocol": PROTOCOL,
        "ok": False,
        "python": _fallback_python(),
        "pip": {"ok": False, "version": "", "detail": reason},
        "modules": modules,
    }


def _emit(payload):
    """Write the single JSON document plus one newline to the real stdout."""
    text = json.dumps(payload, ensure_ascii=False, separators=(", ", ": "))
    data = text.encode("utf-8", "backslashreplace") + b"\n"

    stream = getattr(sys, "__stdout__", None)
    if stream is None:
        stream = sys.stdout
    if stream is None:
        return

    buffer = getattr(stream, "buffer", None)
    try:
        if buffer is not None:
            buffer.write(data)
            buffer.flush()
        else:
            stream.write(text + "\n")
            stream.flush()
        return
    except Exception:
        pass

    try:
        # Last resort: pure-ASCII JSON, encodable under any console codec.
        stream.write(json.dumps(payload, ensure_ascii=True) + "\n")
        stream.flush()
    except Exception:
        _stderr("env_probe: failed to write the probe result to stdout")


def main(argv=None):
    if argv:
        _stderr("env_probe: ignoring unexpected arguments: %r" % (list(argv),))
    try:
        payload = _build_report()
    except BaseException as exc:  # noqa: BLE001 - a probe must never fail hard
        _stderr(
            "env_probe: unexpected failure, reporting a degraded result: "
            + _short_error(exc)
        )
        try:
            traceback.print_exc(file=sys.stderr)
        except Exception:
            pass
        payload = _fallback_report(_short_error(exc))
    _emit(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
