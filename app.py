"""Server-authoritative, persistent multiplayer game of Pole Chudes."""
from __future__ import annotations

import argparse
import asyncio
from contextlib import closing
from functools import wraps
import hashlib
import json
import os
import secrets
import string
import time
import uuid
from pathlib import Path
from typing import Any

from aiohttp import web

SECTORS: list[int | str] = [
    100, 150, 200, 250, 300, "БАНКРОТ", 350, 400, 450, 500, 550, 600,
    "+", 650, 700, 750, 800, 900, 1000, 1500, 2000,
]
SPIN_MS = 6200
DATA_DIR = Path(os.environ.get("DATA_DIR", Path(__file__).parent / "data"))
DB_PATH = DATA_DIR / "game.sqlite3"
routes = web.RouteTableDef()
db_lock = asyncio.Lock()
room_sockets: dict[str, set[web.WebSocketResponse]] = {}
socket_players: dict[web.WebSocketResponse, str | None] = {}
room_locks: dict[str, asyncio.Lock] = {}
spin_tasks: dict[str, asyncio.Task] = {}


def now_ms() -> int:
    return int(time.time() * 1000)


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def serialized_room(handler):
    @wraps(handler)
    async def wrapped(request: web.Request):
        code = request.match_info.get("code", "").upper()
        async with room_locks.setdefault(code, asyncio.Lock()):
            return await handler(request)
    return wrapped


def empty_state(code: str) -> dict[str, Any]:
    return {
        "code": code,
        "status": "lobby",
        "theme": "classic",
        "paused": False,
        "players": [],
        "queue": [],
        "turn_index": 0,
        "spin": None,
        "pending_answer": None,
        "last_result": None,
        "round_number": 1,
        "winners": [],
        "winner_at": None,
        "correct_streak_player_id": None,
        "correct_streak": 0,
        "chest_awarded_in_streak": False,
        "history": [],
        "wheel_rotation": 0,
        "created_at": now_ms(),
        "updated_at": now_ms(),
    }


def connect_db() -> None:
    import sqlite3
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(DB_PATH)) as con:
        con.execute("""CREATE TABLE IF NOT EXISTS rooms (
            code TEXT PRIMARY KEY,
            host_hash TEXT NOT NULL,
            state TEXT NOT NULL
        )""")
        con.commit()


def migrate_state(state: dict[str, Any]) -> dict[str, Any]:
    state.setdefault("pending_answer", None)
    state.setdefault("theme", "classic")
    state.setdefault("round_number", 1)
    state.setdefault("winner_at", None)
    state.setdefault("correct_streak_player_id", None)
    state.setdefault("correct_streak", 0)
    state.setdefault("chest_awarded_in_streak", False)
    if "winners" not in state:
        old_winner = state.pop("winner", None)
        state["winners"] = [old_winner] if old_winner else []
    for result in [state.get("spin"), state.get("pending_answer"), state.get("last_result"), *state.get("history", [])]:
        if not result:
            continue
        if result.get("sector") == "ПЛЮС":
            result["sector"] = "+"
        if "delta" in result and "correct" not in result:
            result["correct"] = True
            result["resolved_at"] = result.get("at", now_ms())
    return state


def db_get(code: str) -> tuple[str, dict[str, Any]] | None:
    import sqlite3
    with closing(sqlite3.connect(DB_PATH)) as con:
        row = con.execute("SELECT host_hash, state FROM rooms WHERE code=?", (code,)).fetchone()
    if not row:
        return None
    return row[0], migrate_state(json.loads(row[1]))


def db_save(code: str, host_hash: str, state: dict[str, Any]) -> None:
    import sqlite3
    with closing(sqlite3.connect(DB_PATH)) as con:
        con.execute(
            "INSERT INTO rooms(code, host_hash, state) VALUES(?,?,?) "
            "ON CONFLICT(code) DO UPDATE SET host_hash=excluded.host_hash,state=excluded.state",
            (code, host_hash, json.dumps(state, ensure_ascii=False, separators=(",", ":"))),
        )
        con.commit()


async def load_room(code: str) -> tuple[str, dict[str, Any]] | None:
    async with db_lock:
        return await asyncio.to_thread(db_get, code)


async def save_room(code: str, host_hash: str, state: dict[str, Any]) -> None:
    state["updated_at"] = now_ms()
    async with db_lock:
        await asyncio.to_thread(db_save, code, host_hash, state)


