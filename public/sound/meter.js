// meter.js — 소리 측정기: 마이크 → FFT → 가장 센 진동수·세기 → 진동수-세기 그래프
//
// 발생기와 연결하지 않아도 된다: 지금 들리는 소리의 진동수를 FFT로 직접 알아내 가로축에 쓰므로
// 발생기에서 스윕을 틀기만 하면 곡선이 그려진다(올림·내림 모두).
import { createWakeLock, clamp, fmtHz, downloadCsv, downloadBlob, stamp, inAppBrowser } from './common.js'
import { findPeak, rmsDb, snapToLocalMax, suggestPeaks, envelope, cleanRun } from './analysis.js'

const $ = id => document.getElementById(id)
const COLORS = ['#4a9eff', '#ff6b8a', '#3ddc97', '#ffb547', '#b48cff', '#5ee3e3', '#ff9f5a', '#c3e85b']
const FFT_SIZE = 8192 // 48 kHz에서 칸 간격 약 5.9 Hz, 창 길이 0.17초 (포물선 보간으로 1~2 Hz까지)

let ctx = null
let analyser = null
let stream = null
let freqData = null
let timeData = null
let raf = 0
let recording = false
let current = null // 지금 기록 중인 run
const runs = [] // [{id, name, color, visible, t0, points:[{t,f,db,rms}]}]
const peaks = [] // [{runId, f, db, n}]
let live = null // 마지막 분석값
const levelHistory = [] // 실시간 스펙트럼 아래 세기 흔적
let view = null // 그래프 축 {f0,f1,d0,d1} — null이면 자동
const wake = createWakeLock()

// ── 마이크 ─────────────────────────────────────────
async function startMic() {
  if (!navigator.mediaDevices?.getUserMedia) {
    info('이 브라우저는 마이크를 쓸 수 없어요. 최신 Chrome(또는 Safari)에서 https 주소로 열어 주세요.', 'err')
    return
  }
  try {
    // 실험용: 통화용 처리(에코 제거·잡음 억제·자동 음량)를 끈다 — 켜져 있으면 세기가 제멋대로 바뀐다
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }
    })
  } catch (err) {
    info(err?.name === 'NotAllowedError'
      ? '마이크 권한이 거절됐어요. 주소창 왼쪽 자물쇠 → 마이크 → 허용으로 바꾼 뒤 새로고침하세요.'
      : `마이크를 열지 못했어요 (${err?.name || err}).`, 'err')
    return
  }
  ctx = new (window.AudioContext || window.webkitAudioContext)()
  if (ctx.state === 'suspended') await ctx.resume()
  const src = ctx.createMediaStreamSource(stream)
  analyser = ctx.createAnalyser()
  analyser.fftSize = FFT_SIZE
  analyser.smoothingTimeConstant = 0
  analyser.minDecibels = -140
  analyser.maxDecibels = 0
  src.connect(analyser)
  freqData = new Float32Array(analyser.frequencyBinCount)
  timeData = new Float32Array(analyser.fftSize)

  // 통화용 처리가 실제로 꺼졌는지 알려 준다(기기·브라우저마다 다름)
  const s = stream.getAudioTracks()[0]?.getSettings?.() || {}
  const on = [['echoCancellation', '에코 제거'], ['noiseSuppression', '잡음 억제'], ['autoGainControl', '자동 음량']]
    .filter(([k]) => s[k] === true).map(([, label]) => label)
  info(on.length
    ? `⚠ 이 기기에서 ${on.join(', ')}이(가) 꺼지지 않았어요. 세기가 저절로 바뀔 수 있으니 같은 조건에서 반복 측정해 비교하세요.`
    : `마이크 준비 완료 · 표본 ${ctx.sampleRate} Hz · 칸 간격 ${(ctx.sampleRate / FFT_SIZE).toFixed(1)} Hz · 통화용 처리 꺼짐`, on.length ? 'warn' : 'ok')

  $('micBtn').textContent = '마이크 끄기'
  $('recBtn').disabled = false
  wake.on()
  loop()
}

