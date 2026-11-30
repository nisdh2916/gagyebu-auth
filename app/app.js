// PC 웹 가계부. 서버 record 표를 직접 읽고 쓰고, 실시간 알림으로 폰에서 바꾼 것을 바로 받는다.
// 계산은 ledger.js(Ledger), 여기서는 데이터 불러오기·화면 그리기·입력만 한다.
(async () => {
  'use strict'
  const L = window.Ledger
  const $ = (id) => document.getElementById(id)
  const cfg = window.GAGYEBU_SUPABASE
  const sb = supabase.createClient(cfg.url, cfg.key)

  // kind(폰 DB 표 이름) → Map(key → 줄). 지운 줄은 넣지 않는다.
  const store = new Map()
  const rows = (kind) => [...(store.get(kind)?.values() ?? [])]
  const byId = (kind) => new Map(rows(kind).map((r) => [r.id, r]))

  const BUCKETS = [['SPENDABLE', '쓸 수 있는 돈'], ['EMERGENCY', '비상금'], ['SEMI_LOCKED', '반쯤 묶인 돈'], ['LOCKED', '묶인 돈'], ['LIABILITY', '부채']]
  const WEEK = ['일', '월', '화', '수', '목', '금', '토']
  const today = new Date()
  let year = today.getFullYear()
  let month = today.getMonth() + 1
  let editing = null // 수정 중인 내역(새로 만들면 null)

  function put(rec) {
    if (!store.has(rec.kind)) store.set(rec.kind, new Map())
    const m = store.get(rec.kind)
    if (rec.deleted || !rec.data) m.delete(rec.key)
    else m.set(rec.key, rec.data)
  }

  // ── 로그인 ──────────────────────────────────
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault()
    $('loginError').textContent = ''
    const { error } = await sb.auth.signInWithPassword({ email: $('email').value.trim(), password: $('password').value })
    $('password').value = ''
    if (error) { $('loginError').textContent = '로그인 실패: ' + error.message; return }
    start()
  })
  // 이 브라우저만 로그아웃한다. 기본값(global)은 폰 앱의 동기화 로그인까지 끊는다.
  $('logout').addEventListener('click', async () => { await sb.auth.signOut({ scope: 'local' }); location.reload() })

  const { data: { session } } = await sb.auth.getSession()
  if (session) start()
  else $('login').hidden = false

  // ── 불러오기 + 실시간 ────────────────────────
  async function start() {
    $('login').hidden = true
    $('shell').hidden = false
    await loadAll()
    render()
    sb.channel('record')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'record' }, (p) => { if (p.new && p.new.kind) { put(p.new); render() } })
      .subscribe((status) => {
        const on = status === 'SUBSCRIBED'
        $('live').textContent = on ? '실시간' : '연결 중'
        $('live').classList.toggle('on', on)
      })
  }

  async function loadAll() {
    const PAGE = 1000
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await sb.from('record').select('kind,key,data,deleted')
        .order('kind').order('key').range(from, from + PAGE - 1) // 정렬이 없으면 페이지끼리 줄이 겹치거나 빠질 수 있다
      if (error) { alert('불러오기 실패: ' + error.message); return }
      data.forEach(put)
      if (data.length < PAGE) return
    }
  }

  // ── 화면 ─────────────────────────────────────
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === b))
    $('ledger').hidden = b.dataset.tab !== 'ledger'
    $('assets').hidden = b.dataset.tab !== 'assets'
  }))
  $('prev').addEventListener('click', () => { month--; if (month < 1) { month = 12; year-- } render() })
  $('next').addEventListener('click', () => { month++; if (month > 12) { month = 1; year++ } render() })

  function el(tag, cls, text) {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  function render() {
    renderLedger()
    renderAssets()
  }

  function categoryLabel(cats, id) {
    const sub = cats.get(id)
    if (!sub) return ''
    const major = cats.get(sub.parentId)
    return major ? `${major.name} › ${sub.name}` : sub.name
  }

  function renderLedger() {
    $('monthLabel').textContent = `${year}년 ${month}월`
    const entries = rows('entry')
    const assets = byId('asset')
    const cats = byId('category')
    const s = L.monthSummary(entries, year, month)

    const sum = $('summary')
    sum.replaceChildren()
    ;[['수입', s.income, 'income'], ['지출', s.expense, 'expense'], ['합계', s.income - s.expense, '']].forEach(([label, v, cls]) => {
      const box = el('div')
      box.append(el('div', 'label', label), el('div', `value num ${cls}`, L.money(v)))
      sum.append(box)
    })

    const list = $('entries')
    list.replaceChildren()
    if (store.size === 0) { list.append(el('div', 'empty', '아직 서버에 내역이 없어요. 폰 앱에서 실시간 동기화를 켜 주세요.')); return }
    if (s.entries.length === 0) { list.append(el('div', 'empty', '이 달 내역이 없어요')); return }

    const days = new Map()
    s.entries.forEach((e) => { if (!days.has(e.date)) days.set(e.date, []); days.get(e.date).push(e) })
    ;[...days.keys()].sort((a, b) => b - a).forEach((day) => {
      const iso = L.fromEpochDay(day)
      const items = days.get(day).sort((a, b) => (b.time ?? -1) - (a.time ?? -1))
      const net = items.reduce((t, e) => t + (e.type === 'INCOME' ? e.amount : e.type === 'EXPENSE' ? -e.amount : 0), 0)
      const box = el('div', 'day')
      const head = el('div', 'dayhead')
      head.append(el('span', null, `${Number(iso.slice(8))}일 (${WEEK[new Date(iso + 'T00:00:00Z').getUTCDay()]})`), el('span', 'num', L.money(net)))
      box.append(head)
      items.forEach((e) => box.append(entryRow(e, assets, cats)))
      list.append(box)
    })
  }

  function entryRow(e, assets, cats) {
    const name = (id) => assets.get(id)?.name ?? ''
    const row = el('div', 'row')
    const main = el('div', 'main')
    const title = el('div', 'title', e.title || categoryLabel(cats, e.categoryId) || (e.type === 'TRANSFER' ? '이체' : '내용 없음'))
    if (L.isUnknown(e)) title.append(el('span', 'unknown', '미분류'))
    let sub
    if (e.type === 'TRANSFER') sub = `${name(e.fromAssetId)} → ${name(e.toAssetId)}` + (e.toAmount != null ? ` (받음 ${L.money(e.toAmount)})` : '')
    else if (e.type === 'ADJUSTMENT') sub = `잔액 조정 · ${name(e.fromAssetId ?? e.toAssetId)}`
    else sub = [categoryLabel(cats, e.categoryId), name(e.type === 'INCOME' ? e.toAssetId : e.fromAssetId), L.fromSeconds(e.time)].filter(Boolean).join(' · ')
    main.append(title, el('div', 'sub', sub))
    const cls = e.type === 'INCOME' ? 'income' : e.type === 'EXPENSE' ? 'expense' : ''
    const sign = e.type === 'INCOME' ? '+' : e.type === 'EXPENSE' ? '−' : ''
    row.append(main, el('div', `amt num ${cls}`, sign + L.money(e.amount)))
    // 잔액 조정은 폰에서만 만들고 고친다
    if (e.type !== 'ADJUSTMENT') row.addEventListener('click', () => openEditor(e))
    return row
  }

  function renderAssets() {
    const assets = rows('asset').filter((a) => !a.archived)
    const bal = L.balances(rows('asset'), rows('entry'), rows('resale_item'))
    const nw = $('netWorth')
    nw.replaceChildren()
    const goal = 100_000_000
    const net = L.netWorth(assets, bal)
    ;[['순자산', L.money(net)], ['1억까지', L.money(Math.max(goal - net, 0))], ['진행률', `${Math.max(0, Math.round((net / goal) * 1000) / 10)}%`]].forEach(([label, v]) => {
      const box = el('div')
      box.append(el('div', 'label', label), el('div', 'value num', v))
      nw.append(box)
    })
    const list = $('assetList')
    list.replaceChildren()
    BUCKETS.forEach(([bucket, label]) => {
      const inBucket = assets.filter((a) => a.bucket === bucket).sort((a, b) => a.sortOrder - b.sortOrder)
      if (!inBucket.length) return
      const box = el('div', 'bucket')
      const h = el('h3')
      const total = inBucket.filter((a) => a.currency === 'KRW' && !a.excludeFromTotals).reduce((t, a) => t + (bal.get(a.id) || 0), 0)
      h.append(el('span', null, label), el('span', 'num', L.money(total)))
      box.append(h)
      inBucket.forEach((a) => {
        const r = el('div', 'asset')
        r.append(el('span', null, a.name + (a.currency !== 'KRW' ? ` (${a.currency})` : '')), el('span', 'num', L.money(bal.get(a.id) || 0)))
        box.append(r)
      })
      list.append(box)
    })
  }

  // ── 입력·수정 ─────────────────────────────────
  const form = $('entryForm')
  const dialog = $('editor')
  const typeNow = () => form.querySelector('input[name=type]:checked').value

  function fillSelect(sel, options, value, emptyLabel) {
    sel.replaceChildren()
    if (emptyLabel) sel.append(new Option(emptyLabel, ''))
    options.forEach(([v, label, group]) => {
      let parent = sel
      if (group) {
        parent = [...sel.children].find((g) => g.tagName === 'OPTGROUP' && g.label === group)
        if (!parent) { parent = document.createElement('optgroup'); parent.label = group; sel.append(parent) }
      }
      parent.append(new Option(label, String(v)))
    })
    sel.value = value == null ? '' : String(value)
  }

  function refreshFields(keep) {
    const type = typeNow()
    $('rowFrom').hidden = type === 'INCOME'
    $('rowTo').hidden = type === 'EXPENSE'
    $('rowReceived').hidden = type !== 'TRANSFER'
    $('rowCategory').hidden = type === 'TRANSFER'
    $('rowFrom').firstChild.textContent = type === 'TRANSFER' ? '출금 자산' : '자산'
    $('rowTo').firstChild.textContent = type === 'TRANSFER' ? '입금 자산' : '자산'
    const assets = rows('asset').filter((a) => !a.archived || a.id === keep?.fromAssetId || a.id === keep?.toAssetId)
      .sort((a, b) => BUCKETS.findIndex((x) => x[0] === a.bucket) - BUCKETS.findIndex((x) => x[0] === b.bucket) || a.sortOrder - b.sortOrder)
    const opts = assets.map((a) => [a.id, a.name, BUCKETS.find((x) => x[0] === a.bucket)?.[1]])
    fillSelect($('fFrom'), opts, keep?.fromAssetId, '선택')
    fillSelect($('fTo'), opts, keep?.toAssetId, '선택')
    const cats = rows('category')
    const majors = new Map(cats.filter((c) => c.parentId == null).map((c) => [c.id, c]))
    const kind = type === 'INCOME' ? 'INCOME' : 'EXPENSE'
    const subs = cats.filter((c) => c.parentId != null && c.kind === kind && (!c.archived || c.id === keep?.categoryId))
      .sort((a, b) => (majors.get(a.parentId)?.sortOrder ?? 0) - (majors.get(b.parentId)?.sortOrder ?? 0) || a.sortOrder - b.sortOrder)
    fillSelect($('fCategory'), subs.map((c) => [c.id, c.name, majors.get(c.parentId)?.name]), keep?.categoryId, '미분류')
  }
  form.querySelectorAll('input[name=type]').forEach((r) => r.addEventListener('change', () => refreshFields(null)))

  function openEditor(e) {
    editing = e
    $('editorTitle').textContent = e ? '내역 수정' : '내역 입력'
    $('delete').hidden = !e
    $('formError').textContent = ''
    form.querySelector(`input[name=type][value=${e?.type ?? 'EXPENSE'}]`).checked = true
    const now = new Date()
    const localIso = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString()
    $('fDate').value = e ? L.fromEpochDay(e.date) : localIso.slice(0, 10)
    $('fTime').value = e ? L.fromSeconds(e.time) : localIso.slice(11, 16)
    $('fAmount').value = e ? L.money(e.amount) : ''
    $('fReceived').value = e?.toAmount != null ? L.money(e.toAmount) : ''
    $('fTitle').value = e?.title ?? ''
    $('fMemo').value = e?.memo ?? ''
    refreshFields(e)
    dialog.showModal()
    $('fAmount').focus()
  }
  $('add').addEventListener('click', () => openEditor(null))
  $('cancel').addEventListener('click', () => dialog.close())

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const type = typeNow()
    const num = (v) => (v === '' ? null : Number(v))
    const amount = L.parseAmount($('fAmount').value)
    const received = type === 'TRANSFER' ? L.parseAmount($('fReceived').value) : null
    const assets = byId('asset')
    const draft = {
      type,
      amount,
      fromAssetId: type === 'INCOME' ? null : num($('fFrom').value),
      toAssetId: type === 'EXPENSE' ? null : num($('fTo').value),
      categoryId: type === 'TRANSFER' ? null : num($('fCategory').value),
      title: $('fTitle').value.trim(),
      memo: $('fMemo').value.trim(),
    }
    const errors = L.validate(draft, assets, rows('transfer_rule'))
    if (errors.length) { $('formError').textContent = errors.join(' · '); return }
    const nowMs = Date.now()
    const id = editing?.id ?? L.newId(nowMs, Math.random())
    // 폰 DB의 entry 칸을 모두 채운다(수정이면 기존 칸을 유지하고 바꾼 칸만 덮는다).
    const data = {
      pointAmount: 0, refundOfId: null, recurringRuleId: null, occurrenceDate: null, importKey: null, createdAt: nowMs,
      ...editing,
      ...draft,
      id,
      date: L.toEpochDay($('fDate').value),
      time: L.toSeconds($('fTime').value),
      toAmount: received != null && received !== amount ? received : null,
      transferKind: type === 'TRANSFER' ? L.transferKind(assets.get(draft.fromAssetId), assets.get(draft.toAssetId)) : null,
      updatedAt: nowMs,
    }
    const rec = { kind: 'entry', key: String(id), data, deleted: false }
    const { error } = await sb.from('record').upsert(rec, { onConflict: 'user_id,kind,key' })
    if (error) { $('formError').textContent = '저장 실패: ' + error.message; return }
    put(rec)
    render()
    dialog.close()
  })

  $('delete').addEventListener('click', async () => {
    if (!editing || !confirm('이 내역을 지울까요? 폰에서도 지워져요.')) return
    const key = String(editing.id)
    // 이 내역에 붙은 태그 연결도 같이 지운다.
    const tagLinks = rows('entry_tag').filter((t) => t.entryId === editing.id).map((t) => ({ kind: 'entry_tag', key: `${t.entryId}:${t.tagId}`, data: null, deleted: true }))
    const recs = [{ kind: 'entry', key, data: null, deleted: true }, ...tagLinks]
    const { error } = await sb.from('record').upsert(recs, { onConflict: 'user_id,kind,key' })
    if (error) { $('formError').textContent = '삭제 실패: ' + error.message; return }
    recs.forEach(put)
    render()
    dialog.close()
  })
})()