def current_player(state: dict[str, Any]) -> dict[str, Any] | None:
    queue = state["queue"]
    if not queue:
        return None
    state["turn_index"] %= len(queue)
    player_id = queue[state["turn_index"]]
    return next((p for p in state["players"] if p["id"] == player_id), None)


def public_state(state: dict[str, Any]) -> dict[str, Any]:
    result = json.loads(json.dumps(state))
    for player in result["players"]:
        player.pop("token_hash", None)
        player["online"] = player["id"] in online_ids(result["code"])
    result["current_player_id"] = (
        result["queue"][result["turn_index"] % len(result["queue"])]
        if result["queue"] else None
    )
    result["next_player_id"] = (
        result["queue"][(result["turn_index"] + 1) % len(result["queue"])]
        if len(result["queue"]) > 1 else None
    )
    result["sectors"] = SECTORS
    result["server_time"] = now_ms()
    return result


def online_ids(code: str) -> set[str]:
    # Presence is attached to active websocket sessions and is intentionally ephemeral.
    found: set[str] = set()
    for ws in room_sockets.get(code, set()):
        player_id = socket_players.get(ws)
        if player_id:
            found.add(player_id)
    return found


async def broadcast(code: str, state: dict[str, Any]) -> None:
    payload = json.dumps({"type": "state", "state": public_state(state)}, ensure_ascii=False)
    stale = []
    for ws in room_sockets.get(code, set()):
        if ws.closed:
            stale.append(ws)
            continue
        try:
            await ws.send_str(payload)
        except (ConnectionError, RuntimeError):
            stale.append(ws)
    for ws in stale:
        room_sockets.get(code, set()).discard(ws)


async def get_room(code: str) -> tuple[str, dict[str, Any]]:
    data = await load_room(code.upper())
    if not data:
        raise web.HTTPNotFound(text="Комната не найдена")
    host_hash, state = data
    return host_hash, state


def bearer(request: web.Request) -> str:
    value = request.headers.get("Authorization", "")
    return value[7:] if value.startswith("Bearer ") else ""


async def require_host(request: web.Request, host_hash: str) -> None:
    token = bearer(request)
    if not token or not secrets.compare_digest(token_hash(token), host_hash):
        raise web.HTTPForbidden(text="Доступ ведущего запрещён")


def get_player(state: dict[str, Any], player_id: str) -> dict[str, Any] | None:
    return next((p for p in state["players"] if p["id"] == player_id), None)


async def finish_spin(code: str, spin_id: str, started_at: int, duration: int) -> None:
    try:
        remaining = max(0, started_at + duration - now_ms())
        await asyncio.sleep(remaining / 1000)
        async with room_locks.setdefault(code, asyncio.Lock()):
            host_hash, state = await get_room(code)
            spin = state.get("spin")
            if not spin or spin["id"] != spin_id:
                return
            finalize_spin(state)
            await save_room(code, host_hash, state)
        await broadcast(code, state)
    except (web.HTTPException, asyncio.CancelledError):
        return
    finally:
        if spin_tasks.get(code) is asyncio.current_task():
            spin_tasks.pop(code, None)


def finalize_spin(state: dict[str, Any]) -> None:
    spin = state.get("spin")
    if not spin:
        return
    player = get_player(state, spin["player_id"])
    if player:
        pending = {
            "id": spin["id"], "player_id": player["id"], "player_name": player["name"],
            "sector": spin["sector"], "score_before": player["score"],
            "spun_at": now_ms(), "rotation": spin["target_rotation"] % 360,
        }
        if spin["sector"] == "БАНКРОТ":
            score_before = player["score"]
            player["score"] = 0
            result = {
                **pending, "status": "bankrupt", "correct": True,
                "delta": -score_before, "score": 0, "chests_awarded": 0,
                "resolved_at": now_ms(), "at": now_ms(),
            }
            state["pending_answer"] = None
            state["last_result"] = result
            state["history"].insert(0, result)
            state["history"] = state["history"][:30]
            state["correct_streak_player_id"] = None
            state["correct_streak"] = 0
            state["chest_awarded_in_streak"] = False
            if state["status"] == "playing" and state["queue"]:
                state["turn_index"] = (state["turn_index"] + 1) % len(state["queue"])
        else:
            state["pending_answer"] = pending
            state["last_result"] = {**pending, "status": "awaiting_answer"}
    state["wheel_rotation"] = spin["target_rotation"] % 360
    state["spin"] = None


