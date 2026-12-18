# 피클 미니앱: 스냅샷 포트폴리오

피클에서 스냅샷 포트폴리오(내 포트폴리오 + 위임받은 포트폴리오)를 조회하고, 종목 추가·줄이기·정정·삭제, 예수금 설정, 계좌 순서 변경을 하는 미니앱입니다. 실제 주문은 하지 않고 **기록만** 바꿉니다.

| 파일 | 내용 |
|---|---|
| `snapshot_client.py` | 스냅샷 피클 API 클라이언트 (`requests`) |
| `app.py` | 피클이 실행하는 얇은 Flask 앱 (`/api/...`) |
| `index.html` | 화면 (단일 파일, 외부 리소스 없음) |
| `test_snapshot_client.py` | 테스트 — `python3 -m unittest -v` |

## 1. 서버 설정 (snapshot-finance, Vercel)

환경변수 두 개를 넣고 재배포하면 `/api/pickle/v1/*` 가 열립니다. 둘 중 하나라도 없으면 모든 엔드포인트가 404입니다.

| 변수 | 값 |
|---|---|
| `PICKLE_API_TOKEN` | 32자 이상 임의 문자열. 예: `openssl rand -hex 32` |
| `PICKLE_OWNER_EMAIL` | 토큰 주인 계정 이메일 (이 계정과, 이 계정이 위임받은 포트폴리오만 다룸) |

- 토큰은 Vercel에 **Sensitive** 로 넣는 것을 권장합니다.
- 토큰을 바꾸려면 Vercel 값을 바꾸고 재배포한 뒤, 미니앱에서 다시 연결합니다.
- 위임 포트폴리오는 기존 `PortfolioAccess` 행을 그대로 씁니다 (`scripts/grant-portfolio-access.ts`).

## 2. 미니앱 설치

피클에게 이렇게 요청하세요.

> 이 폴더의 `index.html`로 미니앱을 만들어 줘. `mini-app create <폴더>/index.html --icon 📈 --received` 를 실행해 줘.

미니앱을 신뢰하는지 묻는 확인이 나오면 신뢰한다고 답하세요. (Flask가 설치된 환경에서 `app.py`가 실행됩니다.)

## 3. 연결

1. 미니앱 첫 화면에 스냅샷 주소(`https://snapshot-finance.vercel.app`)와 `PICKLE_API_TOKEN` 값을 넣고 **연결**을 누릅니다.
2. 서버에서 토큰을 확인한 뒤에만 `data/config.json`(권한 600)에 저장합니다. 토큰은 화면·응답·로그에 다시 나오지 않습니다.
3. 연결 해제는 화면의 **설정 → 연결 해제**에서 합니다.

---

## 4. 에이전트 안내문

아래 블록을 복사해서 피클에게 주세요.

