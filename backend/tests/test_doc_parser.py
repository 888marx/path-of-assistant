"""Tests for chat document text extraction (.md, .txt, .docx, .pdf) and formatting."""

from __future__ import annotations

import base64
import io
import zipfile

import pytest
from fastapi.testclient import TestClient

from app.agent import _format_attached_documents_block
from app.doc_parser import MAX_DOC_BYTES, MAX_DOC_CHARS, extract_document_text


def _make_docx_bytes(paragraphs: list[str]) -> bytes:
    body = "".join(
        f'<w:p><w:r><w:t>{text}</w:t></w:r></w:p>' for text in paragraphs
    )
    xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body}</w:body></w:document>"
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", xml.encode("utf-8"))
    return buf.getvalue()


def _make_minimal_pdf_bytes(text: str) -> bytes:
    safe_text = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream = f"BT /F1 12 Tf 72 720 Td ({safe_text}) Tj ET".encode("latin-1")
    objs = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n",
        b"4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
        f"5 0 obj << /Length {len(stream)} >> stream\n".encode("ascii") + stream + b"\nendstream endobj\n",
    ]
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(out.tell())
        out.write(obj)
    xref_pos = out.tell()
    out.write(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        out.write(f"{off:010d} 00000 n \n".encode("ascii"))
    out.write(f"trailer << /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii"))
    return out.getvalue()


def test_extract_markdown_and_text():
    md = extract_document_text("build-notes.md", b"# Poisonburst\n\nUse Despair.\x00")
    assert md["name"] == "build-notes.md"
    assert md["ext"] == ".md"
    assert "Poisonburst" in md["text"]
    assert "\x00" not in md["text"]
    assert md["truncated"] is False

    long_txt = ("A" * (MAX_DOC_CHARS + 500)).encode("utf-8")
    txt = extract_document_text("huge.txt", long_txt)
    assert txt["truncated"] is True
    assert txt["char_count"] == MAX_DOC_CHARS


def test_extract_docx():
    raw = _make_docx_bytes(["First line of notes", "Second line with PoE2 build tips"])
    res = extract_document_text("guide.docx", raw)
    assert res["ext"] == ".docx"
    assert "First line of notes" in res["text"]
    assert "Second line with PoE2 build tips" in res["text"]


def test_extract_pdf():
    raw = _make_minimal_pdf_bytes("Hello PoE2 PDF Notes")
    res = extract_document_text("notes.pdf", raw)
    assert res["ext"] == ".pdf"
    assert res["pages"] == 1
    assert "Hello PoE2 PDF Notes" in res["text"]


def test_reject_invalid_documents():
    with pytest.raises(ValueError, match="Unsupported file type"):
        extract_document_text("script.exe", b"nope")
    with pytest.raises(ValueError, match="empty"):
        extract_document_text("empty.txt", b"")
    with pytest.raises(ValueError, match="too large"):
        extract_document_text("big.txt", b"x" * (MAX_DOC_BYTES + 1))


def test_extract_document_api_endpoint():
    from app.main import app

    client = TestClient(app)
    b64 = base64.b64encode(b"# Guide\nCheck chaos res.").decode("ascii")
    resp = client.post(
        "/api/chat/extract-document",
        json={"filename": "notes.md", "content_base64": f"data:text/markdown;base64,{b64}"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["name"] == "notes.md"
    assert "Check chaos res." in body["text"]

    bad = client.post(
        "/api/chat/extract-document",
        json={"filename": "bad.exe", "content_base64": b64},
    )
    assert bad.status_code == 400


def test_format_attached_documents_block():
    block = _format_attached_documents_block(
        [
            {
                "kind": "document",
                "name": "plan.pdf",
                "data": {"source": "document", "name": "plan.pdf", "pages": 2, "text": "Target 400k DPS."},
            }
        ]
    )
    assert "### ATTACHED DOCUMENTS FROM THE USER" in block
    assert "plan.pdf (2 pages" in block
    assert "Target 400k DPS." in block