def resolve_answer(state: dict[str, Any], correct: bool) -> dict[str, Any]:
    pending = state.get("pending_answer")
    if not pending:
        raise ValueError("Нет результата, ожидающего ответа")
    player = get_player(state, pending["player_id"])
    if not player:
        raise ValueError("Игрок результата больше не находится в комнате")

    score_before = player["score"]
    sector = pending["sector"]
    delta = 0
    chests_awarded = 0
    if correct:
        if state.get("correct_streak_player_id") == player["id"]:
            state["correct_streak"] = int(state.get("correct_streak", 0)) + 1
        else:
            state["correct_streak_player_id"] = player["id"]
            state["correct_streak"] = 1
            state["chest_awarded_in_streak"] = False
        if state["correct_streak"] >= 3 and not state["chest_awarded_in_streak"]:
            chests_awarded = 3
            state["chest_awarded_in_streak"] = True
        if sector == "БАНКРОТ":
            player["score"] = 0
            delta = -score_before
        elif sector == "+":
            player["score"] += 500
            delta = 500
        else:
            delta = int(sector)
            player["score"] += delta
    else:
        state["correct_streak_player_id"] = None
        state["correct_streak"] = 0
        state["chest_awarded_in_streak"] = False
        if state["queue"]:
            state["turn_index"] = (state["turn_index"] + 1) % len(state["queue"])

    result = {
        **pending,
        "status": "correct" if correct else "incorrect",
        "correct": correct,
        "delta": delta,
        "chests_awarded": chests_awarded,
        "score": player["score"],
        "resolved_at": now_ms(),
        "at": now_ms(),
    }
    state["pending_answer"] = None
    state["last_result"] = result
    state["history"].insert(0, result)
    state["history"] = state["history"][:30]
    return result


async def reconcile_spin(code: str, host_hash: str, state: dict[str, Any]) -> bool:
    spin = state.get("spin")
    if not spin:
        return False
    remaining = spin["started_at"] + spin["duration"] - now_ms()
    if remaining <= 0:
        finalize_spin(state)
        await save_room(code, host_hash, state)
        return True
    if code not in spin_tasks or spin_tasks[code].done():
        spin_tasks[code] = asyncio.create_task(
            finish_spin(code, spin["id"], spin["started_at"], spin["duration"])
        )
    return False


@routes.get("/")
async def index(_: web.Request) -> web.Response:
    return web.FileResponse(Path(__file__).parent / "static" / "index.html")


@routes.get("/health")
async def health(_: web.Request) -> web.Response:
    return web.json_response({"ok": True})


@routes.get("/static/{name:.*}")
async def static_files(request: web.Request) -> web.Response:
    root = (Path(__file__).parent / "static").resolve()
    path = (root / request.match_info["name"]).resolve()
    if root not in path.parents or not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(path)


@routes.post("/api/rooms")
async def create_room(_: web.Request) -> web.Response:
    host_token = secrets.token_urlsafe(32)
    for _ in range(100):
        code = "".join(secrets.choice(string.digits) for _ in range(4))
        if not await load_room(code):
            break
    else:
        raise web.HTTPServiceUnavailable(text="Не удалось создать комнату, попробуйте ещё раз")
    state = empty_state(code)
    await save_room(code, token_hash(host_token), state)
    return web.json_response({"code": code, "host_token": host_token, "state": public_state(state)})


@routes.get("/api/rooms/{code}/state")
@serialized_room
async def room_state(request: web.Request) -> web.Response:
    code = request.match_info["code"].upper()
    host_hash, state = await get_room(code)
    changed = await reconcile_spin(code, host_hash, state)
    if changed:
        await broadcast(code, state)
    return web.json_response(public_state(state))


@routes.get("/api/rooms/{code}/host-check")
async def host_check(request: web.Request) -> web.Response:
    host_hash, _ = await get_room(request.match_info["code"].upper())
    await require_host(request, host_hash)
    return web.json_response({"ok": True})