```text
너는 스냅샷 포트폴리오 미니앱을 쓴다. 실제 주문이 아니라 기록만 바꾼다.
모든 응답은 {"ok": true, "data": ...} 또는 {"ok": false, "error": {"code", "message"}} 이다.
실패하면 error.message 를 그대로 사용자에게 전하고, 지어내지 않는다.

포트폴리오 고르기
- 모든 호출에 portfolio 를 넣을 수 있다. 비우거나 "나"면 내 포트폴리오, 위임받은 포트폴리오는 이름(예: "고성희") 또는 id.
- "여자친구 포트폴리오"처럼 사람을 가리키면 GET /api/portfolios 로 목록을 보고 맞는 이름을 넣는다. 애매하면 사용자에게 묻는다.
- 변경 결과의 portfolioId 가 의도한 포트폴리오인지 확인한다.

조회
- GET /api/get_portfolio?portfolio=… : 요약(원화), accounts(이름, 표시 순서대로), accountList([{id, name}]), cashAccounts, holdings.
  holdings 의 averagePrice·currentPrice·currentValue·profit 은 종목 통화(currency) 기준(USD 종목은 달러), summary 는 원화.
  currentPrice 가 0 이면 시세를 아직 못 받은 것이다. 손익을 말하지 않는다.

종목 추가 (BUY) — POST /api/record_buy
- 먼저 GET /api/search_stock?q=… 로 stockCode 를 확인한다. 후보가 여럿이면 사용자에게 고르게 한다. 이름으로 추측해서 넣지 않는다.
- body: {stockCode, quantity(정수), price(1주 가격, 종목 통화), accountName?, exchangeRate?(USD만, 생략 시 현재 환율), portfolio?}
- 같은 계좌에 이미 있으면 수량이 더해지고 평단가가 가중평균된다.
- accountName 은 get_portfolio 의 accounts 중 하나. 생략하면 그 종목을 가진 계좌가 하나이거나 계좌가 하나뿐일 때만 자동으로 정해진다.

줄이기 (SELL) — POST /api/record_sell
- body: {stockCode, quantity, accountName?, price?(실현손익 계산용, 저장 안 함), portfolio?}
- 평단가는 그대로, 수량만 줄어든다. 0주가 되면 보유에서 빠진다(closed=true).
- 같은 종목이 여러 계좌에 있으면 accountName 이 필수다(ACCOUNT_REQUIRED 의 message 에 후보가 있다).

정정 — POST /api/set_holding
- 증권사 앱 값과 맞출 때. body: {holdingId, quantity?, averagePrice?, purchaseRate?(USD 매입 환율), portfolio?}
- holdingId 는 get_portfolio 의 holdings[].holdingId.

삭제 — POST /api/delete_holding
- 잘못 넣은 종목을 지울 때만. body: {holdingId, portfolio?}. 실제로 줄인 것이라면 record_sell 을 쓴다.
- 삭제 전에 "<계좌> · <종목> 보유를 삭제할까요?"라고 확인받는다.

예수금 — POST /api/set_cash
- body: {label, amount(원, 0 이상), portfolio?}. label 은 get_portfolio 의 cashAccounts[].label.
- 추가·줄이기를 해도 예수금은 자동으로 바뀌지 않는다. 사용자가 원할 때만 바꾼다.
- 없는 label 이면 새로 생기고, 같은 이름의 계좌도 함께 만들어진다. 오타로 새 label 이 생기지 않게 기존 label 을 그대로 쓴다.

계좌 순서 — POST /api/reorder_accounts
- body: {accountIds: [get_portfolio 의 accountList[].id 전체를 원하는 순서로], portfolio?}
- 일부만 보내면 거절된다. 스냅샷 웹앱의 계좌 순서도 같이 바뀐다.

공통 규칙
- 변경 후에는 before/after(수량·평단가 또는 금액)를 한 줄로 보고한다.
- 거래일시·메모는 저장하지 않는다. 사용자가 날짜를 말해도 기록은 오늘 상태로 바뀐다는 점만 짧게 알린다.
- 소수점 수량은 지원하지 않는다.
- error.code 가 TIMEOUT 이고 변경 요청이었다면 다시 보내지 말고 get_portfolio 로 반영 여부를 먼저 확인한다(두 번 반영 방지).
- 거래 내역(거래 ID) 조회·수정 기능은 없다. 수정은 보유 단위(set_holding)로 한다.
```

---

## 5. 미니앱 API (`app.py`, 상대경로 `api/...`)

| Method | Path | 설명 |
|---|---|---|
| GET | `/api/load?portfolio=` | 화면 초기 로딩: `{connected, baseUrl, portfolios, portfolio}` (미연결이면 `{connected:false}`) |
| POST | `/api/setup` | `{baseUrl, token}` — 서버로 토큰 확인 후 저장 |
| POST | `/api/disconnect` | 저장한 설정 삭제 |
| GET | `/api/status` | `{connected, baseUrl}` |
| GET | `/api/portfolios` | 다룰 수 있는 포트폴리오 목록 |
| GET | `/api/get_portfolio?portfolio=` | 포트폴리오 조회 |
| GET | `/api/search_stock?q=` | 종목 검색 |
| GET | `/api/history?period=3M` | 추이 (1M/3M/6M/1Y/ALL, `portfolio` 로 다른 포트폴리오) |
| POST | `/api/record_buy` | 추가(BUY) |
| POST | `/api/record_sell` | 줄이기(SELL) |
| POST | `/api/set_holding` | 보유 정정 |
| POST | `/api/delete_holding` | 보유 삭제 |
| POST | `/api/set_cash` | 예수금 설정 |
| POST | `/api/reorder_accounts` | 계좌 표시 순서 변경 `{accountIds}` |

