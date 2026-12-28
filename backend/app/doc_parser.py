"""Extract plain text from user-attached documents (.pdf, .md, .markdown, .txt, .docx)."""

from __future__ import annotations

import io
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

ALLOWED_DOC_EXTENSIONS = frozenset({".pdf", ".md", ".markdown", ".txt", ".docx"})
MAX_DOC_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_DOC_CHARS = 30_000
MAX_DOCX_XML_BYTES = 15 * 1024 * 1024
MAX_PDF_PAGES = 100

_DOCX_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def _extract_docx_text(raw_bytes: bytes) -> str:
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes))
    except zipfile.BadZipFile as exc:
        raise ValueError("Invalid .docx file (not a valid zip archive).") from exc

    with zf:
        try:
            info = zf.getinfo("word/document.xml")
        except KeyError as exc:
            raise ValueError("Invalid .docx file (missing word/document.xml).") from exc
        if info.file_size > MAX_DOCX_XML_BYTES:
            raise ValueError("Document XML is too large to extract safely.")
        xml_bytes = zf.read(info)

    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise ValueError("Could not parse .docx document XML.") from exc

    paragraphs: list[str] = []
    for p_el in root.iter(f"{_DOCX_NS}p"):
        parts = [t_el.text for t_el in p_el.iter(f"{_DOCX_NS}t") if t_el.text]
        line = "".join(parts).strip()
        if line:
            paragraphs.append(line)
    return "\n".join(paragraphs)


def _extract_pdf_text(raw_bytes: bytes) -> tuple[str, int]:
    from pypdf import PdfReader

    try:
        reader = PdfReader(io.BytesIO(raw_bytes))
    except Exception as exc:  # noqa: BLE001 - surface clear error for corrupt/encrypted PDFs
        raise ValueError(f"Could not read PDF file: {exc}") from exc

    if getattr(reader, "is_encrypted", False):
        try:
            if not reader.decrypt(""):
                raise ValueError("Password-protected PDF files are not supported.")
        except Exception as exc:  # noqa: BLE001
            raise ValueError("Password-protected PDF files are not supported.") from exc

    pages_total = len(reader.pages)
    limit = min(pages_total, MAX_PDF_PAGES)
    chunks: list[str] = []
    for idx in range(limit):
        try:
            page_text = (reader.pages[idx].extract_text() or "").strip()
        except Exception:  # noqa: BLE001 - skip unreadable page gracefully
            page_text = ""
        if page_text:
            chunks.append(page_text)
    return "\n\n".join(chunks), pages_total


def extract_document_text(filename: str, raw_bytes: bytes) -> dict[str, Any]:
    """Validate and extract readable text from an uploaded document."""
    clean_name = Path(filename or "").name.strip()
    if not clean_name:
        raise ValueError("Missing document filename.")

    ext = Path(clean_name).suffix.lower()
    if ext not in ALLOWED_DOC_EXTENSIONS:
        allowed = ", ".join(sorted(ALLOWED_DOC_EXTENSIONS))
        raise ValueError(f"Unsupported file type '{ext or 'unknown'}'. Supported: {allowed}.")

    if not raw_bytes:
        raise ValueError("Uploaded file is empty.")
    if len(raw_bytes) > MAX_DOC_BYTES:
        raise ValueError(f"File is too large (max {MAX_DOC_BYTES // (1024 * 1024)} MB).")

    pages: int | None = None
    if ext in (".md", ".markdown", ".txt"):
        text = raw_bytes.decode("utf-8", errors="replace").replace("\x00", "")
    elif ext == ".docx":
        text = _extract_docx_text(raw_bytes)
    else:
        text, pages = _extract_pdf_text(raw_bytes)

    text = text.strip()
    if not text:
        raise ValueError("No readable text could be extracted from this file.")

    truncated = False
    if len(text) > MAX_DOC_CHARS:
        text = text[:MAX_DOC_CHARS].rstrip()
        truncated = True

    result: dict[str, Any] = {
        "name": clean_name,
        "ext": ext,
        "char_count": len(text),
        "truncated": truncated,
        "text": text,
    }
    if pages is not None:
        result["pages"] = pages
    return result
