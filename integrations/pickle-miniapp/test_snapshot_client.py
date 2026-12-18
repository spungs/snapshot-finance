"""snapshot_client / app 테스트 — 네트워크 없이 가짜 세션으로 실행.

실행: python3 -m unittest -v
"""
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

import requests

from snapshot_client import API_PREFIX, SnapshotClient, normalize_base_url

BASE = "https://snapshot.example.com"
TOKEN = "t" * 48
ME = "cmj2m7gp3000029t9lvyybbyq"
GF = "cmonw9a5u000004jxmq5ta61z"
PORTFOLIOS = {
    "ok": True,
    "data": {
        "portfolios": [
            {"id": ME, "name": "spungs", "isSelf": True},
            {"id": GF, "name": "고성희", "isSelf": False},
        ]
    },
}


class FakeResponse:
    def __init__(self, status, payload=None, text=None):
        self.status_code = status
        self._payload = payload
        self._text = text

    def json(self):
        if self._payload is None:
            raise ValueError("not json")
        return self._payload


class FakeSession:
    """request() 호출을 기록하고, 큐에 넣은 응답(또는 예외)을 차례로 돌려준다."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.calls = []

    def request(self, method, url, **kw):
        self.calls.append({"method": method, "url": url, **kw})
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


def client_with(*responses):
    session = FakeSession(*responses)
    return SnapshotClient(BASE, TOKEN, session=session), session


class NormalizeBaseUrlTest(unittest.TestCase):
    def test_adds_https_and_strips_slash(self):
        self.assertEqual(normalize_base_url("snapshot.example.com/"), BASE)
        self.assertEqual(normalize_base_url(" http://localhost:3000 "), "http://localhost:3000")

    def test_rejects_empty_or_garbage(self):
        self.assertIsNone(normalize_base_url(""))
        self.assertIsNone(normalize_base_url("   "))
        self.assertIsNone(normalize_base_url("https://bad host"))


class RequestTest(unittest.TestCase):
    def test_sends_bearer_token_timeout_and_prefix(self):
        c, s = client_with(FakeResponse(200, PORTFOLIOS))
        self.assertEqual(c.portfolios(), PORTFOLIOS)
        call = s.calls[0]
        self.assertEqual(call["method"], "GET")
        self.assertEqual(call["url"], BASE + API_PREFIX + "/portfolios")
        self.assertEqual(call["headers"]["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(call["timeout"], 8)
        self.assertIsNone(call["params"])

    def test_not_connected_without_token(self):
        c = SnapshotClient(BASE, "", session=FakeSession())
        r = c.portfolios()
        self.assertFalse(r["ok"])
        self.assertEqual(r["error"]["code"], "NOT_CONNECTED")

    def test_passes_server_error_through(self):
        err = {"ok": False, "error": {"code": "INSUFFICIENT_QUANTITY", "message": "보유 수량(4주)보다 많이 줄일 수 없습니다."}}
        c, _ = client_with(FakeResponse(409, err))
        self.assertEqual(c.record_sell("005930", 5), err)

    def test_unauthorized_is_passed_through(self):
        err = {"ok": False, "error": {"code": "UNAUTHORIZED", "message": "API 토큰이 없거나 올바르지 않습니다."}}
        c, _ = client_with(FakeResponse(401, err))
        self.assertEqual(c.portfolios()["error"]["code"], "UNAUTHORIZED")

    def test_get_timeout_message(self):
        c, _ = client_with(requests.Timeout())
        r = c.get_portfolio()
        self.assertEqual(r["error"]["code"], "TIMEOUT")
        self.assertNotIn("반영", r["error"]["message"])

    def test_write_timeout_warns_it_may_have_applied_and_does_not_retry(self):
        c, s = client_with(requests.Timeout())
        r = c.record_buy("005930", 1, 1000, account_name="잡동사니")
        self.assertEqual(r["error"]["code"], "TIMEOUT")
        self.assertIn("반영됐을 수도", r["error"]["message"])
        self.assertEqual(len(s.calls), 1)

    def test_network_error(self):
        c, _ = client_with(requests.ConnectionError())
        self.assertEqual(c.portfolios()["error"]["code"], "NETWORK_ERROR")

    def test_non_json_404(self):
        c, _ = client_with(FakeResponse(404, None))
        self.assertEqual(c.portfolios()["error"]["code"], "NOT_FOUND")

    def test_non_json_500(self):
        c, _ = client_with(FakeResponse(500, None))
        r = c.portfolios()
        self.assertEqual(r["error"]["code"], "BAD_RESPONSE")
        self.assertIn("500", r["error"]["message"])

    def test_json_without_envelope_is_bad_response(self):
        c, _ = client_with(FakeResponse(200, {"hello": "world"}))
        self.assertEqual(c.portfolios()["error"]["code"], "BAD_RESPONSE")


class EndpointTest(unittest.TestCase):
    def test_get_portfolio_with_portfolio_param(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {}}))
        c.get_portfolio(GF)
        self.assertEqual(s.calls[0]["url"], BASE + API_PREFIX + "/portfolio")
        self.assertEqual(s.calls[0]["params"], {"portfolio": GF})

    def test_search_stock(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {"stocks": []}}))
        c.search_stock("  삼성전자 ")
        self.assertEqual(s.calls[0]["url"], BASE + API_PREFIX + "/stocks/search")
        self.assertEqual(s.calls[0]["params"], {"q": "삼성전자"})

    def test_record_buy_body_drops_empty_optionals(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {}}))
        c.record_buy("005930", 2, 100000, account_name="")
        call = s.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["url"], BASE + API_PREFIX + "/trades")
        self.assertEqual(call["json"], {"type": "BUY", "stockCode": "005930", "quantity": 2, "price": 100000})

    def test_record_buy_usd_with_rate_and_portfolio(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {}}))
        c.record_buy("TSLA", 1, 300.5, account_name="장기 투자", exchange_rate=1400, portfolio=GF)
        call = s.calls[0]
        self.assertEqual(
            call["json"],
            {"type": "BUY", "stockCode": "TSLA", "quantity": 1, "price": 300.5, "accountName": "장기 투자", "exchangeRate": 1400},
        )
        self.assertEqual(call["params"], {"portfolio": GF})

    def test_record_sell_without_price(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {}}))
        c.record_sell("GOOGL", 1, account_name="마통")
        self.assertEqual(s.calls[0]["json"], {"type": "SELL", "stockCode": "GOOGL", "quantity": 1, "accountName": "마통"})

    def test_set_holding_patch_and_quotes_id(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {}}))
        c.set_holding("abc/../x", average_price=105000)
        call = s.calls[0]
        self.assertEqual(call["method"], "PATCH")
        self.assertEqual(call["url"], BASE + API_PREFIX + "/holdings/abc%2F..%2Fx")
        self.assertEqual(call["json"], {"averagePrice": 105000})

    def test_delete_holding(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {}}))
        c.delete_holding("h1", portfolio=GF)
        self.assertEqual(s.calls[0]["method"], "DELETE")
        self.assertEqual(s.calls[0]["url"], BASE + API_PREFIX + "/holdings/h1")
        self.assertIsNone(s.calls[0]["json"])

    def test_set_cash(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {}}))
        c.set_cash("토스증권", 50000)
        self.assertEqual(s.calls[0]["method"], "PUT")
        self.assertEqual(s.calls[0]["json"], {"label": "토스증권", "amount": 50000})

    def test_history(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {"points": []}}))
        c.history("1y", portfolio=GF)
        self.assertEqual(s.calls[0]["method"], "GET")
        self.assertEqual(s.calls[0]["url"], BASE + API_PREFIX + "/history")
        self.assertEqual(s.calls[0]["params"], {"period": "1Y", "portfolio": GF})

    def test_reorder_accounts(self):
        c, s = client_with(FakeResponse(200, {"ok": True, "data": {}}))
        c.reorder_accounts(("a2", "a1"), portfolio=GF)
        self.assertEqual(s.calls[0]["method"], "PUT")
        self.assertEqual(s.calls[0]["url"], BASE + API_PREFIX + "/accounts/order")
        self.assertEqual(s.calls[0]["json"], {"accountIds": ["a2", "a1"]})
        self.assertEqual(s.calls[0]["params"], {"portfolio": GF})


class ResolvePortfolioTest(unittest.TestCase):
    def test_self_aliases_need_no_request(self):
        c, s = client_with()
        for v in (None, "", "나", "me", " 내 포트폴리오 "):
            self.assertEqual(c.resolve_portfolio(v), {"ok": True, "data": {"id": None}})
        self.assertEqual(s.calls, [])

    def test_id_passes_through_without_request(self):
        c, s = client_with()
        self.assertEqual(c.resolve_portfolio(GF)["data"]["id"], GF)
        self.assertEqual(s.calls, [])

    def test_name_partial_match(self):
        c, _ = client_with(FakeResponse(200, PORTFOLIOS))
        self.assertEqual(c.resolve_portfolio("성희")["data"]["id"], GF)

    def test_own_name_resolves_to_self(self):
        c, _ = client_with(FakeResponse(200, PORTFOLIOS))
        self.assertIsNone(c.resolve_portfolio("spungs")["data"]["id"])

    def test_unknown_name(self):
        c, _ = client_with(FakeResponse(200, PORTFOLIOS))
        r = c.resolve_portfolio("철수")
        self.assertEqual(r["error"]["code"], "PORTFOLIO_NOT_FOUND")
        self.assertIn("고성희", r["error"]["message"])


try:
    import flask  # noqa: F401

    HAS_FLASK = True
except ImportError:
    HAS_FLASK = False


@unittest.skipUnless(HAS_FLASK, "Flask 가 설치된 환경에서만 실행")
class AppTest(unittest.TestCase):
    def setUp(self):
        import app as app_module

        self.app_module = app_module
        self.tmp = tempfile.mkdtemp()
        self.data_dir_patch = mock.patch.object(app_module, "DATA_DIR", self.tmp)
        self.data_dir_patch.start()
        self.http = app_module.app.test_client()

    def tearDown(self):
        self.data_dir_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def connect(self):
        self.app_module.save_config({"baseUrl": BASE, "token": TOKEN})

    def fake_session(self, *responses):
        session = FakeSession(*responses)
        patcher = mock.patch("snapshot_client.requests.Session", return_value=session)
        patcher.start()
        self.addCleanup(patcher.stop)
        return session

    def test_load_when_not_connected(self):
        r = self.http.get("/api/load")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json(), {"ok": True, "data": {"connected": False}})

    def test_actions_require_connection(self):
        r = self.http.post("/api/record_buy", json={"stockCode": "005930", "quantity": 1, "price": 1})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.get_json()["error"]["code"], "NOT_CONNECTED")

    def test_setup_verifies_then_saves_without_echoing_token(self):
        self.fake_session(FakeResponse(200, PORTFOLIOS))
        r = self.http.post("/api/setup", json={"baseUrl": "snapshot.example.com/", "token": TOKEN})
        self.assertEqual(r.status_code, 200)
        self.assertNotIn(TOKEN, r.get_data(as_text=True))
        with open(os.path.join(self.tmp, "config.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f), {"baseUrl": BASE, "token": TOKEN})
        self.assertEqual(oct(os.stat(os.path.join(self.tmp, "config.json")).st_mode & 0o777), "0o600")

    def test_setup_rejected_token_is_not_saved(self):
        self.fake_session(FakeResponse(401, {"ok": False, "error": {"code": "UNAUTHORIZED", "message": "x"}}))
        r = self.http.post("/api/setup", json={"baseUrl": BASE, "token": "wrong"})
        self.assertEqual(r.status_code, 401)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "config.json")))

    def test_load_connected_returns_portfolios_and_current(self):
        self.connect()
        current = {"ok": True, "data": {"portfolio": {"id": ME}, "holdings": []}}

        def respond(method, url, **kw):
            return FakeResponse(200, PORTFOLIOS if url.endswith("/portfolios") else current)

        session = FakeSession()
        session.request = respond
        with mock.patch("snapshot_client.requests.Session", return_value=session):
            r = self.http.get("/api/load")
        data = r.get_json()["data"]
        self.assertTrue(data["connected"])
        self.assertEqual(len(data["portfolios"]), 2)
        self.assertEqual(data["portfolio"], current["data"])
        self.assertNotIn(TOKEN, r.get_data(as_text=True))

    def test_record_buy_coerces_strings_and_resolves_portfolio_name(self):
        self.connect()
        s = self.fake_session(FakeResponse(200, PORTFOLIOS), FakeResponse(200, {"ok": True, "data": {"holdingId": "h"}}))
        r = self.http.post(
            "/api/record_buy",
            json={"stockCode": "005930", "quantity": "10", "price": "1,000", "portfolio": "고성희"},
        )
        self.assertEqual(r.status_code, 200)
        buy = s.calls[1]
        self.assertEqual(buy["json"], {"type": "BUY", "stockCode": "005930", "quantity": 10, "price": 1000})
        self.assertEqual(buy["params"], {"portfolio": GF})

    def test_server_error_status_is_mapped(self):
        self.connect()
        err = {"ok": False, "error": {"code": "INSUFFICIENT_QUANTITY", "message": "보유 수량(4주)보다 많이 줄일 수 없습니다."}}
        self.fake_session(FakeResponse(409, err))
        r = self.http.post("/api/record_sell", json={"stockCode": "005930", "quantity": 5})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(r.get_json(), err)

    def test_set_holding_requires_id(self):
        self.connect()
        r = self.http.post("/api/set_holding", json={"quantity": 3})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.get_json()["error"]["code"], "VALIDATION_ERROR")

    def test_unknown_portfolio_name(self):
        self.connect()
        self.fake_session(FakeResponse(200, PORTFOLIOS))
        r = self.http.post("/api/set_cash", json={"label": "토스", "amount": 1, "portfolio": "철수"})
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.get_json()["error"]["code"], "PORTFOLIO_NOT_FOUND")

    def test_reorder_accounts_requires_list(self):
        self.connect()
        r = self.http.post("/api/reorder_accounts", json={"accountIds": "a1"})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.get_json()["error"]["code"], "VALIDATION_ERROR")

    def test_reorder_accounts_passes_ids(self):
        self.connect()
        s = self.fake_session(FakeResponse(200, {"ok": True, "data": {"accounts": []}}))
        r = self.http.post("/api/reorder_accounts", json={"accountIds": ["a2", "a1"]})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(s.calls[0]["json"], {"accountIds": ["a2", "a1"]})

    def test_disconnect_removes_config(self):
        self.connect()
        r = self.http.post("/api/disconnect")
        self.assertEqual(r.get_json()["data"], {"connected": False})
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "config.json")))

    def test_body_over_192kb_is_rejected(self):
        self.connect()
        r = self.http.post("/api/set_cash", data="x" * (200 * 1024), content_type="application/json")
        self.assertEqual(r.status_code, 413)
        self.assertEqual(r.get_json()["error"]["code"], "PAYLOAD_TOO_LARGE")


if __name__ == "__main__":
    unittest.main()