function stopMic() {
  if (recording) toggleRec()
  cancelAnimationFrame(raf)
  stream?.getTracks().forEach(t => t.stop())
  ctx?.close()
  ctx = analyser = stream = null
  live = null
  wake.off()
  $('micBtn').textContent = '🎙️ 마이크 켜기'
  $('recBtn').disabled = true
  showLive()
  drawSpectrum()
}

function info(text, tone = '') {
  const el = $('micInfo')
  el.textContent = text
  el.className = `notice ${tone}`
  el.style.marginBottom = '14px'
}

const band = () => {
  const lo = clamp(Number($('bandLo').value) || 100, 20, 20000)
  const hi = clamp(Number($('bandHi').value) || 2000, 20, 20000)
  return lo < hi ? [lo, hi] : [hi, lo]
}

// ── 분석 루프 ──────────────────────────────────────
function loop() {
  if (!analyser) return
  analyser.getFloatFrequencyData(freqData)
  analyser.getFloatTimeDomainData(timeData)
  const binHz = ctx.sampleRate / FFT_SIZE
  const [lo, hi] = band()
  const pk = findPeak(freqData, binHz, lo, hi)
  live = pk && { ...pk, rms: rmsDb(timeData), t: ctx.currentTime }
  if (live) {
    levelHistory.push({ t: live.t, db: live.level, ok: live.snr >= snrMin() })
    while (levelHistory.length && live.t - levelHistory[0].t > 10) levelHistory.shift()
  }
  if (recording && live && live.snr >= snrMin()) {
    current.raw.push({ t: live.t - current.t0, f: live.freq, db: live.level, rms: live.rms })
    if (performance.now() - lastSaved > 3000) persist() // 기록 중에도 3초마다 — 탭이 갑자기 닫혀도 남게
    drawSweep()
    if (current.points.length % 20 === 0) renderChips()
  }
  showLive()
  drawSpectrum()
  raf = requestAnimationFrame(loop)
}

const snrMin = () => Number($('snrMin').value) || 15

function showLive() {
  const set = (id, v, unit) => { $(id).innerHTML = `${v}<small>${unit}</small>` }
  const strong = live && live.snr >= snrMin()
  set('vFreq', strong ? fmtHz(live.freq, 1) : '—', 'Hz')
  set('vLevel', live ? live.level.toFixed(1) : '—', 'dB')
  set('vRms', live && Number.isFinite(live.rms) ? live.rms.toFixed(1) : '—', 'dB')
  set('vSnr', live ? live.snr.toFixed(0) : '—', 'dB')
  $('vFreq').style.color = live && !strong ? 'var(--text-dim)' : ''
}

// ── 캔버스 도우미 ──────────────────────────────────
function fitCanvas(cv) {
  const dpr = window.devicePixelRatio || 1
  // 처음 정한 CSS 높이를 기억해 둔다 — cv.height(픽셀 수)를 바꾸면 height 속성도 바뀌므로
  // 매번 속성을 다시 읽으면 화면 배율만큼 계속 커진다
  if (!cv.dataset.cssHeight) cv.dataset.cssHeight = cv.getAttribute('height')
  const w = cv.clientWidth
  const h = Number(cv.dataset.cssHeight)
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
    cv.style.height = `${h}px`
  }
  const g = cv.getContext('2d')
  g.setTransform(dpr, 0, 0, dpr, 0, 0)
  return { g, w, h }
}

function niceStep(range, target) {
  const raw = range / target
  const mag = 10 ** Math.floor(Math.log10(raw))
  const n = raw / mag
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag
}

