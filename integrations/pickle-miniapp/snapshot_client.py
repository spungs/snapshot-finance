"""Snapshot Finance 피클 API(/api/pickle/v1) 클라이언트.

- 의존성: 표준 라이브러리 + requests
- 모든 메서드는 서버와 같은 모양의 dict 를 돌려준다.
  성공 {"ok": True, "data": {...}} / 실패 {"ok": False, "error": {"code": "...", "message": "..."}}
  네트워크 오류·타임아웃·이상한 응답도 예외 대신 같은 실패 모양으로 바꿔서 돌려준다.
- 변경 요청(매수·매도 등)은 자동으로 다시 보내지 않는다. 시간 초과로 끝나면 서버에 이미
  반영됐을 수 있으므로, 결과 확인은 get_portfolio 로 한다 (두 번 반영 방지).
"""
import re
from urllib.parse import quote

import requests

API_PREFIX = "/api/pickle/v1"
# 피클 미니앱 요청 한도는 10초. Flask 처리 시간을 남겨 두고 서버 대기는 8초까지만.
DEFAULT_TIMEOUT = 8
SELF_ALIASES = {"", "me", "나", "내", "내꺼", "내 포트폴리오"}
_CUID = re.compile(r"^c[a-z0-9]{20,30}$")


def _error(code, message):
    return {"ok": False, "error": {"code": code, "message": message}}


def normalize_base_url(base_url):
    """'snapshot.example.com/' 같은 입력을 'https://snapshot.example.com' 으로 맞춘다. 잘못되면 None."""
    url = (base_url or "").strip().rstrip("/")
    if not url:
        return None
    if not re.match(r"^https?://", url, re.IGNORECASE):
        url = "https://" + url
    if not re.match(r"^https?://[^/\s]+(/[^\s]*)?$", url, re.IGNORECASE):
        return None
    return url