- 숫자는 `"10"`, `"1,000"` 같은 문자열도 받아 숫자로 바꿔 보냅니다.
- `portfolio` 는 이름·id·`나` 모두 됩니다. 이름이면 목록을 한 번 더 조회해 id 로 바꿉니다.
- HTTP 상태는 아래 에러 코드 표를 따릅니다. 네트워크 오류는 502, 시간 초과는 504입니다.

## 6. 서버 API 명세 (`/api/pickle/v1`)

인증: `Authorization: Bearer <PICKLE_API_TOKEN>` 또는 `X-API-Key: <PICKLE_API_TOKEN>`.
대상 포트폴리오: 모든 엔드포인트에 `?portfolio=<userId>` (생략 = 토큰 주인).
요청·응답 본문 192KB 이하. 알 수 없는 필드가 있으면 400.

### GET `/portfolios`
```json
{ "ok": true, "data": { "portfolios": [
  { "id": "cmj2…", "name": "spungs", "isSelf": true },
  { "id": "cmonw…", "name": "고성희", "isSelf": false } ] } }
```

### GET `/portfolio`
```json
{ "ok": true, "data": {
  "portfolio": { "id": "cmj2…", "name": "spungs", "isSelf": true },
  "baseCurrency": "KRW",
  "summary": { "totalInvested": 81675669, "totalStockValue": 78276732, "totalProfit": -3398937,
               "profitRatePct": -4.16, "cashBalance": 2975000, "totalAsset": 81251732, "usdKrw": 1342.95 },
  "accounts": ["장기 투자(NH나무증권)", "잡동사니"],
  "accountList": [{ "id": "b1c6…", "name": "장기 투자(NH나무증권)" }, { "id": "cmp2…", "name": "잡동사니" }],
  "cashAccounts": [{ "label": "장기 투자(NH나무증권)", "amount": 735000 }],
  "holdings": [{
    "holdingId": "cmj2q64pm…", "account": "장기 투자(NH나무증권)", "stockCode": "TSLA", "name": "테슬라",
    "market": "US", "exchange": "NASD", "currency": "USD", "quantity": 33,
    "averagePrice": 372.26, "currentPrice": 354.72, "currentValue": 11705.76,
    "profit": -578.82, "profitRatePct": -4.71, "purchaseRate": 1425.21 }] } }
```
- `summary` 는 원화(원 단위 반올림). `totalAsset = totalStockValue + cashBalance`, 손익은 주식 부분만.
- `holdings` 금액은 종목 통화 기준. `market` 은 `KR | US | UK | OTHER`, 원래 거래소 코드는 `exchange`.
- `purchaseRate` 는 USD 종목의 매입 환율(원화 종목은 `null`).

### GET `/stocks/search?q=엔비디아`
```json
{ "ok": true, "data": { "stocks": [
  { "stockCode": "NVDA", "name": "엔비디아", "nameEn": "NVIDIA CORP", "market": "US", "exchange": "NASD", "currency": "USD" } ] } }
```

### POST `/trades`
```json
{ "type": "BUY", "stockCode": "005930", "quantity": 2, "price": 100000, "accountName": "잡동사니" }
```
| 필드 | BUY | SELL |
|---|---|---|
| `type` | `"BUY"` | `"SELL"` |
| `stockCode` | 필수 | 필수 |
| `quantity` | 필수, 1 이상 정수 | 필수, 1 이상 정수 |
| `price` | 필수 (종목 통화) | 선택 — 실현손익 계산용, 저장 안 함 |
| `accountName` | 계좌가 여러 개면 필수 | 같은 종목이 여러 계좌면 필수 |
| `exchangeRate` | 선택, USD만 (생략 시 현재 환율) | 지정 불가 |

