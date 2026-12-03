// common.js — 소리 발생기·측정기 공용 도우미

/** 화면 꺼짐 막기 (지원하는 브라우저만) — 실험 중 화면이 꺼지면 소리·측정이 멈춘다 */
export function createWakeLock() {
  let lock = null
  let wanted = false
  async function acquire() {
    if (!wanted || !('wakeLock' in navigator) || lock) return
    try {
      lock = await navigator.wakeLock.request('screen')
      lock.addEventListener('release', () => { lock = null })
    } catch { /* 저전력 모드 등에서 거절될 수 있음 — 무시 */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') acquire() })
  return {
    on() { wanted = true; acquire() },
    off() { wanted = false; lock?.release().catch(() => {}); lock = null }
  }
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

export function fmtHz(f, digits = 1) {
  if (!Number.isFinite(f)) return '—'
  return f.toFixed(digits)
}

/** CSV 다운로드 — 엑셀에서 한글이 안 깨지게 BOM을 붙인다 */
export function downloadCsv(filename, header, rows) {
  const esc = v => {
    const s = v == null ? '' : String(v)
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const text = [header, ...rows].map(r => r.map(esc).join(',')).join('\r\n')
  downloadBlob(filename, new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' }))
}

export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

export function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}
