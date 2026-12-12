"""One-off: extract per-page text for every fixture into corpus_text.json.

Stands in for the extraction track (B) so search tests can seed a library without it.
Uses poppler (pdftotext, pdftoppm) and tesseract; tests read only the JSON.

    python crates/folio-core/tests/data/make_corpus.py
"""

import json
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
FIXTURES = ROOT / "fixtures"
OUT = Path(__file__).with_name("corpus_text.json")
LANG = {"en": "eng", "tr": "tur"}


def run(*args: str) -> str:
    return subprocess.run(args, check=True, capture_output=True).stdout.decode("utf-8")


def ocr(image: Path, lang: str) -> str:
    return run("tesseract", str(image), "-", "-l", LANG[lang], "--psm", "3")


def pages_of(entry: dict) -> list[str]:
    path = FIXTURES / entry["file"]
    if entry.get("failure"):
        return []  # broken, empty, locked or opaque: kept by metadata only
    if entry["kind"] == "text":
        return [path.read_bytes().decode(entry.get("encoding", "utf-8"))]
    if entry["kind"] == "image":
        return [ocr(path, entry["language"])]
    n = entry["pages"]
    if entry["textLayer"]:
        return [run("pdftotext", "-enc", "UTF-8", "-f", str(i), "-l", str(i), str(path), "-") for i in range(1, n + 1)]
    out = []
    with tempfile.TemporaryDirectory() as tmp:
        for i in range(1, n + 1):
            prefix = Path(tmp) / f"p{i}"
            run("pdftoppm", "-r", "300", "-png", "-singlefile", "-f", str(i), "-l", str(i), str(path), str(prefix))
            out.append(ocr(prefix.with_suffix(".png"), entry["language"]))
    return out


def main() -> None:
    manifest = json.loads((FIXTURES / "manifest.json").read_text(encoding="utf-8"))
    files = [{"file": e["file"], "pages": [p.replace("\r\n", "\n").replace("\f", "").strip() for p in pages_of(e)]} for e in manifest["files"]]
    OUT.write_text(json.dumps({"version": 1, "files": files}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
