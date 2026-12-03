// generator.js — 소리 발생기: 고정 진동수 / 선형 스윕(일정한 Hz/초)
//
// 스윕은 OscillatorNode.frequency.linearRampToValueAtTime으로 오디오 시계에 예약한다 —
// 자바스크립트 타이머가 아니라 오디오 엔진이 진동수를 바꾸므로 화면이 버벅여도 빠르기가 일정하다.
import { createWakeLock, clamp, fmtHz } from './common.js'

const $ = id => document.getElementById(id)
const F_MIN = 20
const F_MAX = 20000
const FADE = 0.03 // 시작·정지할 때 '딱' 소리가 나지 않게 30 ms 동안 음량을 올리고 내린다

let ctx = null
let osc = null
let gain = null
let mode = 'sweep'
let playing = false
let plan = null // 스윕 일정 {t0, segments:[{t0, t1, f0, f1}], loop}
let raf = 0
const wake = createWakeLock()

function audio() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)()
  if (ctx.state === 'suspended') ctx.resume()
  return ctx
}

const volumeGain = () => (Number($('volume').value) / 100) ** 2 // 귀에 고르게 들리도록 제곱

// ── 입력값 ─────────────────────────────────────────
function sweepParams() {
  const from = clamp(Number($('sweepFrom').value) || 0, F_MIN, F_MAX)
  const to = clamp(Number($('sweepTo').value) || 0, F_MIN, F_MAX)
  const rate = clamp(Number($('sweepRate').value) || 0, 0.1, 5000)
  const delay = clamp(Number($('sweepDelay').value) || 0, 0, 60)
  const repeat = $('sweepRepeat').value
  const duration = Math.abs(to - from) / rate
  return { from, to, rate, delay, repeat, duration }
}

function updateSweepInfo() {
  const p = sweepParams()
  const dir = p.to >= p.from ? '올라가요' : '내려가요'
  const total = p.repeat === 'pingpong' ? p.duration * 2 : p.duration
  const mm = Math.floor(total / 60)
  const ss = Math.round(total % 60)
  $('sweepInfo').textContent = p.from === p.to
    ? '시작과 끝이 같아요.'
    : `${fmtHz(p.from, 0)} Hz → ${fmtHz(p.to, 0)} Hz로 1초에 ${p.rate} Hz씩 ${dir}. ` +
      `한 번에 ${mm ? `${mm}분 ` : ''}${ss}초${p.repeat === 'loop' ? ' (계속 반복)' : ''}.`
  document.querySelectorAll('.rate').forEach(b => b.classList.toggle('on', Number(b.dataset.rate) === p.rate))
}

// 고정 진동수 슬라이더는 로그 눈금(낮은 진동수도 세밀하게)
const SLIDER_LO = 50
const SLIDER_HI = 4000
const sliderToHz = v => SLIDER_LO * (SLIDER_HI / SLIDER_LO) ** (v / 1000)
const hzToSlider = f => 1000 * Math.log(clamp(f, SLIDER_LO, SLIDER_HI) / SLIDER_LO) / Math.log(SLIDER_HI / SLIDER_LO)

function fixedFreq() {
  return clamp(Number($('fixedFreq').value) || 440, F_MIN, F_MAX)
}

function setFixedFreq(f, { fromSlider = false } = {}) {
  f = clamp(Math.round(f * 10) / 10, F_MIN, F_MAX)
  $('fixedFreq').value = f
  if (!fromSlider) $('fixedSlider').value = hzToSlider(f)
  if (playing && mode === 'fixed' && osc) osc.frequency.setTargetAtTime(f, ctx.currentTime, 0.01)
  if (!playing || mode === 'fixed') $('readout').textContent = fmtHz(f, f < 1000 ? 1 : 0)
}

