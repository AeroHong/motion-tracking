// analysis.js — 측정기의 계산(화면과 분리해 node에서도 시험할 수 있게)

/**
 * 스펙트럼(dB 배열)에서 [lo, hi] Hz 안의 가장 센 성분 — 꼭짓점 포물선 보간으로 칸 간격보다 정밀하게.
 * @param {Float32Array|number[]} db getFloatFrequencyData 결과(칸 i = i·binHz)
 * @returns {{freq:number, level:number, floor:number, snr:number}|null}
 */
export function findPeak(db, binHz, lo, hi) {
  const n = db.length
  const i0 = Math.max(1, Math.ceil(lo / binHz))
  const i1 = Math.min(n - 2, Math.floor(hi / binHz))
  if (i1 <= i0) return null
  let best = i0
  for (let i = i0 + 1; i <= i1; i++) if (db[i] > db[best]) best = i
  const a = db[best - 1], b = db[best], c = db[best + 1]
  if (!Number.isFinite(b)) return null
  let p = 0
  const den = a - 2 * b + c
  if (Number.isFinite(a) && Number.isFinite(c) && den < 0) p = Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den))
  const level = b - 0.25 * (a - c) * p
  const floor = bandMedian(db, i0, i1)
  return { freq: (best + p) * binHz, level, floor, snr: level - floor }
}

/** 대역의 중앙값 — 주변 소음 수준(띄엄띄엄 뽑아 빠르게) */
export function bandMedian(db, i0, i1) {
  const step = Math.max(1, Math.floor((i1 - i0) / 200))
  const vals = []
  for (let i = i0; i <= i1; i += step) if (Number.isFinite(db[i])) vals.push(db[i])
  if (!vals.length) return -Infinity
  vals.sort((x, y) => x - y)
  return vals[Math.floor(vals.length / 2)]
}

export function rmsDb(samples) {
  let s = 0
  for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i]
  const rms = Math.sqrt(s / samples.length)
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity
}

/**
 * 그래프를 누른 곳 근처(±win Hz)에서 가장 높은 점 — 학생이 고른 피크를 꼭대기로 맞춰 준다.
 * @param {Array<{f:number, db:number}>} points
 */
export function snapToLocalMax(points, f, win) {
  let best = null
  for (const p of points) {
    if (Math.abs(p.f - f) > win) continue
    if (!best || p.db > best.db) best = p
  }
  return best
}

/**
 * 점들을 진동수 칸(binHz)마다 최댓값으로 모은 곡선 — 올림·내림·여러 번 스윕한 기록을 한 줄로.
 * @returns {Array<{f:number, db:number}>} 진동수 순
 */
export function envelope(points, binHz) {
  const m = new Map()
  for (const p of points) {
    const k = Math.round(p.f / binHz)
    const cur = m.get(k)
    if (!cur || p.db > cur.db) m.set(k, p)
  }
  return [...m.values()].sort((a, b) => a.f - b.f)
}

/**
 * 피크 후보 추천 — 곡선에서 주변(±spanHz)보다 prominence dB 이상 높은 꼭대기.
 * 학생의 해석을 대신하지 않도록 버튼을 눌렀을 때만 쓴다.
 */
export function suggestPeaks(points, { binHz = 3, spanHz = 40, prominence = 6, minGapHz = 30 } = {}) {
  const env = envelope(points, binHz)
  const found = []
  for (let i = 0; i < env.length; i++) {
    const p = env[i]
    let isMax = true
    let lowest = p.db
    for (let j = i - 1; j >= 0 && p.f - env[j].f <= spanHz; j--) {
      if (env[j].db > p.db) { isMax = false; break }
      lowest = Math.min(lowest, env[j].db)
    }
    if (!isMax) continue
    let lowestR = p.db
    for (let j = i + 1; j < env.length && env[j].f - p.f <= spanHz; j++) {
      if (env[j].db > p.db) { isMax = false; break }
      lowestR = Math.min(lowestR, env[j].db)
    }
    if (!isMax) continue
    // 양쪽 모두 충분히 내려가야 꼭대기로 본다
    if (p.db - Math.max(lowest, lowestR) < prominence) continue
    if (found.length && p.f - found[found.length - 1].f < minGapHz) {
      if (p.db > found[found.length - 1].db) found[found.length - 1] = p
      continue
    }
    found.push(p)
  }
  return found
}

/**
 * 기록 정리 — 스윕 곡선만 남긴다.
 *  · 점들을 이어지는 구간으로 나눈다(진동수 차 < gapHz, 시간 차 < gapT).
 *  · 구간마다 시작·끝 trim초를 자른다 — 소리가 켜지고 꺼지는 순간에는 FFT 창에 소리가 일부만 들어가
 *    진동수는 그대로인데 세기만 오르내리는 세로줄이 생긴다.
 *  · trim 뒤에 minDur초보다 짧은 조각(말소리·잡음)은 버린다.
 * @param {Array<{t,f,db}>} points 시간 순
 */
export function cleanRun(points, { gapHz = 15, gapT = 0.3, trim = 0.2, minDur = 1 } = {}) {
  const segs = []
  let seg = []
  for (const p of points) {
    const prev = seg[seg.length - 1]
    if (prev && (Math.abs(p.f - prev.f) >= gapHz || p.t - prev.t >= gapT)) { segs.push(seg); seg = [] }
    seg.push(p)
  }
  if (seg.length) segs.push(seg)
  const out = []
  for (const s of segs) {
    const t0 = s[0].t + trim
    const t1 = s[s.length - 1].t - trim
    if (t1 - t0 < minDur) continue
    for (const p of s) if (p.t >= t0 && p.t <= t1) out.push(p)
  }
  return out
}
