// soundBridge.js — 소리 측정기 ↔ essay 과제 연결
//
// essay 작성 화면의 [실험 시작]이 이 측정기를
//   /sound/meter.html?assignment=<aid>&mode=resonance&return=<작성 화면 URL>
// 로 연다. 과제 계정(essay 프로젝트)으로 로그인한 뒤 [과제에 결과 제출]을 누르면
// 그래프 이미지·기록 곡선·공명 후보가 essay로 들어간다(essayBridge.js).
//  · 공동 데이터를 쓰는 배정: 모둠 결과(essayTeamResults) — 모둠에서 한 명만 내면 모둠원 모두의 보고서에 들어간다.
//    반·모둠은 공동 데이터 명단에서 자동으로 찾고, 못 찾으면 학생이 고른다.
//  · 그 밖의 배정: 개인 결과(experimentResults/{aid}__{uid})
// 영상 분석 앱과 달리 Motion Tracker 로그인은 필요 없다.
import {
  readBridgeParams, SOUND_BRIDGE, onEssayAuthChanged, getEssayUser, essayLogin, essayLoginErrorMessage,
  essayLogout, loadAssignment, getStudentIdentity, getMyResult, submitSoundResult,
  essayEmailHash, loadDataSets, findMyTeam, getTeamResult, submitTeamSoundResult, saveSoundDraft, loadSoundDraft
} from '../js/essayBridge.js'

const $ = id => document.getElementById(id)
const bridge = readBridgeParams(SOUND_BRIDGE)

function fmtDue(ts) {
  const d = ts?.toDate?.()
  return d ? d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' }) : null
}

function status(text, tone = '') {
  const el = $('bridgeStatus')
  el.textContent = text
  el.className = `notice ${tone}`
}

function teamInfo(text, tone = '') {
  const el = $('teamPickInfo')
  el.textContent = text
  el.className = `notice ${tone}`
}

function goReturn() {
  if (!bridge?.returnUrl) return
  window.__soundMeter?.allowLeave()
  location.href = bridge.returnUrl
}

let assignment = null
let sets = [] // 공동 데이터 반 목록 — 비어 있으면 개인 제출
let identity = { studentId: '', name: '' }
const teamMode = () => sets.length > 0

// ── 측정값 자동 저장(DB) ───────────────────────────
// 기록을 멈추거나 피크를 고칠 때마다(2초 모아서) 과제 계정의 임시 문서에 측정값을 덮어쓴다.
// 기기 안 저장(meter.js)과 함께 쓴다 — 로그인 전·인터넷이 끊긴 동안은 기기 저장이 지킨다.
let draftTimer = 0
let draftReady = false // 서버 기록을 먼저 확인한 뒤에만 덮어쓴다(빈 화면으로 덮어쓰지 않게)
let serverHasData = false // 비운 상태는 이번에 서버에 기록이 있던 걸 확인했을 때만 올린다('모두 지우고 새로 시작')
function draftBadge(text, tone = '') {
  const el = $('draftStatus')
  if (!el) return
  el.textContent = text
  el.style.color = tone === 'err' ? 'var(--danger, #ff6b8a)' : 'var(--text-dim)'
}
function scheduleDraft() {
  if (!draftReady || !getEssayUser()) return
  clearTimeout(draftTimer)
  draftTimer = setTimeout(async () => {
    const meter = window.__soundMeter
    if (!meter || meter.recording) return // 기록을 멈출 때 다시 불린다
    const snap = meter.snapshot()
    const empty = !snap.runs.length && !snap.peaks.length
    if (empty && !serverHasData) return
    try {
      await saveSoundDraft(snap)
      serverHasData = !empty
      draftBadge(`☁ 측정값을 과제 계정에 저장했어요 (${new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })})`)
    } catch (e) {
      console.warn('측정값 서버 저장 실패:', e)
      draftBadge('☁ 서버 저장 실패 — 이 기기에는 저장돼 있어요. 인터넷이 돌아오면 다시 저장해요.', 'err')
    }
  }, 2000)
}
async function syncDraft() {
  const meter = window.__soundMeter
  if (!meter || draftReady) return
  try {
    const d = await loadSoundDraft()
    // 이 기기에 기록이 없을 때만 서버 기록을 불러온다(다른 기기·새로고침 뒤 이어 하기)
    if (d?.runs?.length || d?.peaks?.length) serverHasData = true
    if (d && meter.loadSnapshot(d)) draftBadge('☁ 과제 계정에 저장된 측정값을 불러왔어요.')
  } catch (e) {
    console.warn('측정값 불러오기 실패:', e)
  }
  draftReady = true
  scheduleDraft() // 이 기기에만 있던 기록을 서버에도
}

