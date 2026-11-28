
from pathlib import Path
import json
import uuid
import os
import hmac

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request, Form
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi.responses import HTMLResponse, RedirectResponse
from starlette.middleware.sessions import SessionMiddleware

BASE = Path(__file__).resolve().parent

app = FastAPI(title="VOX Voice Chat")

secret = os.getenv("SECRET_KEY")
admin_password = os.getenv("ADMIN_PASSWORD")

if not secret or not admin_password:
    raise RuntimeError("Ustaw SECRET_KEY i ADMIN_PASSWORD.")

app.add_middleware(
    SessionMiddleware,
    secret_key=secret,
    https_only=True,
    same_site="lax"
)

app.mount(
    "/static",
    StaticFiles(directory=BASE / "static"),
    name="static"
)

templates = Jinja2Templates(directory=BASE / "templates")

# room -> peer_id -> {socket, nickname}
rooms = {}


async def send(ws, data):
    await ws.send_text(json.dumps(data))


def is_admin(request: Request):
    return request.session.get("admin") is True


@app.get("/", response_class=HTMLResponse)
async def home(request: Request):
    return templates.TemplateResponse(
        "voice.html",
        {"request": request}
    )


@app.get("/admin")
async def admin(request: Request):
    if not is_admin(request):
        return RedirectResponse("/admin/login", status_code=303)

    room_data = []

    for room_name, members in rooms.items():
        room_data.append({
            "name": room_name,
            "count": len(members),
            "users": [
                {
                    "id": peer_id,
                    "nickname": data["nickname"]
                }
                for peer_id, data in members.items()
            ]
        })

    return templates.TemplateResponse(
        "admin.html",
        {
            "request": request,
            "rooms": room_data,
            "total_users": sum(len(x) for x in rooms.values())
        }
    )


@app.get("/admin/login")
async def admin_login_page(request: Request):
    return templates.TemplateResponse(
        "admin_login.html",
        {"request": request, "error": None}
    )


@app.post("/admin/login")
async def admin_login(request: Request, password: str = Form(...)):
    if hmac.compare_digest(password, admin_password):
        request.session["admin"] = True
        return RedirectResponse("/admin", status_code=303)

    return templates.TemplateResponse(
        "admin_login.html",
        {"request": request, "error": "Nieprawidłowe hasło."},
        status_code=401
    )


@app.post("/admin/logout")
async def admin_logout(request: Request):
    request.session.clear()
    return RedirectResponse("/admin/login", status_code=303)


@app.post("/admin/kick/{room}/{peer_id}")
async def kick_user(request: Request, room: str, peer_id: str):
    if not is_admin(request):
        return RedirectResponse("/admin/login", status_code=303)

    members = rooms.get(room, {})
    member = members.get(peer_id)

    if member:
        await send(member["socket"], {"type": "kicked"})
        await member["socket"].close(code=4001)

    return RedirectResponse("/admin", status_code=303)


@app.post("/admin/close/{room}")
async def close_room(request: Request, room: str):
    if not is_admin(request):
        return RedirectResponse("/admin/login", status_code=303)

    members = list(rooms.get(room, {}).values())

    for member in members:
        try:
            await send(member["socket"], {"type": "room-closed"})
            await member["socket"].close(code=4002)
        except Exception:
            pass

    return RedirectResponse("/admin", status_code=303)


@app.websocket("/ws/voice/{room}")
async def voice_socket(ws: WebSocket, room: str):

    room = room.strip()

    if not room or len(room) > 32:
        await ws.close(code=1008)
        return

    if not all(c.isalnum() or c in "_-" for c in room):
        await ws.close(code=1008)
        return

    await ws.accept()

    peer_id = uuid.uuid4().hex[:10]

    members = rooms.setdefault(room, {})
    existing = list(members.keys())

    members[peer_id] = {
        "socket": ws,
        "nickname": "Gość"
    }

    await send(ws, {
        "type": "welcome",
        "peerId": peer_id,
        "peers": existing
    })

    try:
        while True:
            data = json.loads(await ws.receive_text())

            if data.get("type") == "join":
                nickname = str(data.get("nickname", "Gość"))[:24]
                members[peer_id]["nickname"] = nickname

                for other_id, other in list(members.items()):
                    if other_id != peer_id:
                        await send(other["socket"], {
                            "type": "peer-name",
                            "peerId": peer_id,
                            "nickname": nickname
                        })

            target = data.get("target")

            if target and target in members and target != peer_id:
                forwarded = {
                    k: v for k, v in data.items()
                    if k != "peerId"
                }
                forwarded["peerId"] = peer_id

                await send(members[target]["socket"], forwarded)

    except (WebSocketDisconnect, json.JSONDecodeError):
        pass

    finally:
        members.pop(peer_id, None)

        for other_id, other in list(members.items()):
            try:
                await send(other["socket"], {
                    "type": "peer-left",
                    "peerId": peer_id
                })
            except Exception:
                pass

        if not members:
            rooms.pop(room, None)
