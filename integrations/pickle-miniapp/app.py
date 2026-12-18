"""피클이 실행하는 얇은 Flask 앱. 서버 호출은 전부 snapshot_client.py 에 있다.

무상태: 요청마다 새로 실행될 수 있으므로 전역 변수에 상태를 두지 않는다.
연결 설정(주소·토큰)은 DATA_DIR/config.json 에만 저장한다.
"""
import json
import os
import tempfile
from concurrent.futures import ThreadPoolExecutor

from flask import Flask, jsonify, request, send_from_directory

from snapshot_client import SnapshotClient, normalize_base_url

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("DATA_DIR") or os.path.join(HERE, "data")
CONFIG_NAME = "config.json"
MAX_BODY = 192 * 1024

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_BODY
app.json.ensure_ascii = False  # 한글을 \uXXXX 로 늘리지 않는다 (192KB 한도·가독성)

# 실패 코드 → 미니앱 HTTP 상태 (본문은 항상 {"ok": false, "error": {...}})
STATUS = {
    "NOT_CONNECTED": 400,
    "VALIDATION_ERROR": 400,
    "INVALID_JSON": 400,
    "ACCOUNT_REQUIRED": 400,
    "ACCOUNT_AMBIGUOUS": 400,
    "PORTFOLIO_AMBIGUOUS": 400,
    "UNAUTHORIZED": 401,
    "PORTFOLIO_FORBIDDEN": 403,
    "NOT_FOUND": 404,
    "STOCK_NOT_FOUND": 404,
    "HOLDING_NOT_FOUND": 404,
    "ACCOUNT_NOT_FOUND": 404,
    "PORTFOLIO_NOT_FOUND": 404,
    "NO_ACCOUNT": 409,
    "INSUFFICIENT_QUANTITY": 409,
    "PAYLOAD_TOO_LARGE": 413,
    "NETWORK_ERROR": 502,
    "BAD_RESPONSE": 502,
    "INTERNAL_ERROR": 502,
    "PORTFOLIO_UNAVAILABLE": 503,
    "TIMEOUT": 504,
}


# ───────────── 설정 (DATA_DIR/config.json) ─────────────


def _config_path():
    return os.path.join(DATA_DIR, CONFIG_NAME)


def load_config():
    try:
        with open(_config_path(), encoding="utf-8") as f:
            cfg = json.load(f)
        return cfg if isinstance(cfg, dict) else {}
    except (OSError, ValueError):
        return {}