function axes(g, box, f0, f1, d0, d1, { xLabel = 'Hz', yLabel = 'dB' } = {}) {
  const { x, y, w, h } = box
  g.font = '11px "Noto Sans KR", sans-serif'
  g.strokeStyle = '#1e2738'
  g.fillStyle = '#7a8499'
  g.lineWidth = 1
  const xs = niceStep(f1 - f0, Math.max(3, w / 90))
  g.textAlign = 'center'
  for (let v = Math.ceil(f0 / xs) * xs; v <= f1; v += xs) {
    const px = x + (v - f0) / (f1 - f0) * w
    g.beginPath(); g.moveTo(px, y); g.lineTo(px, y + h); g.stroke()
    if (px < x + w - 30) g.fillText(String(Math.round(v)), px, y + h + 14) // 오른쪽 끝은 단위 자리
  }
  const ys = niceStep(d1 - d0, Math.max(2, h / 40))
  g.textAlign = 'right'
  for (let v = Math.ceil(d0 / ys) * ys; v <= d1; v += ys) {
    const py = y + h - (v - d0) / (d1 - d0) * h
    g.beginPath(); g.moveTo(x, py); g.lineTo(x + w, py); g.stroke()
    g.fillText(String(Math.round(v)), x - 6, py + 4)
  }
  g.textAlign = 'right'
  g.fillText(xLabel, x + w, y + h + 14)
  g.textAlign = 'left'
  g.fillText(yLabel, 4, y + 4)
}

// ── 실시간 스펙트럼 ────────────────────────────────
function drawSpectrum() {
  const cv = $('specCanvas')
  const { g, w, h } = fitCanvas(cv)
  g.clearRect(0, 0, w, h)
  const box = { x: 40, y: 14, w: w - 52, h: h - 34 }
  const [lo, hi] = band()
  const d0 = -120
  const d1 = 0
  axes(g, box, lo, hi, d0, d1)
  if (!analyser) {
    g.fillStyle = '#7a8499'
    g.textAlign = 'center'
    g.fillText('오른쪽 위 "마이크 켜기"를 누르세요', w / 2, h / 2)
    return
  }
  const binHz = ctx.sampleRate / FFT_SIZE
  const X = f => box.x + (f - lo) / (hi - lo) * box.w
  const Y = d => box.y + box.h - (clamp(d, d0, d1) - d0) / (d1 - d0) * box.h
  g.strokeStyle = '#4a9eff'
  g.lineWidth = 1.5
  g.beginPath()
  const i0 = Math.max(0, Math.floor(lo / binHz))
  const i1 = Math.min(freqData.length - 1, Math.ceil(hi / binHz))
  for (let i = i0; i <= i1; i++) {
    const px = X(i * binHz)
    i === i0 ? g.moveTo(px, Y(freqData[i])) : g.lineTo(px, Y(freqData[i]))
  }
  g.stroke()
  if (live) {
    // 소음 수준과 지금 피크
    g.strokeStyle = 'rgba(255,181,71,.5)'
    g.setLineDash([4, 4])
    g.beginPath(); g.moveTo(box.x, Y(live.floor)); g.lineTo(box.x + box.w, Y(live.floor)); g.stroke()
    g.setLineDash([])
    if (live.snr >= snrMin()) {
      g.fillStyle = '#ff6b8a'
      g.beginPath(); g.arc(X(live.freq), Y(live.level), 4, 0, Math.PI * 2); g.fill()
      g.textAlign = 'center'
      g.fillText(`${fmtHz(live.freq, 1)} Hz`, clamp(X(live.freq), box.x + 30, box.x + box.w - 30), Math.max(box.y + 10, Y(live.level) - 8))
    }
  }
}

// ── 진동수-세기 그래프 ─────────────────────────────
function visiblePoints() {
  return runs.filter(r => r.visible).flatMap(r => r.points.map(p => ({ ...p, run: r })))
}

function autoView() {
  const pts = visiblePoints()
  const [lo, hi] = band()
  if (!pts.length) return { f0: lo, f1: hi, d0: -100, d1: -20 }
  let f0 = Infinity, f1 = -Infinity, d0 = Infinity, d1 = -Infinity
  for (const p of pts) {
    f0 = Math.min(f0, p.f); f1 = Math.max(f1, p.f)
    d0 = Math.min(d0, p.db); d1 = Math.max(d1, p.db)
  }
  const pad = Math.max(10, (f1 - f0) * 0.03)
  if (f1 - f0 < 40) { f0 -= 20; f1 += 20 }
  // 세로축은 최소 30 dB 폭 — 평평한 기록의 작은 굴곡(기기·반사)이 큰 봉우리처럼 보이지 않게
  const top = Math.ceil(d1 + 5)
  return { f0: Math.max(0, f0 - pad), f1: f1 + pad, d0: Math.min(Math.floor(d0 - 5), top - 30), d1: top }
}

