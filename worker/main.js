// 세션 친구 워커
// - 해바라기씨: Agent Session History 의 세션별 누적 토큰을 날마다 장부에 적어, 오늘 늘어난 양만 센다
// - 상태 표시줄: 모든 작업 공간에서 기다리는(입력 · 권한) 햄찌 수를 보여 주고, 누르면 그 햄찌에게 간다
// - 패널이 부탁하면 햄찌의 터미널로 이동한다
// - 정리 안 된 작업 공간: 이 컴퓨터의 작업 공간마다 git 으로 바뀐 파일 · 올리지 않은 커밋을 읽는다 (읽기만 함)
// 대화 내용은 읽지 않는다 (agent.listSessions 는 제목 · 시간 · 개수만 준다).
import { execFile } from 'node:child_process'

// 패널과 같은 테마 · 이름 규칙 (panel/index.html 의 THEMES 와 맞출 것)
const THEMES = [['headset', '헤드셋'], ['delivery', '택배'], ['camera', '찰칵'], ['topknot', '상투'], ['bunny', '토끼'], ['hoodie', '과자'], ['bee', '꿀벌']]
const THEME_NAME = Object.fromEntries(THEMES)
const OLD_MOODS = ['졸린', '배고픈', '신난', '바쁜', '수줍은', '용감한', '느긋한', '엉뚱한', '성실한', '심심한',
  '똑똑한', '꼼꼼한', '행복한', '궁금한', '씩씩한', '귀여운', '통통한', '상냥한', '조용한', '들뜬',
  '진지한', '다정한', '든든한', '깐깐한', '말랑한', '포근한', '의젓한', '날쌘', '명랑한', '설레는']