@routes.post("/api/rooms/{code}/join")
@serialized_room
async def join_room(request: web.Request) -> web.Response:
    code = request.match_info["code"].upper()
    host_hash, state = await get_room(code)
    body = await request.json()
    name = " ".join(str(body.get("name", "")).split()).strip()
    player_token = str(body.get("player_token", ""))
    player_token_hash = token_hash(player_token) if player_token else ""
    if len(name) < 1 or len(name) > 24:
        raise web.HTTPBadRequest(text="Имя должно быть длиной от 1 до 24 символов")
    existing = next(
        (p for p in state["players"] if p.get("token_hash") and
         secrets.compare_digest(p["token_hash"], player_token_hash)),
        None,
    ) if player_token else None
    if player_token and not existing:
        raise web.HTTPForbidden(text="Данные игрока не подтверждены — войдите в комнату заново")
    if existing and any(
        p["id"] != existing["id"] and p["name"].casefold() == name.casefold()
        for p in state["players"]
    ):
        raise web.HTTPConflict(text="Игрок с таким именем уже есть в комнате")
    if existing:
        # A returning player can reclaim their identity and score using their private token.
        existing["name"] = name
        player = existing
    else:
        if any(p["name"].casefold() == name.casefold() for p in state["players"]):
            raise web.HTTPConflict(text="Игрок с таким именем уже есть в комнате")
        player_token = secrets.token_urlsafe(32)
        player = {
            "id": str(uuid.uuid4()), "name": name, "score": 0,
            "joined_at": now_ms(), "token_hash": token_hash(player_token),
        }
        state["players"].append(player)
        if state["status"] == "lobby":
            state["queue"].append(player["id"])
    await save_room(code, host_hash, state)
    await broadcast(code, state)
    return web.json_response({
        "player_id": player["id"], "player_token": player_token,
        "state": public_state(state),
    })


@routes.post("/api/rooms/{code}/spin")
@serialized_room
async def spin(request: web.Request) -> web.Response:
    code = request.match_info["code"].upper()
    host_hash, state = await get_room(code)
    await reconcile_spin(code, host_hash, state)
    body = await request.json()
    player_token = str(body.get("player_token", ""))
    player_credential = token_hash(player_token) if player_token else ""
    player = next(
        (p for p in state["players"] if p.get("token_hash") and
         secrets.compare_digest(p["token_hash"], player_credential)),
        None,
    )
    if not player:
        raise web.HTTPForbidden(text="Игрок не найден")
    player_id = player["id"]
    if state["status"] != "playing" or state["paused"]:
        raise web.HTTPConflict(text="Игра сейчас не принимает ход")
    if state.get("spin"):
        raise web.HTTPConflict(text="Барабан уже вращается")
    if state.get("pending_answer"):
        raise web.HTTPConflict(text="Сначала дождитесь оценки ответа ведущим")
    if not state["queue"] or current_player(state)["id"] != player_id:
        raise web.HTTPForbidden(text="Сейчас ход другого игрока")
    sector_index = secrets.randbelow(len(SECTORS))
    sector = SECTORS[sector_index]
    slice_degrees = 360 / len(SECTORS)
    desired = (-(sector_index + 0.5) * slice_degrees) % 360
    start_rotation = float(state.get("wheel_rotation", 0))
    travel = (desired - start_rotation) % 360
    target_rotation = start_rotation + 360 * 6 + travel
    state["spin"] = {
        "id": str(uuid.uuid4()), "player_id": player_id, "player_name": player["name"],
        "sector": sector, "sector_index": sector_index, "started_at": now_ms(),
        "duration": SPIN_MS, "from_rotation": start_rotation, "target_rotation": target_rotation,
    }
    await save_room(code, host_hash, state)
    spin_tasks[code] = asyncio.create_task(finish_spin(
        code, state["spin"]["id"], state["spin"]["started_at"], state["spin"]["duration"]
    ))
    await broadcast(code, state)
    return web.json_response({"ok": True, "spin": state["spin"]})