// ── 재생 ─────────────────────────────────────────
function startOsc(atTime, f) {
  osc = ctx.createOscillator()
  osc.type = 'sine'
  gain = ctx.createGain()
  gain.gain.setValueAtTime(0, ctx.currentTime)
  osc.frequency.setValueAtTime(f, ctx.currentTime)
  osc.connect(gain).connect(ctx.destination)
  osc.start()
  gain.gain.setValueAtTime(0, atTime)
  gain.gain.linearRampToValueAtTime(volumeGain(), atTime + FADE)
}

function playFixed() {
  audio()
  startOsc(ctx.currentTime, fixedFreq())
  plan = null
}

/** 스윕 한 바퀴를 예약한다. 'loop'면 끝나기 직전에 다음 바퀴를 이어 붙인다. */
function scheduleSweep(t0, p) {
  const segs = [{ t0, t1: t0 + p.duration, f0: p.from, f1: p.to }]
  if (p.repeat === 'pingpong' || p.repeat === 'loop') {
    segs.push({ t0: t0 + p.duration, t1: t0 + 2 * p.duration, f0: p.to, f1: p.from })
  }
  const f = osc.frequency
  f.setValueAtTime(p.from, t0)
  for (const s of segs) f.linearRampToValueAtTime(s.f1, s.t1)
  return segs
}

function playSweep() {
  audio()
  const p = sweepParams()
  if (p.from === p.to) { message('시작과 끝 진동수를 다르게 정해 주세요.', 'warn'); return false }
  const t0 = ctx.currentTime + p.delay
  startOsc(t0, p.from)
  const segments = scheduleSweep(t0, p)
  plan = { t0, segments, params: p }
  if (p.repeat !== 'loop') {
    const end = segments[segments.length - 1].t1
    gain.gain.setValueAtTime(volumeGain(), end - FADE)
    gain.gain.linearRampToValueAtTime(0, end)
  }
  return true
}

function stop() {
  if (osc && ctx) {
    const now = ctx.currentTime
    gain.gain.cancelScheduledValues(now)
    gain.gain.setValueAtTime(gain.gain.value, now)
    gain.gain.linearRampToValueAtTime(0, now + FADE)
    osc.frequency.cancelScheduledValues(now)
    osc.stop(now + FADE + 0.01)
  }
  osc = null
  gain = null
  plan = null
  playing = false
  cancelAnimationFrame(raf)
  wake.off()
  $('playBtn').textContent = '▶ 재생'
  $('playBtn').classList.replace('danger', 'primary')
  $('progressWrap').classList.add('hidden')
  $('readoutSub').textContent = '정지'
  lockInputs(false)
  if (mode === 'fixed') setFixedFreq(fixedFreq())
  else $('readout').textContent = fmtHz(sweepParams().from, 0)
}

function play() {
  const ok = mode === 'fixed' ? (playFixed(), true) : playSweep()
  if (!ok) return
  playing = true
  wake.on()
  $('playBtn').textContent = '■ 정지'
  $('playBtn').classList.replace('primary', 'danger')
  $('progressWrap').classList.toggle('hidden', mode !== 'sweep')
  lockInputs(mode === 'sweep')
  tick()
}

/** 스윕 중에는 구간·빠르기를 못 바꾸게(측정 중 실수 방지) */
function lockInputs(on) {
  for (const id of ['sweepFrom', 'sweepTo', 'sweepRate', 'sweepDelay', 'sweepRepeat', 'swapBtn', 'tabFixed', 'tabSweep']) $(id).disabled = on
  document.querySelectorAll('.rate').forEach(b => { b.disabled = on })
}