let sweepBox = null
function drawSweep(cvArg) {
  const cv = cvArg || $('sweepCanvas')
  const { g, w, h } = fitCanvas(cv)
  g.fillStyle = '#0a0e15'
  g.fillRect(0, 0, w, h)
  const v = view || autoView()
  const box = { x: 44, y: 16, w: w - 56, h: h - 38 }
  sweepBox = { ...box, ...v }
  axes(g, box, v.f0, v.f1, v.d0, v.d1, { xLabel: 'Hz', yLabel: 'dB' })
  const X = f => box.x + (f - v.f0) / (v.f1 - v.f0) * box.w
  const Y = d => box.y + box.h - (d - v.d0) / (v.d1 - v.d0) * box.h
  g.save()
  g.beginPath(); g.rect(box.x, box.y, box.w, box.h); g.clip()
  for (const r of runs) {
    if (!r.visible || !r.points.length) continue
    g.strokeStyle = r.color
    g.fillStyle = r.color
    g.lineWidth = 1.6
    g.beginPath()
    let prev = null
    for (const p of r.points) {
      // 같은 스윕에서 이어지는 점만 선으로(건너뛴 구간은 끊는다)
      const join = prev && Math.abs(p.f - prev.f) < 15 && p.t - prev.t < 0.5
      join ? g.lineTo(X(p.f), Y(p.db)) : g.moveTo(X(p.f), Y(p.db))
      prev = p
    }
    g.stroke()
    if (r.points.length < 400) for (const p of r.points) g.fillRect(X(p.f) - 1, Y(p.db) - 1, 2, 2)
  }
  // 고른 피크
  g.font = 'bold 12px "Noto Sans KR", sans-serif'
  g.textAlign = 'center'
  peaks.forEach((p, i) => {
    const run = runs.find(r => r.id === p.runId)
    if (run && !run.visible) return
    const px = X(p.f)
    g.strokeStyle = 'rgba(255,255,255,.55)'
    g.setLineDash([3, 4])
    g.beginPath(); g.moveTo(px, box.y); g.lineTo(px, box.y + box.h); g.stroke()
    g.setLineDash([])
    g.fillStyle = '#fff'
    g.beginPath(); g.arc(px, Y(p.db), 4.5, 0, Math.PI * 2); g.fill()
    const label = `${i + 1}. ${fmtHz(p.f, 1)} Hz`
    const lx = clamp(px, box.x + 40, box.x + box.w - 40)
    const ly = box.y + 12 + (i % 2) * 16
    const tw = g.measureText(label).width
    g.fillStyle = 'rgba(10,14,21,.85)'
    g.fillRect(lx - tw / 2 - 4, ly - 11, tw + 8, 15)
    g.fillStyle = '#fff'
    g.fillText(label, lx, ly)
  })
  g.restore()
  if (!runs.some(r => r.points.length)) {
    g.fillStyle = '#7a8499'
    g.font = '13px "Noto Sans KR", sans-serif'
    g.textAlign = 'center'
    g.fillText('"기록 시작"을 누르고 발생기에서 스윕을 재생하세요', w / 2, h / 2)
  }
}

function pickAt(evt) {
  if (!sweepBox) return
  const rect = $('sweepCanvas').getBoundingClientRect()
  const x = evt.clientX - rect.left
  const b = sweepBox
  if (x < b.x || x > b.x + b.w) return
  const f = b.f0 + (x - b.x) / b.w * (b.f1 - b.f0)
  const win = Math.max(5, (b.f1 - b.f0) * 0.015)
  const hit = snapToLocalMax(visiblePoints(), f, win)
  if (!hit) return
  peaks.push({ runId: hit.run.id, f: hit.f, db: hit.db, n: '' })
  peaks.sort((a, c) => a.f - c.f)
  renderPeaks()
  drawSweep()
  persist()
}