@routes.post("/api/rooms/{code}/host")
@serialized_room
async def host_action(request: web.Request) -> web.Response:
    code = request.match_info["code"].upper()
    host_hash, state = await get_room(code)
    await require_host(request, host_hash)
    body = await request.json()
    action = str(body.get("action", ""))
    if state.get("spin") and action not in {"pause", "resume", "add_to_queue", "set_theme"}:
        raise web.HTTPConflict(text="Дождитесь остановки барабана")
    if state.get("pending_answer") and action not in {
        "answer", "pause", "resume", "add_to_queue", "set_theme",
        "add_points", "remove_points", "set_score", "zero_player", "reset_scores",
    }:
        raise web.HTTPConflict(text="Сначала отметьте ответ кнопкой «Правильно» или «Неправильно»")
    players = state["players"]
    queue = state["queue"]

    if action == "set_theme":
        theme = body.get("theme")
        if theme not in {"classic", "new-year"}:
            raise web.HTTPBadRequest(text="Неизвестный вариант оформления")
        state["theme"] = theme
    elif action == "answer":
        correct = body.get("correct")
        if not isinstance(correct, bool):
            raise web.HTTPBadRequest(text="Укажите, верен ли ответ")
        try:
            resolve_answer(state, correct)
        except ValueError as exc:
            raise web.HTTPConflict(text=str(exc)) from exc
    elif action == "start":
        if state["status"] != "lobby" or not queue:
            raise web.HTTPConflict(text="Добавьте игроков перед началом игры")
        state["status"] = "playing"
        state["paused"] = False
        state["turn_index"] %= len(queue)
        state["pending_answer"] = None
        state["round_number"] = 1
        state["winners"] = []
        state["winner_at"] = None
        state["correct_streak_player_id"] = None
        state["correct_streak"] = 0
        state["chest_awarded_in_streak"] = False
    elif action == "pause":
        if state["status"] != "playing":
            raise web.HTTPConflict(text="Игра ещё не началась")
        state["paused"] = True
    elif action == "resume":
        if state["status"] != "playing":
            raise web.HTTPConflict(text="Игра ещё не началась")
        state["paused"] = False
    elif action == "next":
        if state["status"] != "playing" or not queue:
            raise web.HTTPConflict(text="Некому передавать ход")
        state["turn_index"] = (state["turn_index"] + 1) % len(queue)
    elif action == "set_turn":
        target = str(body.get("player_id", ""))
        if target not in queue:
            raise web.HTTPBadRequest(text="Игрока нет в очереди")
        previous = current_player(state)
        if not previous or previous["id"] != target:
            state["correct_streak_player_id"] = None
            state["correct_streak"] = 0
            state["chest_awarded_in_streak"] = False
        state["turn_index"] = queue.index(target)
    elif action == "reorder":
        order = body.get("order")
        if not isinstance(order, list) or set(order) != set(queue) or len(order) != len(queue):
            raise web.HTTPBadRequest(text="Порядок должен включать всех игроков очереди")
        current = current_player(state)
        state["queue"] = order
        state["turn_index"] = order.index(current["id"]) if current else 0
    elif action in {"add_points", "remove_points", "set_score", "zero_player"}:
        player = get_player(state, str(body.get("player_id", "")))
        if not player:
            raise web.HTTPBadRequest(text="Игрок не найден")
        amount = body.get("amount", 0)
        if action != "zero_player":
            if not isinstance(amount, int) or isinstance(amount, bool) or abs(amount) > 1_000_000:
                raise web.HTTPBadRequest(text="Некорректное количество очков")
        if action == "add_points":
            player["score"] += amount
        elif action == "remove_points":
            player["score"] = max(0, player["score"] - amount)
        elif action == "set_score":
            player["score"] = max(0, amount)
        else:
            player["score"] = 0
    elif action == "reset_scores":
        for player in players:
            player["score"] = 0
    elif action == "remove_player":
        player_id = str(body.get("player_id", ""))
        if not get_player(state, player_id):
            raise web.HTTPBadRequest(text="Игрок не найден")
        old_index = queue.index(player_id) if player_id in queue else -1
        if state.get("correct_streak_player_id") == player_id:
            state["correct_streak_player_id"] = None
            state["correct_streak"] = 0
            state["chest_awarded_in_streak"] = False
        players[:] = [p for p in players if p["id"] != player_id]
        if player_id in queue:
            queue.remove(player_id)
            if queue:
                if old_index < state["turn_index"]:
                    state["turn_index"] -= 1
                state["turn_index"] %= len(queue)
            else:
                state["turn_index"] = 0
    elif action == "add_to_queue":
        player_id = str(body.get("player_id", ""))
        if not get_player(state, player_id):
            raise web.HTTPBadRequest(text="Игрок не найден")
        if player_id in queue:
            raise web.HTTPConflict(text="Игрок уже в очереди")
        queue.append(player_id)
    elif action == "next_round":
        if state["status"] != "playing" or not queue:
            raise web.HTTPConflict(text="Игра ещё не началась")
        if state.get("spin") or state.get("pending_answer"):
            raise web.HTTPConflict(text="Сначала завершите текущий ход")
        state["last_result"] = None
        state["history"] = []
        state["correct_streak_player_id"] = None
        state["correct_streak"] = 0
        state["chest_awarded_in_streak"] = False
        if state["round_number"] < 3:
            state["round_number"] += 1
            state["turn_index"] = 0
        else:
            high_score = max(player["score"] for player in players)
            state["winners"] = [
                {"id": player["id"], "name": player["name"], "score": player["score"]}
                for player in players if player["score"] == high_score
            ]
            state["winner_at"] = now_ms()
            state["status"] = "ended"
            state["paused"] = False
    elif action == "new_game":
        state["status"] = "lobby"
        state["paused"] = False
        state["spin"] = None
        state["pending_answer"] = None
        state["last_result"] = None
        state["round_number"] = 1
        state["winners"] = []
        state["winner_at"] = None
        state["correct_streak_player_id"] = None
        state["correct_streak"] = 0
        state["chest_awarded_in_streak"] = False
        state["history"] = []
        state["wheel_rotation"] = 0
        for player in players:
            player["score"] = 0
        state["queue"] = [p["id"] for p in players]
        state["turn_index"] = 0
    else:
        raise web.HTTPBadRequest(text="Неизвестная команда")

    if action == "new_game":
        task = spin_tasks.pop(code, None)
        if task:
            task.cancel()
    await save_room(code, host_hash, state)
    await broadcast(code, state)
    return web.json_response({"ok": True, "state": public_state(state)})


