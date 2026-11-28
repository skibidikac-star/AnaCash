import os
import re
import secrets
import sqlite3
import time
from pathlib import Path
from datetime import datetime, timezone
from typing import Optional

from fastapi import FastAPI, Request, Form, UploadFile, File, HTTPException, Depends
from fastapi.responses import HTMLResponse, RedirectResponse, FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from itsdangerous import URLSafeTimedSerializer, BadSignature, SignatureExpired

APP_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.getenv("DATA_DIR", str(APP_DIR.parent / "data")))
CAPTURE_DIR = DATA_DIR / "captures"
DB_PATH = DATA_DIR / "captures.sqlite3"
MAX_UPLOAD_BYTES = 5 * 1024 * 1024
ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "")
SECRET_KEY = os.getenv("SECRET_KEY", "")
if not SECRET_KEY:
    raise RuntimeError("SECRET_KEY is required. Set it in your deployment environment.")
if not ADMIN_PASSWORD:
    raise RuntimeError("ADMIN_PASSWORD is required. Set it in your deployment environment.")

DATA_DIR.mkdir(parents=True, exist_ok=True)
CAPTURE_DIR.mkdir(parents=True, exist_ok=True)
signer = URLSafeTimedSerializer(SECRET_KEY, salt="capture-session")
app = FastAPI(title="Consent-based Face Capture")
templates = Jinja2Templates(directory=str(APP_DIR / "templates"))
app.mount("/static", StaticFiles(directory=str(APP_DIR / "static")), name="static")

# Lightweight per-process throttling. For multi-instance deployments, use a shared
# rate limiter (e.g. Redis) before enabling multiple web instances.
recent_uploads: dict[str, list[float]] = {}

def db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    with db() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS captures (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                filename TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT 'face-detection'
            )
        """)

init_db()

def is_admin(request: Request) -> bool:
    token = request.cookies.get("admin_session")
    if not token:
        return False
    try:
        data = signer.loads(token, max_age=60 * 60 * 12)
        return data.get("admin") is True
    except (BadSignature, SignatureExpired):
        return False

def require_admin(request: Request):
    if not is_admin(request):
        raise HTTPException(status_code=401, detail="Admin login required")

def capture_token():
    return signer.dumps({"purpose": "consented-capture"})

def validate_capture_token(token: str):
    try:
        data = signer.loads(token, max_age=60 * 60)
        return data.get("purpose") == "consented-capture"
    except (BadSignature, SignatureExpired):
        return False

@app.get("/", response_class=HTMLResponse)
async def home():
    return RedirectResponse("/capture", status_code=302)

@app.get("/capture", response_class=HTMLResponse)
async def capture_page(request: Request):
    return templates.TemplateResponse("capture.html", {
        "request": request,
        "capture_token": capture_token()
    })

@app.post("/api/captures")
async def upload_capture(request: Request, token: str = Form(...), image: UploadFile = File(...)):
    if not validate_capture_token(token):
        raise HTTPException(status_code=403, detail="Capture session expired. Reload the page.")
    client_ip = request.client.host if request.client else "unknown"
    now = time.time()
    times = [t for t in recent_uploads.get(client_ip, []) if now - t < 60]
    if len(times) >= 12:
        raise HTTPException(status_code=429, detail="Upload limit reached. Please wait.")
    times.append(now)
    recent_uploads[client_ip] = times

    content_type = (image.content_type or "").lower()
    if content_type not in {"image/png", "image/jpeg", "image/webp"}:
        raise HTTPException(status_code=415, detail="Only PNG, JPEG, and WebP images are accepted.")
    data = await image.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Image is too large.")
    # Check actual image signatures rather than trusting the supplied MIME type.
    valid = (
        data.startswith(b"\x89PNG\r\n\x1a\n") or
        data.startswith(b"\xff\xd8\xff") or
        (len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP")
    )
    if not valid:
        raise HTTPException(status_code=415, detail="Invalid image file.")
    filename = f"{secrets.token_urlsafe(18)}.jpg" if content_type == "image/jpeg" else f"{secrets.token_urlsafe(18)}.{('png' if content_type == 'image/png' else 'webp')}"
    path = CAPTURE_DIR / filename
    path.write_bytes(data)
    created = datetime.now(timezone.utc).isoformat()
    try:
        with db() as conn:
            cur = conn.execute(
                "INSERT INTO captures(filename, created_at) VALUES (?, ?)",
                (filename, created)
            )
            capture_id = cur.lastrowid
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return {"ok": True, "id": capture_id, "created_at": created}

@app.get("/admin", response_class=HTMLResponse)
async def admin_page(request: Request):
    if not is_admin(request):
        return RedirectResponse("/admin/login", status_code=303)
    return templates.TemplateResponse("admin.html", {"request": request})

@app.get("/admin/login", response_class=HTMLResponse)
async def login_page(request: Request):
    return templates.TemplateResponse("login.html", {"request": request, "error": ""})

@app.post("/admin/login", response_class=HTMLResponse)
async def login(request: Request, password: str = Form(...)):
    if secrets.compare_digest(password, ADMIN_PASSWORD):
        response = RedirectResponse("/admin", status_code=303)
        response.set_cookie(
            "admin_session", signer.dumps({"admin": True}),
            httponly=True, secure=request.url.scheme == "https",
            samesite="strict", max_age=60 * 60 * 12, path="/"
        )
        return response
    return templates.TemplateResponse("login.html", {
        "request": request, "error": "Incorrect password"
    }, status_code=401)

@app.post("/admin/logout")
async def logout():
    response = RedirectResponse("/admin/login", status_code=303)
    response.delete_cookie("admin_session", path="/")
    return response

@app.get("/api/admin/captures")
async def list_captures(_: None = Depends(require_admin)):
    with db() as conn:
        rows = conn.execute(
            "SELECT id, filename, created_at, source FROM captures ORDER BY id DESC LIMIT 500"
        ).fetchall()
    return [dict(row) for row in rows]

@app.get("/api/admin/captures/{capture_id}/image")
async def get_capture(capture_id: int, _: None = Depends(require_admin)):
    with db() as conn:
        row = conn.execute("SELECT filename FROM captures WHERE id = ?", (capture_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Capture not found")
    path = CAPTURE_DIR / row["filename"]
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Image file not found")
    return FileResponse(path)

@app.delete("/api/admin/captures/{capture_id}")
async def delete_capture(capture_id: int, _: None = Depends(require_admin)):
    with db() as conn:
        row = conn.execute("SELECT filename FROM captures WHERE id = ?", (capture_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Capture not found")
        conn.execute("DELETE FROM captures WHERE id = ?", (capture_id,))
    (CAPTURE_DIR / row["filename"]).unlink(missing_ok=True)
    return {"ok": True}

@app.get("/health")
async def health():
    return {"status": "ok"}