class SnapshotClient:
    def __init__(self, base_url, token, timeout=DEFAULT_TIMEOUT, session=None):
        self.base_url = normalize_base_url(base_url) or ""
        self.token = (token or "").strip()
        self.timeout = timeout
        self.session = session or requests.Session()

    # ───────────── 내부 ─────────────

    def _request(self, method, path, portfolio=None, params=None, body=None):
        if not self.base_url or not self.token:
            return _error("NOT_CONNECTED", "스냅샷 주소와 토큰을 먼저 설정해 주세요.")
        query = dict(params or {})
        if portfolio:
            query["portfolio"] = portfolio
        try:
            resp = self.session.request(
                method,
                self.base_url + API_PREFIX + path,
                params=query or None,
                json=body,
                headers={"Authorization": "Bearer " + self.token, "Accept": "application/json"},
                timeout=self.timeout,
            )
        except requests.Timeout:
            if method == "GET":
                return _error("TIMEOUT", "스냅샷 서버 응답이 늦어요. 잠시 후 다시 시도해 주세요.")
            return _error(
                "TIMEOUT",
                "스냅샷 서버 응답이 늦어요. 반영됐을 수도 있으니 포트폴리오를 다시 조회해서 확인해 주세요.",
            )
        except requests.RequestException:
            return _error("NETWORK_ERROR", "스냅샷 서버에 연결하지 못했어요. 주소와 네트워크를 확인해 주세요.")

        try:
            payload = resp.json()
        except ValueError:
            payload = None
        if isinstance(payload, dict) and isinstance(payload.get("ok"), bool):
            if payload["ok"] or isinstance(payload.get("error"), dict):
                return payload
        if resp.status_code == 404:
            return _error("NOT_FOUND", "스냅샷 피클 API를 찾을 수 없어요. 주소가 맞는지, 서버에 토큰이 설정됐는지 확인해 주세요.")
        return _error("BAD_RESPONSE", "스냅샷 서버가 예상하지 못한 응답을 보냈어요 (HTTP %d)." % resp.status_code)

    @staticmethod
    def _compact(d):
        return {k: v for k, v in d.items() if v is not None}

    # ───────────── 조회 ─────────────

    def portfolios(self):
        """다룰 수 있는 포트폴리오 목록 (나 + 위임받은 포트폴리오)."""
        return self._request("GET", "/portfolios")

    def resolve_portfolio(self, value):
        """'나'/'me'/빈값 → 내 포트폴리오(None), 포트폴리오 id 는 그대로, 이름은 목록에서 찾아 id 로.

        반환: {"ok": True, "data": {"id": <id 또는 None>}} 또는 실패 dict.
        """
        v = (value or "").strip()
        if v.lower() in SELF_ALIASES:
            return {"ok": True, "data": {"id": None}}
        if _CUID.match(v):
            return {"ok": True, "data": {"id": v}}
        listed = self.portfolios()
        if not listed["ok"]:
            return listed
        items = listed["data"]["portfolios"]
        q = v.lower()
        exact = [p for p in items if p["name"].lower() == q]
        partial = exact or [p for p in items if q in p["name"].lower()]
        if len(partial) == 1:
            p = partial[0]
            return {"ok": True, "data": {"id": None if p["isSelf"] else p["id"]}}
        names = ", ".join(p["name"] for p in items)
        if partial:
            return _error("PORTFOLIO_AMBIGUOUS", "'%s'와 맞는 포트폴리오가 여러 개예요: %s" % (v, names))
        return _error("PORTFOLIO_NOT_FOUND", "'%s' 포트폴리오를 찾지 못했어요. 가능한 포트폴리오: %s" % (v, names))

    def get_portfolio(self, portfolio=None):
        """요약(원화) + 계좌 + 예수금 + 보유 종목."""
        return self._request("GET", "/portfolio", portfolio=portfolio)

    def history(self, period="3M", portfolio=None):
        """추이: 매일 저장된 스냅샷 합계. period 는 1M/3M/6M/1Y/ALL."""
        return self._request("GET", "/history", portfolio=portfolio, params={"period": (period or "3M").upper()})

    def search_stock(self, query):
        """종목명/티커로 stockCode 후보 검색."""
        return self._request("GET", "/stocks/search", params={"q": (query or "").strip()})

    # ───────────── 변경 ─────────────

    def record_buy(self, stock_code, quantity, price, account_name=None, exchange_rate=None, portfolio=None):
        """매수: 새 종목이면 추가, 있으면 수량 증가 + 평단가 가중평균. exchange_rate 는 USD 종목만."""
        body = self._compact(
            {
                "type": "BUY",
                "stockCode": stock_code,
                "quantity": quantity,
                "price": price,
                "accountName": account_name or None,
                "exchangeRate": exchange_rate,
            }
        )
        return self._request("POST", "/trades", portfolio=portfolio, body=body)

    def record_sell(self, stock_code, quantity, price=None, account_name=None, portfolio=None):
        """매도: 평단가 유지·수량 차감, 0주면 보유에서 삭제. 보유보다 많으면 INSUFFICIENT_QUANTITY."""
        body = self._compact(
            {
                "type": "SELL",
                "stockCode": stock_code,
                "quantity": quantity,
                "price": price,
                "accountName": account_name or None,
            }
        )
        return self._request("POST", "/trades", portfolio=portfolio, body=body)

    def set_holding(self, holding_id, quantity=None, average_price=None, purchase_rate=None, portfolio=None):
        """보유 정정: 지정한 값으로 덮어쓰기."""
        body = self._compact({"quantity": quantity, "averagePrice": average_price, "purchaseRate": purchase_rate})
        return self._request("PATCH", "/holdings/" + quote(str(holding_id), safe=""), portfolio=portfolio, body=body)

    def delete_holding(self, holding_id, portfolio=None):
        return self._request("DELETE", "/holdings/" + quote(str(holding_id), safe=""), portfolio=portfolio)

    def reorder_accounts(self, account_ids, portfolio=None):
        """계좌 표시 순서 변경. account_ids 는 get_portfolio 의 accountList id 전체를 원하는 순서로."""
        return self._request("PUT", "/accounts/order", portfolio=portfolio, body={"accountIds": list(account_ids or [])})

    def set_cash(self, label, amount, portfolio=None):
        """예수금 라벨 하나의 금액(원) 설정. 없는 라벨이면 추가."""
        return self._request("PUT", "/cash", portfolio=portfolio, body={"label": label, "amount": amount})