def save_config(cfg):
    os.makedirs(DATA_DIR, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=DATA_DIR, prefix=".config-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False)
        os.chmod(tmp, 0o600)
        os.replace(tmp, _config_path())
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def make_client():
    cfg = load_config()
    if not cfg.get("baseUrl") or not cfg.get("token"):
        return None
    return SnapshotClient(cfg["baseUrl"], cfg["token"])


# ───────────── 응답 헬퍼 ─────────────


def fail(code, message):
    return reply({"ok": False, "error": {"code": code, "message": message}})


def reply(result):
    if result.get("ok"):
        return jsonify(result), 200
    code = (result.get("error") or {}).get("code", "")
    return jsonify(result), STATUS.get(code, 400)


def not_connected():
    return fail("NOT_CONNECTED", "먼저 미니앱 설정에서 스냅샷 주소와 토큰을 연결해 주세요.")


def body():
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def num(value):
    """에이전트가 "10", "1,000" 처럼 문자열로 보내도 숫자로. 정수면 int. 비우면 None."""
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        s = value.replace(",", "").strip()
        try:
            value = float(s)
        except ValueError:
            return value  # 서버가 VALIDATION_ERROR 로 거절하도록 그대로 전달
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def with_portfolio(client, value):
    """portfolio 값(이름·id·'나')을 서버용 id 로. 실패면 (None, 실패 응답)."""
    resolved = client.resolve_portfolio(value)
    if not resolved["ok"]:
        return None, reply(resolved)
    return resolved["data"]["id"], None


# ───────────── 화면 ─────────────


@app.errorhandler(413)
def too_large(_e):
    return fail("PAYLOAD_TOO_LARGE", "요청 본문은 192KB 이하여야 해요.")


@app.get("/")
def index():
    return send_from_directory(HERE, "index.html")


# ───────────── 연결 ─────────────


@app.get("/api/load")
def load():
    """화면 첫 로딩: 연결 여부 + 포트폴리오 목록 + 선택한 포트폴리오. 두 조회는 병렬로."""
    client = make_client()
    if client is None:
        return jsonify({"ok": True, "data": {"connected": False}})
    target, err = with_portfolio(client, request.args.get("portfolio", ""))
    if err:
        return err
    with ThreadPoolExecutor(max_workers=2) as pool:
        listed = pool.submit(client.portfolios)
        current = pool.submit(client.get_portfolio, target)
        listed, current = listed.result(), current.result()
    if not listed["ok"]:
        return reply(listed)
    if not current["ok"]:
        return reply(current)
    return jsonify(
        {
            "ok": True,
            "data": {
                "connected": True,
                "baseUrl": load_config().get("baseUrl"),
                "portfolios": listed["data"]["portfolios"],
                "portfolio": current["data"],
            },
        }
    )


@app.post("/api/setup")
def setup():
    data = body()
    base_url = normalize_base_url(data.get("baseUrl"))
    token = (data.get("token") or "").strip()
    if not base_url or not token:
        return fail("VALIDATION_ERROR", "스냅샷 주소와 토큰을 모두 넣어 주세요.")
    check = SnapshotClient(base_url, token).portfolios()
    if not check["ok"]:
        return reply(check)
    save_config({"baseUrl": base_url, "token": token})
    return jsonify({"ok": True, "data": {"connected": True, "baseUrl": base_url}})


@app.post("/api/disconnect")
def disconnect():
    try:
        os.remove(_config_path())
    except FileNotFoundError:
        pass
    return jsonify({"ok": True, "data": {"connected": False}})


@app.get("/api/status")
def status():
    cfg = load_config()
    return jsonify({"ok": True, "data": {"connected": bool(cfg.get("baseUrl") and cfg.get("token")), "baseUrl": cfg.get("baseUrl")}})


# ───────────── 조회 ─────────────


@app.get("/api/portfolios")
def portfolios():
    client = make_client()
    if client is None:
        return not_connected()
    return reply(client.portfolios())


@app.get("/api/get_portfolio")
def get_portfolio():
    client = make_client()
    if client is None:
        return not_connected()
    target, err = with_portfolio(client, request.args.get("portfolio", ""))
    if err:
        return err
    return reply(client.get_portfolio(target))


@app.get("/api/history")
def history():
    client = make_client()
    if client is None:
        return not_connected()
    target, err = with_portfolio(client, request.args.get("portfolio", ""))
    if err:
        return err
    return reply(client.history(request.args.get("period", "3M"), portfolio=target))


@app.get("/api/search_stock")
def search_stock():
    client = make_client()
    if client is None:
        return not_connected()
    return reply(client.search_stock(request.args.get("q", "")))


# ───────────── 변경 ─────────────


@app.post("/api/record_buy")
def record_buy():
    client = make_client()
    if client is None:
        return not_connected()
    data = body()
    target, err = with_portfolio(client, data.get("portfolio"))
    if err:
        return err
    return reply(
        client.record_buy(
            data.get("stockCode"),
            num(data.get("quantity")),
            num(data.get("price")),
            account_name=data.get("accountName"),
            exchange_rate=num(data.get("exchangeRate")),
            portfolio=target,
        )
    )


@app.post("/api/record_sell")
def record_sell():
    client = make_client()
    if client is None:
        return not_connected()
    data = body()
    target, err = with_portfolio(client, data.get("portfolio"))
    if err:
        return err
    return reply(
        client.record_sell(
            data.get("stockCode"),
            num(data.get("quantity")),
            price=num(data.get("price")),
            account_name=data.get("accountName"),
            portfolio=target,
        )
    )


@app.post("/api/set_holding")
def set_holding():
    client = make_client()
    if client is None:
        return not_connected()
    data = body()
    if not data.get("holdingId"):
        return fail("VALIDATION_ERROR", "holdingId 가 필요해요. get_portfolio 로 확인해 주세요.")
    target, err = with_portfolio(client, data.get("portfolio"))
    if err:
        return err
    return reply(
        client.set_holding(
            data["holdingId"],
            quantity=num(data.get("quantity")),
            average_price=num(data.get("averagePrice")),
            purchase_rate=num(data.get("purchaseRate")),
            portfolio=target,
        )
    )


@app.post("/api/delete_holding")
def delete_holding():
    client = make_client()
    if client is None:
        return not_connected()
    data = body()
    if not data.get("holdingId"):
        return fail("VALIDATION_ERROR", "holdingId 가 필요해요. get_portfolio 로 확인해 주세요.")
    target, err = with_portfolio(client, data.get("portfolio"))
    if err:
        return err
    return reply(client.delete_holding(data["holdingId"], portfolio=target))


@app.post("/api/set_cash")
def set_cash():
    client = make_client()
    if client is None:
        return not_connected()
    data = body()
    target, err = with_portfolio(client, data.get("portfolio"))
    if err:
        return err
    return reply(client.set_cash(data.get("label"), num(data.get("amount")), portfolio=target))


@app.post("/api/reorder_accounts")
def reorder_accounts():
    client = make_client()
    if client is None:
        return not_connected()
    data = body()
    ids = data.get("accountIds")
    if not isinstance(ids, list) or not ids:
        return fail("VALIDATION_ERROR", "accountIds 에 계좌 id 전체를 원하는 순서로 넣어 주세요. get_portfolio 의 accountList 로 확인할 수 있어요.")
    target, err = with_portfolio(client, data.get("portfolio"))
    if err:
        return err
    return reply(client.reorder_accounts(ids, portfolio=target))


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.environ.get("PORT", "5000")))