const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h }
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` }
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
const KEEP_DAYS = 14
const POLL_MS = 15000
const GIT_CACHE_MS = 20000

// git 을 읽기만 한다. 잠금 파일을 만들지 않게 optional-locks 를 끔
function git(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', ['--no-optional-locks', '-C', cwd, ...args], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)))
  })
}
async function gitState(path) {
  const st = await git(path, ['status', '--porcelain=v2', '--branch'])
  if (st == null) return null   // git 저장소가 아니거나 읽을 수 없음
  let branch = '', upstream = false, files = 0
  for (const line of st.split('\n')) {
    if (line.startsWith('# branch.head ')) branch = line.slice(14)
    else if (line.startsWith('# branch.upstream ')) upstream = true
    else if (/^[12u?] /.test(line)) files++
  }
  let added = 0, removed = 0
  const ss = files ? await git(path, ['diff', 'HEAD', '--shortstat']) : ''
  if (ss) {
    const a = ss.match(/(\d+) insertion/), d = ss.match(/(\d+) deletion/)
    added = a ? +a[1] : 0; removed = d ? +d[1] : 0
  }
  // 어느 원격에도 없는 커밋 = 아직 올리지 않은 커밋
  const rl = await git(path, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])
  const unpushed = rl ? parseInt(rl, 10) || 0 : 0
  return { branch: branch === '(detached)' ? '' : branch, upstream, files, added, removed, unpushed }
}

export default function activate(orca) {
  const call = (m, p) => orca.host.call(m, p || {})

  // ---------- 해바라기씨 장부 ----------
  // seedbook = { day, base: {세션: 오늘 시작할 때 토큰}, last: {세션: 마지막으로 본 토큰}, days: {날짜: 그날 토큰}, since: 장부 시작 날짜 }
  let book = null
  async function loadBook() {
    if (book) return book
    try { book = await orca.storage.get('seedbook') } catch { book = null }
    if (!book || typeof book !== 'object') book = { day: dayKey(Date.now()), base: {}, last: {}, days: {}, since: dayKey(Date.now()) }
    return book
  }
  async function readStats() {
    const result = await call('agent.listSessions', { limit: 200 })
    const sessions = (result && result.sessions) || []
    const b = await loadBook()
    const now = Date.now(), today = dayKey(now), sod = startOfDay(now)
    // 날이 바뀌면 어제 마지막으로 본 값이 오늘의 출발점
    if (b.day !== today) { b.base = { ...b.last }; b.day = today }
    let sum = 0
    const out = sessions.map((s) => {
      const id = s.sessionId, tokens = s.totalTokens || 0
      if (!(id in b.base)) {
        // 처음 보는 세션: 오늘 만들어졌으면 전부 오늘 몫, 아니면 지금부터 센다
        b.base[id] = s.createdAt && s.createdAt >= sod ? 0 : tokens
      }
      if (tokens < b.base[id]) b.base[id] = tokens
      b.last[id] = tokens
      const todayTokens = tokens - b.base[id]
      sum += todayTokens
      return { sessionId: id, title: s.title || '', totalTokens: tokens, todayTokens, updatedAt: s.updatedAt || 0 }
    })
    b.days[today] = sum
    // 오래된 날짜 · 사라진 세션 정리
    const keepFrom = startOfDay(now - (KEEP_DAYS - 1) * 86400000)
    for (const k of Object.keys(b.days)) {
      const [y, m, d] = k.split('-').map(Number)
      if (new Date(y, m - 1, d).getTime() < keepFrom) delete b.days[k]
    }
    const alive = new Set(sessions.map((s) => s.sessionId))
    for (const k of Object.keys(b.last)) if (!alive.has(k)) { delete b.last[k]; delete b.base[k] }
    orca.storage.set('seedbook', b).catch(() => {})
    return { sessions: out, days: b.days, since: b.since }
  }
  orca.panels.handle('session.stats', () => readStats())

  // ---------- 햄찌에게 가기 ----------
  orca.panels.handle('session.focus', async (input) => {
    const terminalId = input && input.terminalId
    if (!terminalId) return { focused: false }
    return call('terminal.focus', { terminalId })
  })

  // ---------- 상태 표시줄 ----------
  const nameCache = {}
  async function nameOf(sessionId, fallbackKey) {
    const k = sessionId || fallbackKey
    if (!(k in nameCache)) {
      let v = null
      try { v = await orca.storage.get('look:' + k) } catch { v = null }
      const n = v && typeof v.name === 'string' ? v.name : ''
      const auto = !n || n === '김햄찌' || OLD_MOODS.some((m) => n === m + ' 김햄찌')
      const theme = v && THEME_NAME[v.theme] ? v.theme : THEMES[hash(k) % THEMES.length][0]
      nameCache[k] = auto ? THEME_NAME[theme] + ' 김햄찌' : n
    }
    return nameCache[k]
  }
  orca.storage.onDidChange((c) => { if (c && typeof c.key === 'string' && c.key.startsWith('look:')) delete nameCache[c.key.slice(5)] })

  let waiting = []   // [{ name, workspaceId, workspaceName, terminalId, since }]
  let everyone = []  // 모든 작업 공간의 에이전트 [{ workspaceId, workspaceName, ...agent }]
  let polledAt = 0
  let polling = null
  function poll() {
    if (!polling) polling = doPoll().finally(() => { polling = null })
    return polling
  }
  async function doPoll() {
    try {
      const r = await call('workspace.list', { includeStatus: true })
      const busy = ((r && r.workspaces) || []).filter((w) => w.status && w.status.state !== 'inactive')
      const nextWaiting = [], nextEveryone = []
      let working = 0
      for (const w of busy) {
        let agents = []
        try { agents = ((await call('agents.list', { workspaceId: w.id })) || {}).agents || [] } catch { continue }
        for (const a of agents) {
          nextEveryone.push({ ...a, workspaceId: w.id, workspaceName: w.name || w.branch || '' })
          if (a.state === 'working') working++
          if (a.state === 'blocked' || a.state === 'waiting') {
            nextWaiting.push({ name: await nameOf(a.sessionId, a.terminalId || a.title), workspaceId: w.id, workspaceName: w.name, terminalId: a.terminalId, since: a.stateStartedAt || Date.now() })
          }
        }
      }
      nextWaiting.sort((a, b) => a.since - b.since)
      waiting = nextWaiting
      everyone = nextEveryone
      polledAt = Date.now()
      if (waiting.length) {
        const lines = waiting.slice(0, 6).map((x) => {
          const m = Math.max(0, Math.floor((Date.now() - x.since) / 60000))
          return `${x.name} · ${x.workspaceName} · ${m < 1 ? '방금부터' : m + '분째'}`
        })
        if (waiting.length > 6) lines.push(`그 밖에 ${waiting.length - 6}마리`)
        await call('statusBar.update', { id: 'buddy', visible: true, icon: 'bell', tone: 'warning', text: `기다리는 햄찌 ${waiting.length}마리`, tooltip: (lines.join('\n') + '\n누르면 가장 오래 기다린 햄찌에게 가요').slice(0, 256) })
      } else if (working) {
        await call('statusBar.update', { id: 'buddy', visible: true, icon: 'activity', tone: 'neutral', text: `일하는 햄찌 ${working}마리`, tooltip: '기다리는 햄찌는 없어요' })
      } else {
        await call('statusBar.update', { id: 'buddy', visible: false })
      }
    } catch (e) {
      // 다음 차례에 다시 시도
      console.warn('[session-buddy] status bar poll failed:', (e && (e.code || e.message)) || e)
    }
  }
  orca.commands.register('buddy.goWaiting', async () => {
    await poll()
    const x = waiting[0]
    if (!x) return '기다리는 햄찌가 없어요'
    if (x.terminalId) { const r = await call('terminal.focus', { terminalId: x.terminalId }); if (r && r.focused) return `${x.name}에게 왔어요` }
    await call('workspace.open', { workspaceId: x.workspaceId })
    return `${x.name}의 작업 공간을 열었어요`
  })
  // 패널의 '손이 필요한 햄찌' · 일지용: 모든 작업 공간의 에이전트 (3초 안에 읽은 값은 다시 씀)
  orca.panels.handle('agents.all', async () => {
    if (Date.now() - polledAt > 3000) await poll()
    return { agents: everyone }
  })
  // 다른 작업 공간의 햄찌에게 가기: 터미널이 있으면 그 터미널, 없으면 작업 공간
  orca.panels.handle('session.go', async (input) => {
    const { terminalId, workspaceId } = input || {}
    if (terminalId) { const r = await call('terminal.focus', { terminalId }); if (r && r.focused) return r }
    if (workspaceId) { await call('workspace.open', { workspaceId }); return { focused: true } }
    return { focused: false }
  })
  // 정리 안 된 작업 공간: 이 컴퓨터(local)의 작업 공간만. SSH 는 여기서 git 을 못 돌려 뺀다
  let changes = null, changesAt = 0, changesBusy = null
  async function readChanges() {
    const r = await call('workspace.list', {})
    const local = ((r && r.workspaces) || []).filter((w) => (w.hostId === 'local' || w.hostId == null) && w.path)
    const rows = []
    for (const w of local) {
      const g = await gitState(w.path)
      if (g) rows.push({ workspaceId: w.id, name: w.name || '', ...g })
    }
    changes = { checkedAt: Date.now(), workspaces: rows }
    changesAt = Date.now()
    return changes
  }
  orca.panels.handle('worktrees.changes', async (input) => {
    const force = input && input.force
    if (changes && !force && Date.now() - changesAt < GIT_CACHE_MS) return changes
    if (!changesBusy) changesBusy = readChanges().finally(() => { changesBusy = null })
    return changesBusy
  })
  orca.events.on('agent.status.changed', () => { poll() })
  setInterval(poll, POLL_MS)
  poll()
}