BUY 응답:
```json
{ "ok": true, "data": { "type": "BUY", "portfolioId": "cmj2…", "holdingId": "cmxs…", "account": "잡동사니",
  "stock": "삼성전자 (005930)", "currency": "KRW", "quantity": 2, "price": 120000, "exchangeRate": null,
  "created": false, "before": { "quantity": 2, "averagePrice": 100000 },
  "holding": { "holdingId": "cmxs…", "quantity": 4, "averagePrice": 110000, "purchaseRate": null } } }
```
SELL 응답:
```json
{ "ok": true, "data": { "type": "SELL", "portfolioId": "cmj2…", "holdingId": "cmxs…", "account": "잡동사니",
  "stock": "삼성전자 (005930)", "currency": "KRW", "quantity": 1, "price": 130000, "closed": false,
  "before": { "quantity": 4, "averagePrice": 110000 },
  "holding": { "holdingId": "cmxs…", "quantity": 3, "averagePrice": 110000 }, "realizedProfit": 20000 } }
```
- BUY: 같은 계좌에 없으면 새 보유(`created: true`), 있으면 수량 증가 + 평단가 가중평균. USD 종목은 매입 환율도 원화 원가 기준으로 가중평균.
- SELL: 평단가 유지, 수량 차감. 0주면 보유 삭제(`closed: true`, `holding: null`).
- 거래 원장은 없습니다. `holdingId` 가 변경 대상의 식별자입니다.
- 예수금은 바뀌지 않습니다.

### PATCH `/holdings/{holdingId}`
`{ "quantity"?: 10, "averagePrice"?: 105000, "purchaseRate"?: 1400 }` — 지정한 값으로 덮어쓰기.
```json
{ "ok": true, "data": { "portfolioId": "cmj2…", "holdingId": "cmxs…", "account": "잡동사니", "stock": "삼성전자",
  "before": { "quantity": 3, "averagePrice": 110000, "purchaseRate": 1 },
  "after":  { "quantity": 10, "averagePrice": 105000, "purchaseRate": 1 } } }
```

### DELETE `/holdings/{holdingId}`
```json
{ "ok": true, "data": { "portfolioId": "cmj2…", "holdingId": "cmxs…", "deleted": "잡동사니 · 삼성전자",
  "was": { "quantity": 10, "averagePrice": 105000 } } }
```

### PUT `/cash`
`{ "label": "토스증권", "amount": 50000 }`
```json
{ "ok": true, "data": { "portfolioId": "cmj2…", "label": "토스증권", "before": 0, "after": 50000, "totalCash": 3025000 } }
```

### PUT `/accounts/order`
`{ "accountIds": ["cmp2…", "b1c6…"] }` — 계좌 **전체** id 를 원하는 순서로. 빠지거나 중복·남의 계좌면 400.
```json
{ "ok": true, "data": { "portfolioId": "cmj2…", "accounts": [{ "id": "cmp2…", "name": "잡동사니" }, { "id": "b1c6…", "name": "장기 투자(NH나무증권)" }] } }
```
`accounts`·`accountList` 는 이 순서(웹앱 계좌 화면과 같은 `displayOrder`)로 내려옵니다.

### GET `/history?period=3M`
매일 장 마감 후 자동 저장되는 스냅샷의 합계만 읽습니다(시세 조회 없음, 웹앱 차트와 같은 캐시). `period` 는 `1M`·`3M`·`6M`·`1Y`·`ALL`, 기본 `3M`. 점이 240개를 넘으면 고르게 솎아냅니다(처음·마지막 유지).
```json
{ "ok": true, "data": { "portfolio": { "id": "cmj2…", "name": "나", "isSelf": true }, "period": "3M",
  "points": [{ "date": "2026-10-17", "totalAsset": 82564541, "stockValue": 80302235, "invested": 85010309, "cash": 2262306, "profitRatePct": -5.54 }] } }
```
`date` 는 한국 날짜, 금액은 원 단위 정수, `invested` 는 매입 환율로 동결한 원화 원금입니다. 오늘 실시간 값은 들어 있지 않습니다(마지막 점은 직전 스냅샷).

### 에러 코드

| 코드 | HTTP | 뜻 |
|---|---|---|
| `VALIDATION_ERROR` | 400 | 입력값 오류, 알 수 없는 필드 |
| `INVALID_JSON` | 400 | 본문이 JSON 이 아님 |
| `ACCOUNT_REQUIRED` | 400 | 계좌를 지정해야 함 (message 에 후보) |
| `ACCOUNT_AMBIGUOUS` | 400 | 계좌 이름이 여러 개와 일치 |
| `UNAUTHORIZED` | 401 | 토큰 없음·틀림 |
| `PORTFOLIO_FORBIDDEN` | 403 | 위임받지 않은 포트폴리오 |
| `NOT_FOUND` | 404 | 서버에 토큰 설정이 없음 (기능 꺼짐) |
| `STOCK_NOT_FOUND` | 404 | 종목코드 없음 |
| `HOLDING_NOT_FOUND` | 404 | 보유 없음 (다른 포트폴리오의 holdingId 포함) |
| `ACCOUNT_NOT_FOUND` | 404 | 계좌 이름 없음 |
| `NO_ACCOUNT` | 409 | 등록된 계좌가 하나도 없음 |
| `INSUFFICIENT_QUANTITY` | 409 | 보유보다 많이 줄이려 함 |
| `PAYLOAD_TOO_LARGE` | 413 | 본문 192KB 초과 |
| `INTERNAL_ERROR` | 500 | 서버 오류 |
| `PORTFOLIO_UNAVAILABLE` | 503 | 포트폴리오 계산 실패 |