// ── 반·모둠 고르기 ─────────────────────────────────
function fillTeams(setId, selected) {
  const count = Math.max(1, Number(assignment?.dataCollection?.design?.teamCount) || 1)
  const sel = $('bridgeTeam')
  sel.innerHTML = '<option value="">모둠 고르기</option>'
  for (let t = 1; t <= count; t++) sel.add(new Option(`${t}모둠`, String(t)))
  sel.value = selected ? String(selected) : ''
}

async function showTeamStatus() {
  const setId = $('bridgeSet').value
  const team = Number($('bridgeTeam').value)
  if (!setId || !team) { status('반과 모둠을 고른 뒤 결과를 내세요.'); return }
  const prev = await getTeamResult(setId, team).catch(() => null)
  status(prev?.updatedAt?.toDate
    ? `이 모둠은 ${prev.submittedByName || '모둠원'}이(가) 이미 냈어요 (${prev.updatedAt.toDate().toLocaleString('ko-KR')}). 다시 내면 모둠 결과가 최신으로 바뀌어요.`
    : '이 모둠은 아직 결과를 내지 않았어요. 측정을 마치고 공명 후보를 고른 뒤 눌러 주세요.')
}

async function setupTeams(user) {
  sets = assignment?.dataCollection?.design ? await loadDataSets().catch(e => { console.warn('반 목록 조회 실패:', e); return [] }) : []
  $('teamPick').classList.toggle('hidden', !teamMode())
  if (!teamMode()) return false
  $('bridgeHint').innerHTML = '모둠 결과로 들어가요 — <b>모둠에서 한 명만 내면</b> 공동 데이터의 같은 반·모둠 학생 보고서에 모두 들어갑니다. ' +
    '지금 <b>보이게 켜 둔 기록</b>의 그래프와 <b>공명 진동수 후보</b>(모드 n 포함)가 들어가고, 다시 내면 최신 결과로 바뀌어요.'
  const sel = $('bridgeSet')
  sel.innerHTML = ''
  for (const s of sets) sel.add(new Option(s.label || '반', s.id))
  const hash = await essayEmailHash(user.email).catch(() => '')
  const mine = findMyTeam(sets, { emailHash: hash, no: identity.studentId, name: identity.name })
  if (mine) {
    sel.value = mine.setId
    fillTeams(mine.setId, mine.team)
    const label = sets.find(s => s.id === mine.setId)?.label || ''
    teamInfo(`모둠 명단에서 찾았어요: ${label} ${mine.team}모둠. 다른 모둠 기기로 재고 있다면 바꿔 고르세요.`, 'ok')
  } else {
    fillTeams(sel.value, null)
    teamInfo('모둠 명단에서 내 이름을 찾지 못했어요. 반과 모둠을 직접 골라 주세요.', 'warn')
  }
  return true
}