// ── 기록 ───────────────────────────────────────────
/** 자동 정리(시작·끝 과도 구간, 짧은 잡음 조각 빼기) — 끄면 원본 그대로 */
function applyClean(r) {
  if (!$('cleanOn').checked) { r.points = r.raw; return }
  const cleaned = cleanRun(r.raw)
  // 정리하고 남는 게 없으면(아주 짧은 기록) 원본을 둔다
  r.points = cleaned.length ? cleaned : r.raw
}

function toggleRec() {
  if (!recording) {
    const id = runs.length ? Math.max(...runs.map(r => r.id)) + 1 : 1
    const name = $('runName').value.trim() || `기록 ${id}`
    // 기록 중에는 points가 raw(원본)와 같은 배열 — 멈출 때 정리한 곡선으로 바꾼다
    const raw = []
    current = { id, name, color: COLORS[(id - 1) % COLORS.length], visible: true, t0: ctx.currentTime, raw, points: raw }
    runs.push(current)
    recording = true
    $('recBtn').textContent = '■ 기록 멈춤'
    $('recBtn').classList.replace('primary', 'danger')
    $('runName').disabled = true
  } else {
    recording = false
    if (current && !current.raw.length) runs.splice(runs.indexOf(current), 1)
    else if (current) applyClean(current)
    current = null
    $('recBtn').textContent = '● 기록 시작'
    $('recBtn').classList.replace('danger', 'primary')
    $('runName').disabled = false
    $('runName').value = ''
  }
  renderChips()
  drawSweep()
  persist()
}

function renderChips() {
  const box = $('runChips')
  box.innerHTML = ''
  for (const r of runs) {
    const el = document.createElement('span')
    el.className = 'chip'
    el.style.opacity = r.visible ? 1 : 0.45
    el.innerHTML = `<i style="background:${r.color}"></i>`
    const name = document.createElement('span')
    name.textContent = `${r.name} (${r.points.length})${r === current ? ' · 기록 중' : ''}`
    name.style.cursor = 'pointer'
    name.title = '눌러서 보이기/숨기기'
    name.onclick = () => { r.visible = !r.visible; renderChips(); drawSweep(); persist() }
    el.appendChild(name)
    if (r !== current) {
      const del = document.createElement('button')
      del.textContent = '✕'
      del.title = '이 기록 지우기'
      del.onclick = () => {
        if (!confirm(`'${r.name}' 기록을 지울까요?`)) return
        runs.splice(runs.indexOf(r), 1)
        for (let i = peaks.length - 1; i >= 0; i--) if (peaks[i].runId === r.id) peaks.splice(i, 1)
        renderChips(); renderPeaks(); drawSweep(); persist()
      }
      el.appendChild(del)
    }
    box.appendChild(el)
  }
}

function renderPeaks() {
  const tb = $('peakRows')
  tb.innerHTML = ''
  if (!peaks.length) {
    tb.innerHTML = '<tr><td colspan="6" style="color:var(--text-dim)">그래프를 눌러 피크를 고르세요.</td></tr>'
    return
  }
  peaks.forEach((p, i) => {
    const run = runs.find(r => r.id === p.runId)
    const tr = document.createElement('tr')
    tr.innerHTML = `<td>${i + 1}</td><td><span class="chip"><i style="background:${run?.color || '#888'}"></i>${escapeHtml(run?.name || '')}</span></td>
      <td><b>${fmtHz(p.f, 1)}</b></td><td>${p.db.toFixed(1)}</td><td></td><td></td>`
    const n = document.createElement('input')
    n.type = 'number'; n.min = '1'; n.step = '1'; n.value = p.n; n.inputMode = 'numeric'
    n.placeholder = '?'
    n.oninput = () => { p.n = n.value; persist() }
    tr.children[4].appendChild(n)
    const del = document.createElement('button')
    del.className = 'small'
    del.textContent = '✕'
    del.onclick = () => { peaks.splice(i, 1); renderPeaks(); drawSweep(); persist() }
    tr.children[5].appendChild(del)
    tb.appendChild(tr)
  })
}

const escapeHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

// ── 내보내기 ───────────────────────────────────────
function exportRuns() {
  const rows = []
  for (const r of runs) for (const p of r.points) rows.push([r.name, p.t.toFixed(3), p.f.toFixed(2), p.db.toFixed(2), Number.isFinite(p.rms) ? p.rms.toFixed(2) : ''])
  if (!rows.length) return alert('저장할 기록이 없어요.')
  downloadCsv(`소리측정-${stamp()}.csv`, ['기록', '시간(s)', '진동수(Hz)', '세기(dBFS)', '전체 크기(dBFS)'], rows).catch(saveFailed)
}

function exportPeaks() {
  if (!peaks.length) return alert('고른 피크가 없어요.')
  downloadCsv(`공명후보-${stamp()}.csv`, ['번호', '기록', '진동수(Hz)', '세기(dBFS)', '모드 n'],
    peaks.map((p, i) => [i + 1, runs.find(r => r.id === p.runId)?.name || '', p.f.toFixed(2), p.db.toFixed(2), p.n])).catch(saveFailed)
}

function exportPng() {
  if (!runs.some(r => r.visible && r.points.length)) return alert('저장할 기록이 없어요. 기록을 만들고(보이게 켜 두고) 다시 눌러 주세요.')
  makeReportPng().then(b => downloadBlob(`진동수-세기-${stamp()}.png`, b)).catch(saveFailed)
}

function saveFailed(e) {
  console.error('파일 저장 실패:', e)
  const app = inAppBrowser()
  alert(app
    ? `${app} 안에서 연 화면이라 파일을 저장하지 못했어요. 오른쪽 위 메뉴 → '다른 브라우저로 열기'(Chrome·Safari)를 눌러 주세요. 측정 기록은 이 기기에 자동 저장돼 있어요.`
    : `파일을 저장하지 못했어요 (${e?.message || e}). 측정 기록은 이 기기에 자동 저장돼 있으니, 새로고침해도 남아 있어요.`)
}

// ── 자동 저장 ──────────────────────────────────────
// 기록·공명 후보를 이 기기(localStorage)에 계속 담아 둔다. 새로고침·탭 닫힘·앱 전환으로 페이지가 다시 열려도
// 그대로 불러온다. 지우는 건 학생이 [모두 지우고 새로 시작]을 누를 때뿐.
const SAVE_KEY = 'soundMeter.session.v1'
let lastSaved = 0
let saveWarned = false

function serialize(withRaw) {
  const pack = arr => arr.map(p => [+p.t.toFixed(3), +p.f.toFixed(2), +p.db.toFixed(2), Number.isFinite(p.rms) ? +p.rms.toFixed(1) : null])
  return JSON.stringify({
    v: 1, savedAt: Date.now(),
    runs: runs.map(r => ({ id: r.id, name: r.name, color: r.color, visible: r.visible, raw: pack(withRaw ? r.raw : r.points) })),
    peaks: peaks.map(p => ({ runId: p.runId, f: p.f, db: p.db, n: p.n }))
  })
}

const saveListeners = [] // 과제 연결(soundBridge.js)이 DB 저장에 쓴다
function persist() {
  lastSaved = performance.now()
  for (const fn of saveListeners) { try { fn() } catch (e) { console.warn(e) } }
  try {
    if (!runs.length && !peaks.length) { localStorage.removeItem(SAVE_KEY); return }
    try {
      localStorage.setItem(SAVE_KEY, serialize(true))
    } catch {
      localStorage.setItem(SAVE_KEY, serialize(false)) // 공간이 모자라면 정리된 곡선만
    }
  } catch (e) {
    console.warn('자동 저장 실패:', e)
    if (!saveWarned) {
      saveWarned = true
      info('⚠ 이 기기에 자동 저장을 하지 못했어요(저장 공간 부족 또는 시크릿 모드). 측정이 끝나면 꼭 "기록 CSV 저장"이나 과제 제출을 해 주세요.', 'warn')
    }
  }
}

