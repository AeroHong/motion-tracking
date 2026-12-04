// soundBridge.js — 소리 측정기 ↔ essay 과제 연결
//
// essay 작성 화면의 [실험 시작]이 이 측정기를
//   /sound/meter.html?assignment=<aid>&mode=resonance&return=<작성 화면 URL>
// 로 연다. 과제 계정(essay 프로젝트)으로 로그인한 뒤 [과제에 결과 제출]을 누르면
// 그래프 이미지·기록 곡선·공명 후보가 experimentResults/{aid}__{uid}에 들어간다(essayBridge.js).
// 영상 분석 앱과 달리 Motion Tracker 로그인은 필요 없다.
import {
  readBridgeParams, SOUND_BRIDGE, onEssayAuthChanged, getEssayUser, essayLogin, essayLoginErrorMessage,
  essayLogout, loadAssignment, getStudentIdentity, getMyResult, submitSoundResult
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

function goReturn() {
  if (!bridge?.returnUrl) return
  window.__soundMeter?.allowLeave()
  location.href = bridge.returnUrl
}

let assignment = null

async function render() {
  const user = getEssayUser()
  $('bridgeLogin').classList.toggle('hidden', Boolean(user))
  $('bridgeLogout').classList.toggle('hidden', !user)
  $('bridgeSubmit').disabled = !user
  if (!user) {
    $('bridgeTitle').textContent = '과제 계정 연결이 필요해요'
    $('bridgeMeta').textContent = '결과를 과제에 내려면 [과제 계정 연결]을 눌러 essay에서 쓰는 구글 계정을 고르세요.'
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
  const prev = await getMyResult().catch(() => null)
  if (prev?.updatedAt?.toDate) {
    status(`이전에 낸 결과가 있어요 (${prev.updatedAt.toDate().toLocaleString('ko-KR')}). 다시 내면 최신 결과로 바뀌어요.`)
  }
}

async function submit() {
  const meter = window.__soundMeter
  if (!meter) return
  if (meter.recording) return alert('기록을 먼저 멈춰 주세요.')
  const data = await meter.submission()
  if (!data.runs.length) return alert('낼 기록이 없어요. 기록을 만들고(보이게 켜 두고) 다시 눌러 주세요.')
  if (!data.peaks.length && !confirm('공명 진동수 후보를 하나도 고르지 않았어요. 그래프만 낼까요?')) return
  if (data.peaks.some(p => String(p.n ?? '').trim() === '') &&
      !confirm('모드 n을 적지 않은 후보가 있어요. 그대로 낼까요?')) return
  $('bridgeSubmit').disabled = true
  status('제출하는 중…')
  try {
    const id = await getStudentIdentity()
    await submitSoundResult({ ...data, studentName: [id.studentId, id.name].filter(Boolean).join(' ') })
    status(`과제에 냈어요 (${new Date().toLocaleTimeString('ko-KR')}) — 기록 ${data.runs.length}개, 공명 후보 ${data.peaks.length}개. 작성 화면으로 돌아가 보고서를 쓰세요.`, 'ok')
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
  onEssayAuthChanged(() => render())
}