미니앱(`app.py`)만 쓰는 코드: `NOT_CONNECTED`(400), `PORTFOLIO_NOT_FOUND`(404), `PORTFOLIO_AMBIGUOUS`(400), `NETWORK_ERROR`(502), `BAD_RESPONSE`(502), `TIMEOUT`(504).

## 7. 동작 메모

- **보유 단위 기록**: 거래 원장이 없어서 거래 ID·거래일시·메모는 저장하지 않습니다. 수정·삭제는 보유(holding) 단위입니다.
- **응답 시간**: 조회는 서버가 시세를 붙여서 돌려줍니다. 시세 캐시가 비어 있으면 몇 초 걸릴 수 있습니다(외부 시세 호출 5초 제한). 미니앱은 서버를 8초까지 기다리고, `/api/load` 는 목록과 포트폴리오를 병렬로 가져옵니다.
- **변경 요청은 자동 재시도하지 않습니다.** 시간 초과로 끝나면 서버에 반영됐을 수도 있어서, 포트폴리오를 다시 조회해 확인합니다.
- **무상태**: 전역 변수에 상태를 두지 않습니다. 설정은 `DATA_DIR`(기본 `./data`)의 `config.json` 뿐이고 git에 올라가지 않습니다.
- **화면**: 세로 화면 기준, 시스템 다크/라이트 모드를 따르고, 하단에 `safe-area-inset-bottom` 여백이 있습니다. 확인 창은 페이지 안 시트로 띄웁니다(`alert`/`confirm` 없음). 선택한 포트폴리오와 보기(종목별/계좌별)는 기기 `localStorage` 에만 기억합니다.
- **화면 구성**: 총자산 아래 자산 구성 막대(상위 6종목 + 그 외 + 예수금, 범례는 해외 종목 티커·국내 종목명). 수익률은 원화 기준(매입 환율로 동결한 원가 대비, 환율 손익 포함)이 기본이고, 달러 종목은 달러 기준 수익률을 옆에 함께 보여줍니다. 종목 상세에서는 원화 손익을 주가 손익과 환율 손익으로 나눠 보여줍니다. 종목별 보기는 같은 종목을 계좌 구분 없이 합쳐 원화 평가금액 순으로, 계좌별 보기는 계좌 순서대로 보여줍니다. 추가·줄이기 화면은 저장 전에 결과(보유 수량·평단가 변화)를 미리 보여주고, 금액 입력은 입력하는 동안 천 단위 콤마와 "만/억" 읽기 도움말을 붙입니다. 계좌 순서는 손잡이를 끌어서(키보드는 ↑/↓) 바꿉니다. 종목 이름은 해외 종목이 티커가 크게·이름이 작게, 국내 종목은 이름이 크게·종목코드가 작게 나옵니다.
- **추이 그래프**: 총자산 카드 아래. "총자산"은 총자산(주식+예수금) 선과 원금(예수금 포함) 점선(두 선 사이가 정확히 평가손익), "수익률 비교"는 볼 수 있는 포트폴리오(나·위임받은 사람)의 수익률을 겹쳐 그립니다. 금액 대신 수익률로 비교하므로 투자 규모가 달라도 공정하고, 기록이 모두 있는 날부터만 그립니다. 그래프를 누른 채 움직이면 그날 값이 위에 나옵니다. 오른쪽 화살표(또는 접힌 줄)를 누르면 접히고, 접혀 있으면 추이를 불러오지 않습니다. 기간·종류·접힘 상태는 기기에 기억됩니다. 메인 화면이 먼저 뜬 뒤 따로 불러오므로 첫 화면 속도에는 영향이 없습니다.