/** 서버(DB)에 저장했던 기록 불러오기 — 이 기기에 기록이 없을 때만 */
function loadSnapshot(data) {
  if (recording || runs.length || !data?.runs?.length) return false
  for (const r of data.runs) {
    const pts = (r.f || []).map((f, i) => ({ t: r.t?.[i] ?? i * 0.01, f, db: r.db[i], rms: NaN }))
    runs.push({ id: r.id, name: r.name, color: r.color, visible: r.visible !== false, t0: 0, raw: pts, points: pts })
  }
  for (const p of data.peaks || []) if (runs.some(r => r.id === p.runId)) peaks.push({ runId: p.runId, f: p.f, db: p.db, n: p.n ?? '' })
  const when = data.savedAt ? new Date(data.savedAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''
  $('restoreText').textContent = `과제 계정에 저장된 기록 ${runs.length}개, 공명 후보 ${peaks.length}개를 불러왔어요${when ? ` (${when} 저장)` : ''}.`
  $('restoreInfo').classList.remove('hidden')
  view = null
  persist()
  renderChips(); renderPeaks(); drawSweep()
  return true
}

function restore() {
  let data
  try { data = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null') } catch { data = null }
  if (!data?.runs?.length) return
  for (const r of data.runs) {
    const raw = (r.raw || []).map(([t, f, db, rms]) => ({ t, f, db, rms: rms ?? NaN }))
    const run = { id: r.id, name: r.name, color: r.color, visible: r.visible !== false, t0: 0, raw, points: raw }
    applyClean(run)
    runs.push(run)
  }
  for (const p of data.peaks || []) if (runs.some(r => r.id === p.runId)) peaks.push({ ...p })
  const when = new Date(data.savedAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  $('restoreText').textContent = `이 기기에 저장된 기록 ${runs.length}개, 공명 후보 ${peaks.length}개를 불러왔어요 (${when} 저장).`
  $('restoreInfo').classList.remove('hidden')
}

function resetAll() {
  if (recording) return alert('기록을 먼저 멈춰 주세요.')
  if (!confirm('기록과 공명 후보를 모두 지우고 새로 시작할까요? 되돌릴 수 없어요.')) return
  runs.length = 0
  peaks.length = 0
  view = null
  persist()
  $('restoreInfo').classList.add('hidden')
  renderChips(); renderPeaks(); drawSweep()
}

/** 보고서·저장용 그래프 이미지(1100×520, 범례 포함) */
function makeReportPng() {
  const cv = document.createElement('canvas')
  cv.setAttribute('height', '520')
  cv.style.width = '1100px'
  cv.style.position = 'fixed'
  cv.style.left = '-9999px'
  document.body.appendChild(cv)
  Object.defineProperty(cv, 'clientWidth', { value: 1100 })
  drawSweep(cv)
  // 범례
  const g = cv.getContext('2d')
  g.font = '13px "Noto Sans KR", sans-serif'
  let x = 60
  for (const r of runs.filter(r => r.visible && r.points.length)) {
    g.fillStyle = r.color
    g.fillRect(x, 26, 14, 4)
    g.fillStyle = '#e6eaf4'
    g.textAlign = 'left'
    g.fillText(r.name, x + 20, 32)
    x += g.measureText(r.name).width + 44
  }
  return new Promise(resolve => cv.toBlob(b => { cv.remove(); drawSweep(); resolve(b) }, 'image/png'))
}

// ── 화면 연결 ──────────────────────────────────────
$('micBtn').onclick = () => (analyser ? stopMic() : startMic())
$('recBtn').onclick = toggleRec
$('sweepCanvas').addEventListener('click', pickAt)
$('fitBtn').onclick = () => { view = null; drawSweep() }
$('suggestBtn').onclick = () => {
  const pts = visiblePoints()
  if (!pts.length) return alert('먼저 기록을 만들어 주세요.')
  const found = suggestPeaks(pts)
  if (!found.length) return alert('뚜렷한 피크를 찾지 못했어요. 직접 그래프를 눌러 골라 보세요.')
  for (const p of found) {
    if (peaks.some(q => Math.abs(q.f - p.f) < 10)) continue
    peaks.push({ runId: p.run.id, f: p.f, db: p.db, n: '' })
  }
  peaks.sort((a, c) => a.f - c.f)
  renderPeaks(); drawSweep(); persist()
}
$('csvBtn').onclick = exportRuns
$('peaksCsvBtn').onclick = exportPeaks
$('pngBtn').onclick = exportPng
$('clearPeaksBtn').onclick = () => { if (peaks.length && confirm('고른 피크를 모두 지울까요?')) { peaks.length = 0; renderPeaks(); drawSweep(); persist() } }
$('cleanOn').addEventListener('change', () => {
  for (const r of runs) if (r !== current) applyClean(r)
  renderChips(); drawSweep()
})
$('resetBtn').onclick = resetAll
// 화면을 떠나거나 다른 앱으로 넘어갈 때도 한 번 더 저장(휴대폰은 숨겨진 탭을 말없이 닫기도 한다)
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') persist() })
window.addEventListener('pagehide', persist)
for (const id of ['bandLo', 'bandHi']) $(id).addEventListener('change', () => { drawSpectrum(); if (!runs.length) drawSweep() })
window.addEventListener('resize', () => { drawSpectrum(); drawSweep() })
let leaveOk = false // 과제에 제출한 뒤 작성 화면으로 돌아갈 때는 '나가시겠어요?'를 묻지 않는다
window.addEventListener('beforeunload', e => { if (!leaveOk && runs.some(r => r.points.length)) { e.preventDefault(); e.returnValue = '' } })

restore()
renderChips()
renderPeaks()
drawSpectrum()
drawSweep()
{
  const app = inAppBrowser()
  if (app) info(`⚠ ${app} 안에서 열렸어요. 이 화면에서는 마이크나 파일 저장이 안 될 수 있어요. 메뉴 → '다른 브라우저로 열기'(Chrome·Safari)를 눌러 주세요.`, 'warn')
}

/**
 * 과제 제출(soundBridge.js)과 테스트가 쓰는 창구.
 * submission(): 보이는 기록을 1 Hz 칸마다 최댓값으로 줄인 곡선 + 공명 후보 + 그래프 이미지
 */
window.__soundMeter = {
  runs, peaks,
  get live() { return live },
  get recording() { return recording },
  allowLeave() { leaveOk = true },
  /** 저장할 때마다 불린다(기록 중엔 3초마다) */
  onSave(fn) { saveListeners.push(fn) },
  /** DB 저장용: 기록마다 정리된 점(시간 순)을 평행 배열로 + 공명 후보 */
  snapshot() {
    return {
      runs: runs.filter(r => r !== current && r.points.length).map(r => ({
        id: r.id, name: r.name, color: r.color, visible: r.visible,
        t: r.points.map(p => +p.t.toFixed(2)), f: r.points.map(p => +p.f.toFixed(1)), db: r.points.map(p => +p.db.toFixed(1))
      })),
      peaks: peaks.map(p => ({ runId: p.runId, f: +p.f.toFixed(2), db: +p.db.toFixed(2), n: String(p.n ?? '') }))
    }
  },
  loadSnapshot,
  async submission() {
    const shown = runs.filter(r => r.visible && r.points.length)
    return {
      runs: shown.map(r => ({ name: r.name, color: r.color, points: envelope(r.points, 1).slice(0, 3000) })),
      peaks: peaks.filter(p => shown.some(r => r.id === p.runId))
        .map(p => ({ f: p.f, db: p.db, n: p.n, run: runs.find(r => r.id === p.runId)?.name || '' })),
      band: band(),
      pngBlob: await makeReportPng()
    }
  }
}
