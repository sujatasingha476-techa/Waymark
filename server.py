#!/usr/bin/env python3
"""Zero-dependency local backend and static server for Waymark."""

import argparse
from datetime import datetime, timedelta, timezone
from email.parser import BytesParser
from email.policy import default
import hashlib
import hmac
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import secrets
import sqlite3
import threading
from urllib.parse import parse_qs, unquote, urlparse

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "routewise.db"
UPLOADS_DIR = BASE_DIR / "uploads"

MAX_IMAGE_BYTES = 3 * 1024 * 1024
MAX_UPLOAD_BODY_BYTES = 4 * 1024 * 1024

ADMIN_ID = os.environ.get("WAYMARK_ADMIN_ID", "BIN@ADMN_123")
_DEFAULT_ADMIN_PASS_HASH = hashlib.sha256(b"Waymark#2026!Admin").hexdigest()
ADMIN_PASS_HASH = (
    hashlib.sha256(os.environ["WAYMARK_ADMIN_PASS"].encode("utf-8")).hexdigest()
    if "WAYMARK_ADMIN_PASS" in os.environ
    else _DEFAULT_ADMIN_PASS_HASH
)
SESSION_HOURS = 12

ALLOWED_TYPES = {
    "Road Construction",
    "Accident",
    "Flooding",
    "Road Closure",
    "Road Repair",
    "Damaged Road",
    "Traffic Obstruction",
    "Other",
}

ALLOWED_STATUSES = {
    "Pending verification",
    "Verified",
    "Resolved",
}

ALLOWED_ROOT_FILES = {"index.html", "index.css", "index.js"}
ALLOWED_UPLOAD_EXTS = {".jpg", ".jpeg", ".png", ".webp"}

DATA_VERSION = 1
DATA_COND = threading.Condition()
SHUTDOWN_EVENT = threading.Event()


def notify_reports_changed() -> int:
    """Increment global data version and wake all waiting SSE clients."""
    global DATA_VERSION
    with DATA_COND:
        DATA_VERSION += 1
        version = DATA_VERSION
        DATA_COND.notify_all()
    return version


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def init_db() -> None:
    """Initialize and migrate SQLite storage and uploads folder."""
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS reports (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                issue_type TEXT NOT NULL,
                description TEXT NOT NULL,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                image_path TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'Pending verification',
                confirm_count INTEGER NOT NULL DEFAULT 0,
                clear_count INTEGER NOT NULL DEFAULT 0,
                admin_note TEXT NOT NULL DEFAULT '',
                owner_token_hash TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )

        # Safe column migrations for pre-existing DBs
        existing_cols = {row[1] for row in conn.execute("PRAGMA table_info(reports)").fetchall()}
        migrations = [
            ("confirm_count", "INTEGER NOT NULL DEFAULT 0"),
            ("clear_count", "INTEGER NOT NULL DEFAULT 0"),
            ("admin_note", "TEXT NOT NULL DEFAULT ''"),
            ("owner_token_hash", "TEXT NOT NULL DEFAULT ''"),
        ]
        for col_name, col_def in migrations:
            if col_name not in existing_cols:
                conn.execute(f"ALTER TABLE reports ADD COLUMN {col_name} {col_def}")

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS report_votes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                report_id INTEGER NOT NULL,
                voter_id TEXT NOT NULL,
                vote_type TEXT NOT NULL CHECK (vote_type IN ('confirm', 'clear')),
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                UNIQUE(report_id, voter_id),
                FOREIGN KEY (report_id) REFERENCES reports(id) ON DELETE CASCADE
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS admin_sessions (
                token_hash TEXT PRIMARY KEY,
                admin_id TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS admin_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                admin_id TEXT NOT NULL,
                action TEXT NOT NULL,
                report_id INTEGER,
                details TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )
        conn.commit()


def detect_image_extension(data: bytes) -> str | None:
    """Inspect image magic bytes and return a safe file extension."""
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def parse_multipart_form(content_type: str, body: bytes) -> tuple[dict[str, str], dict[str, bytes]]:
    """Parse multipart/form-data without deprecated cgi.FieldStorage."""
    header_bytes = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1")
    message = BytesParser(policy=default).parsebytes(header_bytes + body)
    if not message.is_multipart():
        raise ValueError("Expected multipart/form-data payload")

    fields: dict[str, str] = {}
    files: dict[str, bytes] = {}
    for part in message.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True) or b""
        filename = part.get_filename()
        if filename is not None:
            files[name] = payload
        else:
            charset = part.get_content_charset() or "utf-8"
            fields[name] = payload.decode(charset, errors="replace")
    return fields, files