async function render() {
  const user = getEssayUser()
  $('bridgeLogin').classList.toggle('hidden', Boolean(user))
  $('bridgeLogout').classList.toggle('hidden', !user)
  $('bridgeSubmit').disabled = !user
  if (!user) {
    draftReady = false
    draftBadge('')
    $('bridgeTitle').textContent = '과제 계정 연결이 필요해요'
    $('bridgeMeta').textContent = '결과를 과제에 내려면 [과제 계정 연결]을 눌러 essay에서 쓰는 구글 계정을 고르세요.'
    $('teamPick').classList.add('hidden')
    return
  }
  try { assignment = await loadAssignment() } catch (e) { console.warn('과제 조회 실패:', e); assignment = null }
  if (!assignment) {
    $('bridgeTitle').textContent = '과제를 찾을 수 없어요'
    $('bridgeMeta').textContent = '선생님께 받은 링크(essay 작성 화면의 [실험 시작])로 다시 들어와 주세요.'
    $('bridgeSubmit').disabled = true
    return
  }
  $('bridgeTitle').textContent = assignment.title || '실험 과제'
  const parts = []
  const due = fmtDue(assignment.dueAt)
  if (due) parts.push(`마감 ${due}`)
  if (assignment.status === 'closed') parts.push('마감됨')
  parts.push(user.email || '')
  $('bridgeMeta').textContent = parts.filter(Boolean).join(' · ')
  identity = await getStudentIdentity().catch(() => ({ studentId: '', name: '' }))
  syncDraft()

  if (await setupTeams(user)) {
    await showTeamStatus()
    return
  }
  const prev = await getMyResult().catch(() => null)
  if (prev?.updatedAt?.toDate) {
    status(`이전에 낸 결과가 있어요 (${prev.updatedAt.toDate().toLocaleString('ko-KR')}). 다시 내면 최신 결과로 바뀌어요.`)
  }
}

async function submit() {
  const meter = window.__soundMeter
  if (!meter) return
  if (meter.recording) return alert('기록을 먼저 멈춰 주세요.')
  const setId = $('bridgeSet').value
  const team = Number($('bridgeTeam').value)
  if (teamMode() && (!setId || !team)) return alert('반과 모둠을 먼저 골라 주세요.')
  const data = await meter.submission()
  if (!data.runs.length) return alert('낼 기록이 없어요. 기록을 만들고(보이게 켜 두고) 다시 눌러 주세요.')
  if (!data.peaks.length && !confirm('공명 진동수 후보를 하나도 고르지 않았어요. 그래프만 낼까요?')) return
  if (data.peaks.some(p => String(p.n ?? '').trim() === '') &&
      !confirm('모드 n을 적지 않은 후보가 있어요. 그대로 낼까요?')) return
  $('bridgeSubmit').disabled = true
  status('제출하는 중…')
  try {
    const studentName = [identity.studentId, identity.name].filter(Boolean).join(' ')
    if (teamMode()) {
      const setLabel = sets.find(s => s.id === setId)?.label || ''
      await submitTeamSoundResult({ ...data, setId, setLabel, team, studentName })
      status(`${setLabel} ${team}모둠 결과로 냈어요 (${new Date().toLocaleTimeString('ko-KR')}) — 기록 ${data.runs.length}개, 공명 후보 ${data.peaks.length}개. 모둠원 모두의 보고서에 들어갔어요.`, 'ok')
    } else {
      await submitSoundResult({ ...data, studentName })
      status(`과제에 냈어요 (${new Date().toLocaleTimeString('ko-KR')}) — 기록 ${data.runs.length}개, 공명 후보 ${data.peaks.length}개. 작성 화면으로 돌아가 보고서를 쓰세요.`, 'ok')
    }
    meter.allowLeave()
  } catch (e) {
    console.error('결과 제출 실패:', e)
    status(e?.message || '제출하지 못했어요. 다시 시도해 주세요.', 'err')
  } finally {
    $('bridgeSubmit').disabled = !getEssayUser()
  }
}

if (bridge) {
  $('bridgeBanner').classList.remove('hidden')
  $('bridgeCard').classList.remove('hidden')
  for (const id of ['bridgeReturn', 'bridgeReturn2']) {
    $(id).classList.toggle('hidden', !bridge.returnUrl)
    $(id).addEventListener('click', goReturn)
  }
  // 팝업 차단을 피하려면 클릭 처리 안에서 바로 연다
  $('bridgeLogin').addEventListener('click', () => {
    essayLogin().catch(e => {
      console.error('과제 계정 연결 실패:', e)
      const msg = essayLoginErrorMessage(e)
      if (msg) alert(msg)
    })
  })
  $('bridgeLogout').addEventListener('click', () => essayLogout())
  $('bridgeSubmit').addEventListener('click', submit)
  $('bridgeSet').addEventListener('change', () => { fillTeams($('bridgeSet').value, null); showTeamStatus() })
  $('bridgeTeam').addEventListener('change', showTeamStatus)
  window.__soundMeter?.onSave(scheduleDraft)
  onEssayAuthChanged(() => render())
}
