import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

import app as game


class GameApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        game.DATA_DIR = Path(self.temp.name)
        game.DB_PATH = Path(self.temp.name) / "test.sqlite3"
        game.room_sockets.clear()
        game.socket_players.clear()
        game.room_locks.clear()
        game.spin_tasks.clear()
        test_app = web.Application(client_max_size=16 * 1024)
        test_app.add_routes(game.routes)
        test_app.on_startup.append(game.on_startup)
        self.client = TestClient(TestServer(test_app))
        await self.client.start_server()
        created = await self.client.post("/api/rooms", json={})
        self.assertEqual(created.status, 200)
        self.room = await created.json()
        self.code = self.room["code"]
        self.assertRegex(self.code, r"^\d{4}$")
        self.token = self.room["host_token"]
        self.host_headers = {"Authorization": f"Bearer {self.token}"}
        self.websockets = []

    async def asyncTearDown(self):
        for task in list(game.spin_tasks.values()):
            task.cancel()
        if game.spin_tasks:
            await asyncio.gather(*list(game.spin_tasks.values()), return_exceptions=True)
        for websocket in self.websockets:
            await websocket.close()
        await self.client.close()
        self.temp.cleanup()

    async def create_player(self, name):
        response = await self.client.post(
            f"/api/rooms/{self.code}/join", json={"name": name}
        )
        self.assertEqual(response.status, 200, await response.text())
        return await response.json()

    async def host(self, action, **extra):
        return await self.client.post(
            f"/api/rooms/{self.code}/host",
            json={"action": action, **extra},
            headers=self.host_headers,
        )

    async def receive_until(self, websocket, predicate):
        while True:
            message = await websocket.receive_json(timeout=2)
            if predicate(message["state"]):
                return message["state"]

    async def test_creation_lobby_and_join_order_are_persisted(self):
        self.assertEqual(self.room["state"]["status"], "lobby")
        self.assertEqual(len(self.room["state"]["sectors"]), 21)
        self.assertNotIn("ПРИЗ", self.room["state"]["sectors"])
        sectors = self.room["state"]["sectors"]
        distance = abs(sectors.index("БАНКРОТ") - sectors.index("+"))
        self.assertNotIn(distance, {1, len(sectors) - 1})
        anna = await self.create_player("Анна")
        maxim = await self.create_player("Максим")
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual([p["name"] for p in state["players"]], ["Анна", "Максим"])
        self.assertEqual(state["queue"], [anna["player_id"], maxim["player_id"]])
        self.assertEqual([p["score"] for p in state["players"]], [0, 0])
        self.assertTrue(all("token_hash" not in p for p in state["players"]))
        rejoined = await self.client.post(
            f"/api/rooms/{self.code}/join",
            json={"name": "Анна", "player_token": anna["player_token"]},
        )
        self.assertEqual((await rejoined.json())["player_id"], anna["player_id"])

    async def test_host_controls_require_secret_and_update_shared_state(self):
        player = await self.create_player("Ольга")
        denied = await self.client.post(
            f"/api/rooms/{self.code}/host", json={"action": "start"}
        )
        self.assertEqual(denied.status, 403)
        started = await self.host("start")
        self.assertEqual(started.status, 200)
        denied_score = await self.host(
            "set_score", player_id=player["player_id"], amount=900
        )
        self.assertEqual(denied_score.status, 200)
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual(state["players"][0]["score"], 900)
        self.assertEqual(state["current_player_id"], player["player_id"])

    async def test_only_current_player_can_spin_and_score_is_server_awarded(self):
        anna = await self.create_player("Анна")
        maxim = await self.create_player("Максим")
        await self.host("start")
        game.SPIN_MS = 500
        wrong_turn = await self.client.post(
            f"/api/rooms/{self.code}/spin", json={"player_token": maxim["player_token"]}
        )
        self.assertEqual(wrong_turn.status, 403)
        public_id_impersonation = await self.client.post(
            f"/api/rooms/{self.code}/spin", json={"player_id": anna["player_id"]}
        )
        self.assertEqual(public_id_impersonation.status, 403)
        with patch.object(game.secrets, "randbelow", return_value=0):
            attempts = await asyncio.gather(*[
                self.client.post(
                    f"/api/rooms/{self.code}/spin", json={"player_token": anna["player_token"]}
                )
                for _ in range(2)
            ])
        self.assertEqual(sorted(response.status for response in attempts), [200, 409])
        blocked_admin_change = await self.host(
            "add_points", player_id=anna["player_id"], amount=100
        )
        self.assertEqual(blocked_admin_change.status, 409)
        await asyncio.sleep(.55)
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertIsNone(state["spin"])
        self.assertEqual(state["current_player_id"], anna["player_id"])
        self.assertEqual(state["pending_answer"]["sector"], 100)
        self.assertEqual(state["players"][0]["score"], 0)
        self.assertEqual(len(state["history"]), 0)
        accepted = await self.host("answer", correct=True)
        self.assertEqual(accepted.status, 200)
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual(state["players"][0]["score"], 100)
        self.assertEqual(state["current_player_id"], anna["player_id"])
        self.assertIsNone(state["pending_answer"])

        with patch.object(game.secrets, "randbelow", return_value=0):
            again = await self.client.post(
                f"/api/rooms/{self.code}/spin", json={"player_token": anna["player_token"]}
            )
        self.assertEqual(again.status, 200)
        await asyncio.sleep(.55)
        rejected = await self.host("answer", correct=False)
        self.assertEqual(rejected.status, 200)
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual(state["players"][0]["score"], 100)
        self.assertEqual(state["current_player_id"], maxim["player_id"])
        self.assertEqual(state["last_result"]["delta"], 0)
        self.assertFalse(state["last_result"]["correct"])
        self.assertEqual(len(state["history"]), 2)
        game.SPIN_MS = 6200

    async def test_bankrupt_resets_score_and_passes_turn_without_answer_prompt(self):
        anna = await self.create_player("Анна")
        maxim = await self.create_player("Максим")
        await self.host("set_score", player_id=anna["player_id"], amount=1250)
        await self.host("start")
        game.SPIN_MS = 20
        with patch.object(game.secrets, "randbelow", return_value=game.SECTORS.index("БАНКРОТ")):
            response = await self.client.post(
                f"/api/rooms/{self.code}/spin",
                json={"player_token": anna["player_token"]},
            )
        self.assertEqual(response.status, 200)
        await asyncio.sleep(.05)
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertIsNone(state["pending_answer"])
        self.assertEqual(state["players"][0]["score"], 0)
        self.assertEqual(state["current_player_id"], maxim["player_id"])
        self.assertEqual(state["last_result"]["sector"], "БАНКРОТ")
        self.assertEqual(state["last_result"]["delta"], -1250)
        game.SPIN_MS = 6200

    async def test_websocket_broadcasts_join_and_game_state(self):
        first = await self.create_player("Пётр")
        player_ws = await self.client.ws_connect(
            f"/ws/{self.code}"
        )
        self.websockets.append(player_ws)
        await player_ws.send_json({"role": "player", "player_token": first["player_token"]})
        self.assertEqual((await player_ws.receive_json())["state"]["players"][0]["name"], "Пётр")
        host_ws = await self.client.ws_connect(
            f"/ws/{self.code}"
        )
        self.websockets.append(host_ws)
        await host_ws.send_json({"role": "host", "token": self.token})
        await host_ws.receive_json()
        second = await self.create_player("Саша")
        player_update = await self.receive_until(
            player_ws, lambda current: len(current["players"]) == 2
        )
        host_update = await self.receive_until(
            host_ws, lambda current: len(current["players"]) == 2
        )
        self.assertEqual(len(player_update["players"]), 2)
        self.assertEqual(len(host_update["players"]), 2)
        started = await self.host("start")
        self.assertEqual(started.status, 200)
        self.assertEqual((await self.receive_until(player_ws, lambda current: current["status"] == "playing"))["status"], "playing")
        self.assertEqual((await self.receive_until(host_ws, lambda current: current["status"] == "playing"))["status"], "playing")
        theme_update = await self.host("set_theme", theme="new-year")
        self.assertEqual(theme_update.status, 200)
        player_theme = await self.receive_until(player_ws, lambda current: current["theme"] == "new-year")
        host_theme = await self.receive_until(host_ws, lambda current: current["theme"] == "new-year")
        self.assertEqual(player_theme["theme"], "new-year")
        self.assertEqual(host_theme["theme"], "new-year")
        self.assertNotEqual(first["player_id"], second["player_id"])

    async def test_host_can_change_queue_manage_scores_and_start_new_game(self):
        anna = await self.create_player("Анна")
        maxim = await self.create_player("Максим")
        await self.host("start")
        reordered = await self.host(
            "reorder", order=[maxim["player_id"], anna["player_id"]]
        )
        self.assertEqual(reordered.status, 200)
        await self.host("add_points", player_id=maxim["player_id"], amount=1200)
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual(state["current_player_id"], anna["player_id"])
        self.assertEqual(next(p["score"] for p in state["players"] if p["id"] == maxim["player_id"]), 1200)
        await self.host("new_game")
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual(state["status"], "lobby")
        self.assertTrue(all(player["score"] == 0 for player in state["players"]))

    async def test_three_rounds_keep_scores_and_announce_all_ties(self):
        anna = await self.create_player("Анна")
        maxim = await self.create_player("Максим")
        await self.host("set_score", player_id=anna["player_id"], amount=1800)
        await self.host("set_score", player_id=maxim["player_id"], amount=1800)
        await self.host("start")
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual(state["round_number"], 1)

        for expected_round in (2, 3):
            advanced = await self.host("next_round")
            self.assertEqual(advanced.status, 200, await advanced.text())
            state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
            self.assertEqual(state["status"], "playing")
            self.assertEqual(state["round_number"], expected_round)
            self.assertEqual([p["score"] for p in state["players"]], [1800, 1800])

        ended = await self.host("next_round")
        self.assertEqual(ended.status, 200, await ended.text())
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual(state["status"], "ended")
        self.assertEqual(state["round_number"], 3)
        self.assertEqual([winner["name"] for winner in state["winners"]], ["Анна", "Максим"])
        await self.host("new_game")
        state = await (await self.client.get(f"/api/rooms/{self.code}/state")).json()
        self.assertEqual(state["status"], "lobby")
        self.assertEqual(state["round_number"], 1)
        self.assertEqual(state["winners"], [])

    async def test_invalid_names_and_duplicate_names_are_rejected(self):
        blank = await self.client.post(
            f"/api/rooms/{self.code}/join", json={"name": "  "}
        )
        self.assertEqual(blank.status, 400)
        await self.create_player("Лена")
        duplicate = await self.client.post(
            f"/api/rooms/{self.code}/join", json={"name": " лена "}
        )
        self.assertEqual(duplicate.status, 409)

    async def test_assigned_sound_files_are_available(self):
        for filename in [
            "pole_letter_correct.mp3", "pole_letter_wrong.mp3",
            "winner-of-tour.mp3", "baraban_1995_hq.mp3",
        ]:
            response = await self.client.get(f"/static/sounds/{filename}")
            self.assertEqual(response.status, 200, filename)
            self.assertTrue(response.headers.get("Content-Type", "").startswith("audio/"))
            await response.read()

    async def test_bankrupt_plus_and_numeric_scoring_rules(self):
        state = game.empty_state("TEST1")
        player = {"id": "p1", "name": "Ира", "score": 2750}
        other = {"id": "p2", "name": "Лев", "score": 840}
        state["players"] = [player, other]
        state["queue"] = ["p1", "p2"]
        state["status"] = "playing"

        for sector, expected_score, expected_delta in [
            ("БАНКРОТ", 0, -2750),
            ("+", 500, 500),
            (350, 850, 350),
        ]:
            player["score"] = 2750 if sector == "БАНКРОТ" else expected_score - expected_delta
            state["pending_answer"] = {
                "id": f"spin-{sector}", "player_id": "p1", "player_name": "Ира",
                "sector": sector, "score_before": player["score"],
            }
            result = game.resolve_answer(state, True)
            self.assertEqual(player["score"], expected_score)
            self.assertEqual(result["delta"], expected_delta)
            self.assertEqual(other["score"], 840)
            self.assertEqual(state["turn_index"], 0)
            self.assertEqual(result["chests_awarded"], 3 if sector == 350 else 0)

        fourth_correct = {
            "id": "spin-fourth", "player_id": "p1", "player_name": "Ира",
            "sector": 100, "score_before": player["score"],
        }
        state["pending_answer"] = fourth_correct
        self.assertEqual(game.resolve_answer(state, True)["chests_awarded"], 0)
        state["pending_answer"] = {
            "id": "spin-fifth", "player_id": "p1", "player_name": "Ира",
            "sector": 100, "score_before": player["score"],
        }
        self.assertEqual(game.resolve_answer(state, True)["chests_awarded"], 0)
        state["pending_answer"] = {
            "id": "spin-sixth", "player_id": "p1", "player_name": "Ира",
            "sector": 100, "score_before": player["score"],
        }
        self.assertEqual(game.resolve_answer(state, True)["chests_awarded"], 3)

        state["pending_answer"] = {
            "id": "spin-wrong", "player_id": "p1", "player_name": "Ира",
            "sector": 1000, "score_before": player["score"],
        }
        incorrect = game.resolve_answer(state, False)
        self.assertEqual(player["score"], 1150)
        self.assertEqual(incorrect["delta"], 0)
        self.assertEqual(state["turn_index"], 1)

        state["pending_answer"] = {
            "id": "spin-bankrupt-wrong", "player_id": "p1", "player_name": "Ира",
            "sector": "БАНКРОТ", "score_before": player["score"],
        }
        bankrupt_wrong = game.resolve_answer(state, False)
        self.assertEqual(player["score"], 1150)
        self.assertEqual(bankrupt_wrong["delta"], 0)


if __name__ == "__main__":
    unittest.main()