/** 화면 표시 — 오디오 시계에서 지금 진동수를 계산한다(예약한 일정과 같은 식) */
function tick() {
  if (!playing) return
  if (plan) {
    const now = ctx.currentTime
    const { segments, params: p } = plan
    let last = segments[segments.length - 1]
    if (p.repeat === 'loop' && now > last.t1 - 0.5) {
      // 다음 바퀴를 이어 붙인다
      const more = scheduleSweep(last.t1, p)
      plan.segments = segments.concat(more).slice(-4)
      last = plan.segments[plan.segments.length - 1]
    }
    if (now < plan.t0) {
      $('readout').textContent = fmtHz(p.from, 0)
      $('readoutSub').textContent = `${Math.ceil(plan.t0 - now)}초 뒤 시작…`
      $('progress').style.width = '0%'
    } else if (now >= last.t1 && p.repeat !== 'loop') {
      stop()
      message('스윕이 끝났어요.', 'ok')
      return
    } else {
      const s = plan.segments.find(x => now >= x.t0 && now < x.t1) || last
      const r = clamp((now - s.t0) / (s.t1 - s.t0), 0, 1)
      const f = s.f0 + (s.f1 - s.f0) * r
      $('readout').textContent = fmtHz(f, 0)
      $('readoutSub').textContent = `${s.f1 > s.f0 ? '▲ 올라가는 중' : '▼ 내려가는 중'} · ${p.rate} Hz/초 · 남은 ${Math.max(0, Math.ceil(s.t1 - now))}초`
      $('progress').style.width = `${(r * 100).toFixed(1)}%`
    }
  } else {
    $('readoutSub').textContent = '재생 중'
  }
  raf = requestAnimationFrame(tick)
}

function message(text, tone = '') {
  const el = $('msg')
  el.textContent = text
  el.className = `notice ${tone}`
}

// ── 화면 연결 ─────────────────────────────────────
function setMode(m) {
  if (playing) stop()
  mode = m
  $('tabSweep').classList.toggle('on', m === 'sweep')
  $('tabFixed').classList.toggle('on', m === 'fixed')
  $('sweepPanel').classList.toggle('hidden', m !== 'sweep')
  $('fixedPanel').classList.toggle('hidden', m !== 'fixed')
  if (m === 'fixed') setFixedFreq(fixedFreq())
  else $('readout').textContent = fmtHz(sweepParams().from, 0)
}

$('tabSweep').onclick = () => setMode('sweep')
$('tabFixed').onclick = () => setMode('fixed')
$('playBtn').onclick = () => (playing ? stop() : play())
$('swapBtn').onclick = () => {
  const a = $('sweepFrom').value
  $('sweepFrom').value = $('sweepTo').value
  $('sweepTo').value = a
  updateSweepInfo()
  $('readout').textContent = fmtHz(sweepParams().from, 0)
}
for (const id of ['sweepFrom', 'sweepTo', 'sweepRate', 'sweepDelay', 'sweepRepeat']) {
  $(id).addEventListener('input', () => {
    updateSweepInfo()
    if (!playing) $('readout').textContent = fmtHz(sweepParams().from, 0)
  })
}
document.querySelectorAll('.rate').forEach(b => {
  b.onclick = () => { $('sweepRate').value = b.dataset.rate; updateSweepInfo() }
})

$('fixedFreq').addEventListener('input', () => setFixedFreq(fixedFreq()))
$('fixedSlider').addEventListener('input', e => setFixedFreq(sliderToHz(Number(e.target.value)), { fromSlider: true }))
document.querySelectorAll('.step').forEach(b => {
  b.onclick = () => setFixedFreq(fixedFreq() + Number(b.dataset.step))
})
$('sliderRange').textContent = `${SLIDER_LO}–${SLIDER_HI} Hz (로그 눈금)`

$('volume').addEventListener('input', () => {
  $('volumeLabel').textContent = `${$('volume').value}%`
  if (playing && gain) gain.gain.setTargetAtTime(volumeGain(), ctx.currentTime, 0.02)
})

document.addEventListener('keydown', e => {
  if (e.code === 'Space' && !['INPUT', 'SELECT'].includes(document.activeElement?.tagName)) {
    e.preventDefault()
    playing ? stop() : play()
  }
})

updateSweepInfo()
setFixedFreq(440)
setMode('sweep')

// 테스트·연동용 — 지금 상태 읽기
window.__soundGen = {
  get playing() { return playing },
  get ctx() { return ctx },
  currentFrequency: () => (osc ? osc.frequency.value : null)
}
