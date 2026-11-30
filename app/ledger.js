// 가계부 계산 규칙(웹). 폰 앱의 domain 패키지와 같은 규칙을 화면 없이 순수 함수로 둔다.
// 데이터 모양은 폰 DB 칸 그대로다: 날짜 = 1970-01-01부터 며칠째(epochDay), 시각 = 자정부터 초, 금액 = 원 단위 정수.
(function (root) {
  'use strict'
  const DAY_MS = 86400000

  /** 'YYYY-MM-DD' ↔ epochDay */
  function toEpochDay(iso) {
    const [y, m, d] = iso.split('-').map(Number)
    return Math.round(Date.UTC(y, m - 1, d) / DAY_MS)
  }
  function fromEpochDay(day) {
    return new Date(day * DAY_MS).toISOString().slice(0, 10)
  }
  /** 'HH:MM' ↔ 자정부터 초 */
  function toSeconds(hhmm) {
    if (!hhmm) return null
    const [h, m] = hhmm.split(':').map(Number)
    return h * 3600 + m * 60
  }
  function fromSeconds(sec) {
    if (sec == null) return ''
    const h = String(Math.floor(sec / 3600)).padStart(2, '0')
    const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0')
    return `${h}:${m}`
  }

  function money(n) {
    return (n < 0 ? '−' : '') + Math.abs(Math.round(n)).toLocaleString('ko-KR')
  }
  /** "12,000" "12000원" → 12000. 숫자가 없거나 0 이하면 null */
  function parseAmount(text) {
    const digits = String(text || '').replace(/[^0-9]/g, '')
    if (!digits) return null
    const n = Number(digits)
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }

  /**
   * 웹에서 만드는 새 줄의 id. 폰은 1, 2, 3 …(양수)을 쓰므로 웹은 음수를 써서 서로 겹치지 않게 한다.
   * 밀리초 × 1000 + 임의 세 자리 → 같은 순간에 둘을 만들어도 거의 겹치지 않는다(2^53 안).
   */
  function newId(nowMs, rand) {
    return -(nowMs * 1000 + Math.floor(rand * 1000))
  }

  /** 이체 종류. 폰의 TransferKindResolver와 같은 규칙. */
  function transferKind(from, to) {
    if (!from || !to) return 'MOVE'
    if (from.currency !== to.currency) return 'FX'
    if (to.kind === 'CREDIT_CARD') return 'CARD_PAYMENT'
    if (to.kind === 'DEPOSIT' || from.kind === 'DEPOSIT') return 'DEPOSIT'
    if (to.kind === 'PAY' || to.kind === 'VOUCHER') return 'CHARGE'
    if (to.kind === 'INVESTMENT') return 'INVEST'
    if (to.kind === 'SAVING' || to.bucket === 'EMERGENCY') return 'SAVING'
    if (to.kind === 'LOAN') return 'REPAY'
    return 'MOVE'
  }

  /** 미분류: 분류를 고르지 않은 수입·지출(폰의 UnknownRule). 내용은 비어도 된다. */
  function isUnknown(e) {
    return (e.type === 'EXPENSE' || e.type === 'INCOME') && e.categoryId == null
  }

  /**
   * 입력 검사. 저장을 막는 문제만 돌려준다(빈 배열이면 저장 가능).
   * transferRules: 폰의 "이체로만 기록" 규칙(keyword) 목록
   */
  function validate(d, assets, transferRules) {
    const errors = []
    if (!d.amount || d.amount <= 0) errors.push('금액을 넣어 주세요')
    if (d.type === 'EXPENSE' && d.fromAssetId == null) errors.push('어느 자산에서 썼는지 골라 주세요')
    if (d.type === 'INCOME' && d.toAssetId == null) errors.push('어느 자산으로 들어왔는지 골라 주세요')
    if (d.type === 'TRANSFER') {
      if (d.fromAssetId == null || d.toAssetId == null) errors.push('출금·입금 자산을 모두 골라 주세요')
      else if (d.fromAssetId === d.toAssetId) errors.push('출금과 입금 자산이 같아요')
    }
    // 페이·상품권에서 나간 지출은 키워드 검사를 하지 않는다(땡겨요 상품권으로 땡겨요 배달 = 진짜 지출).
    // assets는 id→자산 Map(화면) 또는 배열(테스트) 둘 다 받는다.
    const from = assets instanceof Map ? assets.get(d.fromAssetId) : (assets || []).find((a) => a.id === d.fromAssetId)
    const fromWallet = from && (from.kind === 'PAY' || from.kind === 'VOUCHER')
    if (d.type === 'EXPENSE' && !fromWallet) {
      const text = `${d.title || ''} ${d.memo || ''}`
      const rule = (transferRules || []).find((r) => r.keyword && text.includes(r.keyword))
      if (rule) errors.push(`'${rule.keyword}'은(는) 지출이 아니라 이체로 기록해요`)
    }
    return errors
  }

  /** 한 내역이 이 자산 잔액을 얼마나 바꾸는지(폰의 Entry.effectOn) */
  function effectOn(e, assetId) {
    let delta = 0
    if (e.fromAssetId === assetId) delta -= e.amount
    if (e.toAssetId === assetId) delta += e.toAmount ?? e.amount
    return delta
  }

  /**
   * 자산별 잔액. 시작일 전 내역은 시작 잔액에 들어 있다고 보고 뺀다.
   * 재고 자산(INVENTORY)은 내역이 아니라 재고 목록(STOCK)의 원가 + 부대비용 합.
   */
  function balances(assets, entries, resaleItems) {
    const stock = resaleItems.filter((r) => r.status === 'STOCK').reduce((s, r) => s + r.cost + r.extra, 0)
    const out = new Map()
    for (const a of assets) {
      if (a.kind === 'INVENTORY') { out.set(a.id, stock); continue }
      let b = a.openingBalance
      for (const e of entries) if (e.date >= a.openingDate) b += effectOn(e, a.id)
      out.set(a.id, b)
    }
    return out
  }

  /** 순자산: 원화이고 집계 제외가 아닌 자산만 */
  function netWorth(assets, bal) {
    return assets.filter((a) => a.currency === 'KRW' && !a.excludeFromTotals).reduce((s, a) => s + (bal.get(a.id) || 0), 0)
  }

  /** 한 달 요약: 이체·잔액조정은 수입/지출에 넣지 않는다 */
  function monthSummary(entries, year, month) {
    const from = toEpochDay(`${year}-${String(month).padStart(2, '0')}-01`)
    const to = toEpochDay(new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10))
    const inMonth = entries.filter((e) => e.date >= from && e.date <= to)
    const sum = (t) => inMonth.filter((e) => e.type === t).reduce((s, e) => s + e.amount, 0)
    return { entries: inMonth, income: sum('INCOME'), expense: sum('EXPENSE') }
  }

  const api = { toEpochDay, fromEpochDay, toSeconds, fromSeconds, money, parseAmount, newId, transferKind, isUnknown, validate, effectOn, balances, netWorth, monthSummary }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.Ledger = api
})(typeof window !== 'undefined' ? window : globalThis)