@routes.get("/ws/{code}")
async def websocket(request: web.Request) -> web.WebSocketResponse:
    code = request.match_info["code"].upper()
    async with room_locks.setdefault(code, asyncio.Lock()):
        host_hash, state = await get_room(code)
        await reconcile_spin(code, host_hash, state)
    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=1024)
    await ws.prepare(request)
    try:
        auth_msg = await ws.receive(timeout=10)
        if auth_msg.type != web.WSMsgType.TEXT:
            await ws.close(code=1008, message=b"Authentication required")
            return ws
        credentials = json.loads(auth_msg.data)
    except (asyncio.TimeoutError, json.JSONDecodeError):
        await ws.close(code=1008, message=b"Authentication required")
        return ws
    async with room_locks.setdefault(code, asyncio.Lock()):
        host_hash, state = await get_room(code)
        if credentials.get("role") == "host":
            auth_token = str(credentials.get("token", ""))
            if not secrets.compare_digest(token_hash(auth_token), host_hash):
                await ws.close(code=1008, message=b"Forbidden")
                return ws
            player_id = None
        else:
            auth_token = str(credentials.get("player_token", ""))
            credential_hash = token_hash(auth_token) if auth_token else ""
            player = next(
                (p for p in state["players"] if p.get("token_hash") and
                 secrets.compare_digest(p["token_hash"], credential_hash)),
                None,
            )
            if not player:
                await ws.close(code=1008, message=b"Player required")
                return ws
            player_id = player["id"]
        await reconcile_spin(code, host_hash, state)
        socket_players[ws] = player_id
        room_sockets.setdefault(code, set()).add(ws)
    await ws.send_json({"type": "state", "state": public_state(state)})
    await broadcast(code, state)
    async for msg in ws:
        if msg.type == web.WSMsgType.ERROR:
            break
    room_sockets.get(code, set()).discard(ws)
    socket_players.pop(ws, None)
    latest = await load_room(code)
    if latest:
        await broadcast(code, latest[1])
    return ws


async def on_startup(_: web.Application) -> None:
    connect_db()
    import sqlite3
    with closing(sqlite3.connect(DB_PATH)) as con:
        rows = con.execute("SELECT code,host_hash,state FROM rooms").fetchall()
    for code, host_hash, raw_state in rows:
        state = json.loads(raw_state)
        if state.get("spin"):
            await reconcile_spin(code, host_hash, state)


app = web.Application(client_max_size=16 * 1024)
app.add_routes(routes)
app.on_startup.append(on_startup)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")))
    args = parser.parse_args()
    web.run_app(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