def parse_request_params(content_type: str, body: bytes) -> dict[str, str]:
    """Parse JSON or form-urlencoded request body into a string dict."""
    if "application/json" in content_type:
        parsed = json.loads(body.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError("Expected JSON object")
        return {str(k): "" if v is None else str(v) for k, v in parsed.items()}
    if "multipart/form-data" in content_type:
        fields, _ = parse_multipart_form(content_type, body)
        return fields
    qs = parse_qs(body.decode("utf-8"), keep_blank_values=True)
    return {k: vals[0] if vals else "" for k, vals in qs.items()}


def safe_unlink_upload(image_path: str) -> None:
    """Delete an uploaded image only if it resolves cleanly inside UPLOADS_DIR."""
    if not image_path or not image_path.startswith("uploads/"):
        return
    candidate = (BASE_DIR / image_path).resolve()
    if candidate.parent == UPLOADS_DIR.resolve() and candidate.is_file():
        candidate.unlink(missing_ok=True)


def log_admin_action(conn: sqlite3.Connection, admin_id: str, action: str, report_id: int | None, details: str = "") -> None:
    conn.execute(
        "INSERT INTO admin_logs (admin_id, action, report_id, details) VALUES (?, ?, ?, ?)",
        (admin_id, action, report_id, details[:300]),
    )


class WaymarkHandler(SimpleHTTPRequestHandler):
    """Serves static web files and /api/*.php endpoints."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, status_code: int, payload: dict) -> None:
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def extract_admin_token(self) -> str:
        auth = self.headers.get("Authorization", "")
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        return self.headers.get("X-Admin-Token", "").strip()

    def verify_admin_session(self) -> str | None:
        token = self.extract_admin_token()
        if not token:
            return None
        token_hash = sha256_hex(token)
        now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        with sqlite3.connect(DB_PATH) as conn:
            conn.execute("DELETE FROM admin_sessions WHERE expires_at <= ?", (now_iso,))
            row = conn.execute(
                "SELECT admin_id FROM admin_sessions WHERE token_hash = ? AND expires_at > ?",
                (token_hash, now_iso),
            ).fetchone()
            conn.commit()
        return row[0] if row else None

    def read_bounded_body(self, max_bytes: int = 65536) -> bytes | None:
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_json(400, {"success": False, "message": "Invalid Content-Length header"})
            return None
        if content_length <= 0 or content_length > max_bytes:
            self.send_json(400, {"success": False, "message": "Invalid request payload size"})
            return None
        return self.rfile.read(content_length)

    def do_GET(self) -> None:
        path = unquote(urlparse(self.path).path)
        if path == "/api/events.php":
            self.handle_sse_events()
            return
        if path == "/api/get_reports.php":
            self.handle_get_reports()
            return
        if path == "/api/admin_logs.php":
            self.handle_admin_logs()
            return
        if path == "/api/admin_verify.php":
            admin_id = self.verify_admin_session()
            if not admin_id:
                self.send_json(401, {"success": False, "message": "Session expired or unauthorized"})
                return
            self.send_json(200, {"success": True, "admin_id": admin_id})
            return

        rel = path.lstrip("/") or "index.html"
        if rel in ALLOWED_ROOT_FILES:
            self.path = "/" + rel
            super().do_GET()
            return

        if rel.startswith("uploads/"):
            candidate = (BASE_DIR / rel).resolve()
            if (
                candidate.parent == UPLOADS_DIR.resolve()
                and candidate.suffix.lower() in ALLOWED_UPLOAD_EXTS
                and candidate.is_file()
            ):
                super().do_GET()
                return

        self.send_error(404, "Not Found")

    def do_POST(self) -> None:
        path = unquote(urlparse(self.path).path)
        routes = {
            "/api/submit_report.php": self.handle_submit_report,
            "/api/vote_report.php": self.handle_vote_report,
            "/api/update_report.php": self.handle_update_report,
            "/api/delete_report.php": self.handle_delete_report,
            "/api/admin_login.php": self.handle_admin_login,
            "/api/admin_logout.php": self.handle_admin_logout,
        }
        handler = routes.get(path)
        if handler:
            handler()
            return
        self.send_error(404, "Not Found")

    def handle_sse_events(self) -> None:
        """Stream real-time report/status change notifications via Server-Sent Events."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        super().end_headers()

        with DATA_COND:
            last_sent = DATA_VERSION

        try:
            hello = f"event: connected\ndata: {json.dumps({'version': last_sent})}\n\n".encode("utf-8")
            self.wfile.write(hello)
            self.wfile.flush()

            while not SHUTDOWN_EVENT.is_set():
                with DATA_COND:
                    changed = DATA_COND.wait_for(
                        lambda: SHUTDOWN_EVENT.is_set() or DATA_VERSION != last_sent,
                        timeout=15.0,
                    )
                    current_version = DATA_VERSION

                if SHUTDOWN_EVENT.is_set():
                    break

                if changed and current_version != last_sent:
                    last_sent = current_version
                    msg = f"event: reports_updated\ndata: {json.dumps({'version': last_sent})}\n\n".encode("utf-8")
                    self.wfile.write(msg)
                    self.wfile.flush()
                else:
                    self.wfile.write(b": keepalive\n\n")
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def handle_get_reports(self) -> None:
        try:
            with sqlite3.connect(DB_PATH) as conn:
                conn.row_factory = sqlite3.Row
                rows = conn.execute(
                    """
                    SELECT id, issue_type, description, latitude, longitude,
                           image_path, status, confirm_count, clear_count,
                           admin_note, created_at
                    FROM reports
                    ORDER BY created_at DESC, id DESC
                    """
                ).fetchall()
            self.send_json(200, {"success": True, "reports": [dict(r) for r in rows]})
        except sqlite3.Error:
            self.send_json(500, {"success": False, "message": "Failed to fetch reports."})

    def handle_admin_login(self) -> None:
        body = self.read_bounded_body(16384)
        if body is None:
            return
        try:
            params = parse_request_params(self.headers.get("Content-Type", ""), body)
        except Exception:
            self.send_json(400, {"success": False, "message": "Invalid login payload"})
            return

        submitted_id = params.get("admin_id", "").strip()
        submitted_pw = params.get("password", "")
        pw_hash = sha256_hex(submitted_pw)

        id_ok = hmac.compare_digest(submitted_id, ADMIN_ID)
        pw_ok = hmac.compare_digest(pw_hash, ADMIN_PASS_HASH)
        if not (id_ok and pw_ok):
            self.send_json(401, {"success": False, "message": "Invalid Admin ID or password."})
            return

        token = secrets.token_hex(32)
        expires = (datetime.now(timezone.utc) + timedelta(hours=SESSION_HOURS)).strftime("%Y-%m-%d %H:%M:%S")
        with sqlite3.connect(DB_PATH) as conn:
            conn.execute(
                "INSERT INTO admin_sessions (token_hash, admin_id, expires_at) VALUES (?, ?, ?)",
                (sha256_hex(token), ADMIN_ID, expires),
            )
            log_admin_action(conn, ADMIN_ID, "LOGIN", None, "Admin session started")
            conn.commit()

        self.send_json(
            200,
            {
                "success": True,
                "admin_id": ADMIN_ID,
                "token": token,
                "expires_at": expires,
            },
        )

    def handle_admin_logout(self) -> None:
        token = self.extract_admin_token()
        if token:
            with sqlite3.connect(DB_PATH) as conn:
                conn.execute("DELETE FROM admin_sessions WHERE token_hash = ?", (sha256_hex(token),))
                conn.commit()
        self.send_json(200, {"success": True})

    def handle_admin_logs(self) -> None:
        admin_id = self.verify_admin_session()
        if not admin_id:
            self.send_json(401, {"success": False, "message": "Admin authentication required."})
            return
        with sqlite3.connect(DB_PATH) as conn:
            conn.row_factory = sqlite3.Row
            rows = conn.execute(
                "SELECT id, admin_id, action, report_id, details, created_at FROM admin_logs ORDER BY id DESC LIMIT 50"
            ).fetchall()
        self.send_json(200, {"success": True, "logs": [dict(r) for r in rows]})

    def handle_submit_report(self) -> None:
        body = self.read_bounded_body(MAX_UPLOAD_BODY_BYTES)
        if body is None:
            return
        try:
            fields, files = parse_multipart_form(self.headers.get("Content-Type", ""), body)
        except Exception:
            self.send_json(400, {"success": False, "message": "Invalid multipart form data"})
            return

        issue_type = fields.get("issue_type", "").strip()
        description = fields.get("description", "").strip()
        lat_raw = fields.get("latitude", "").strip()
        lng_raw = fields.get("longitude", "").strip()

        try:
            lat = float(lat_raw)
            lng = float(lng_raw)
        except ValueError:
            lat = math.nan
            lng = math.nan

        if (
            issue_type not in ALLOWED_TYPES
            or not description
            or len(description) > 500
            or not math.isfinite(lat)
            or not math.isfinite(lng)
            or lat < -90
            or lat > 90
            or lng < -180
            or lng > 180
        ):
            self.send_json(400, {"success": False, "message": "Invalid report information"})
            return

        image_bytes = files.get("image") or b""
        target_path: Path | None = None
        database_path = ""

        if len(image_bytes) > 0:
            if len(image_bytes) > MAX_IMAGE_BYTES:
                self.send_json(400, {"success": False, "message": "Image must be 3 MB or smaller"})
                return

            ext = detect_image_extension(image_bytes)
            if not ext:
                self.send_json(400, {"success": False, "message": "Invalid image format (use JPG, PNG, or WEBP)"})
                return

            filename = f"{secrets.token_hex(16)}.{ext}"
            target_path = UPLOADS_DIR / filename
            database_path = f"uploads/{filename}"

        owner_token = secrets.token_hex(16)
        owner_hash = sha256_hex(owner_token)

        try:
            if target_path is not None:
                target_path.write_bytes(image_bytes)
            with sqlite3.connect(DB_PATH) as conn:
                cursor = conn.execute(
                    """
                    INSERT INTO reports (issue_type, description, latitude, longitude, image_path, owner_token_hash)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (issue_type, description, lat, lng, database_path, owner_hash),
                )
                conn.commit()
                report_id = cursor.lastrowid
        except Exception:
            if target_path is not None and target_path.exists():
                target_path.unlink(missing_ok=True)
            self.send_json(500, {"success": False, "message": "Could not save report"})
            return

        notify_reports_changed()
        self.send_json(
            200,
            {
                "success": True,
                "message": "Road report submitted successfully!",
                "report_id": report_id,
                "image_path": database_path,
                "owner_token": owner_token,
            },
        )

    def handle_vote_report(self) -> None:
        body = self.read_bounded_body()
        if body is None:
            return
        try:
            params = parse_request_params(self.headers.get("Content-Type", ""), body)
            report_id = int(params.get("id", ""))
            vote_type = params.get("vote", "").strip()
            voter_id = params.get("voter_id", "").strip()
        except Exception:
            self.send_json(400, {"success": False, "message": "Invalid vote parameters"})
            return

        if report_id <= 0 or vote_type not in {"confirm", "clear"} or len(voter_id) < 8 or len(voter_id) > 80:
            self.send_json(400, {"success": False, "message": "Invalid vote payload"})
            return

        try:
            with sqlite3.connect(DB_PATH) as conn:
                conn.execute("PRAGMA foreign_keys = ON")
                exists = conn.execute("SELECT id FROM reports WHERE id = ?", (report_id,)).fetchone()
                if not exists:
                    self.send_json(404, {"success": False, "message": "Report not found"})
                    return

                existing_vote = conn.execute(
                    "SELECT vote_type FROM report_votes WHERE report_id = ? AND voter_id = ?",
                    (report_id, voter_id),
                ).fetchone()

                if existing_vote:
                    if existing_vote[0] == vote_type:
                        self.send_json(409, {"success": False, "message": "You have already submitted this feedback."})
                        return
                    conn.execute(
                        "UPDATE report_votes SET vote_type = ? WHERE report_id = ? AND voter_id = ?",
                        (vote_type, report_id, voter_id),
                    )
                else:
                    conn.execute(
                        "INSERT INTO report_votes (report_id, voter_id, vote_type) VALUES (?, ?, ?)",
                        (report_id, voter_id, vote_type),
                    )

                confirm_count = conn.execute(
                    "SELECT COUNT(*) FROM report_votes WHERE report_id = ? AND vote_type = 'confirm'",
                    (report_id,),
                ).fetchone()[0]
                clear_count = conn.execute(
                    "SELECT COUNT(*) FROM report_votes WHERE report_id = ? AND vote_type = 'clear'",
                    (report_id,),
                ).fetchone()[0]
                conn.execute(
                    "UPDATE reports SET confirm_count = ?, clear_count = ? WHERE id = ?",
                    (confirm_count, clear_count, report_id),
                )
                conn.commit()
            notify_reports_changed()
            self.send_json(
                200,
                {
                    "success": True,
                    "confirm_count": confirm_count,
                    "clear_count": clear_count,
                    "message": "Feedback recorded for admin review.",
                },
            )
        except sqlite3.Error:
            self.send_json(500, {"success": False, "message": "Could not record feedback"})

    def handle_update_report(self) -> None:
        admin_id = self.verify_admin_session()
        if not admin_id:
            self.send_json(401, {"success": False, "message": "Admin authentication required to moderate reports."})
            return

        body = self.read_bounded_body()
        if body is None:
            return
        try:
            params = parse_request_params(self.headers.get("Content-Type", ""), body)
            report_id = int(params.get("id", ""))
        except Exception:
            self.send_json(400, {"success": False, "message": "Invalid report update parameters"})
            return

        if report_id <= 0:
            self.send_json(400, {"success": False, "message": "Invalid report ID"})
            return

        with sqlite3.connect(DB_PATH) as conn:
            conn.row_factory = sqlite3.Row
            current = conn.execute("SELECT * FROM reports WHERE id = ?", (report_id,)).fetchone()
            if not current:
                self.send_json(404, {"success": False, "message": "Report not found"})
                return

            new_status = params.get("status", current["status"]).strip() or current["status"]
            new_type = params.get("issue_type", current["issue_type"]).strip() or current["issue_type"]
            new_desc = params.get("description", current["description"]).strip() or current["description"]
            new_note = params.get("admin_note", current["admin_note"]).strip() if "admin_note" in params else current["admin_note"]

            if (
                new_status not in ALLOWED_STATUSES
                or new_type not in ALLOWED_TYPES
                or not new_desc
                or len(new_desc) > 500
                or len(new_note) > 300
            ):
                self.send_json(400, {"success": False, "message": "Invalid moderation values"})
                return

            conn.execute(
                """
                UPDATE reports
                SET status = ?, issue_type = ?, description = ?, admin_note = ?
                WHERE id = ?
                """,
                (new_status, new_type, new_desc, new_note, report_id),
            )
            log_admin_action(
                conn,
                admin_id,
                f"STATUS -> {new_status}",
                report_id,
                f"{new_type}: {new_note or new_desc[:80]}",
            )
            conn.commit()

        notify_reports_changed()
        self.send_json(
            200,
            {
                "success": True,
                "message": f"Report #{report_id} updated ({new_status}).",
                "status": new_status,
            },
        )

    def handle_delete_report(self) -> None:
        admin_id = self.verify_admin_session()
        body = self.read_bounded_body()
        if body is None:
            return
        try:
            params = parse_request_params(self.headers.get("Content-Type", ""), body)
            report_id = int(params.get("id", ""))
            owner_token = params.get("owner_token", "").strip()
        except Exception:
            self.send_json(400, {"success": False, "message": "Invalid report ID"})
            return

        if report_id <= 0:
            self.send_json(400, {"success": False, "message": "Invalid report ID"})
            return

        try:
            with sqlite3.connect(DB_PATH) as conn:
                row = conn.execute(
                    "SELECT image_path, owner_token_hash, issue_type FROM reports WHERE id = ?",
                    (report_id,),
                ).fetchone()
                if row is None:
                    self.send_json(404, {"success": False, "message": "Report not found"})
                    return

                stored_hash = row[1] or ""
                is_owner = bool(owner_token and stored_hash and hmac.compare_digest(sha256_hex(owner_token), stored_hash))
                if not admin_id and not is_owner:
                    self.send_json(403, {"success": False, "message": "Only the reporter or an admin can delete this report."})
                    return

                conn.execute("DELETE FROM reports WHERE id = ?", (report_id,))
                if admin_id:
                    log_admin_action(conn, admin_id, "DELETE", report_id, f"Deleted {row[2]} report")
                conn.commit()
            safe_unlink_upload(row[0] or "")
            notify_reports_changed()
            self.send_json(200, {"success": True, "message": "Report deleted."})
        except sqlite3.Error:
            self.send_json(500, {"success": False, "message": "Could not delete report"})


class WaymarkHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the Waymark local server")
    parser.add_argument("--host", default="127.0.0.1", help="Host to bind (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000, help="Port to listen on (default: 8000)")
    args = parser.parse_args()

    init_db()
    server = WaymarkHTTPServer((args.host, args.port), WaymarkHandler)
    print(f"Waymark server running at http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Waymark server...", flush=True)
    finally:
        SHUTDOWN_EVENT.set()
        notify_reports_changed()
        server.server_close()


if __name__ == "__main__":
    main()
