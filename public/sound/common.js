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
  return downloadBlob(filename, new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' }))
}

/** 아이폰·아이패드(사파리) — 내려받기 전에 '다운로드할까요?'를 묻는다 */
export const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

/** 카카오톡·네이버 등 앱 안 브라우저 — 파일 내려받기가 막히거나 조용히 실패한다 */
export const inAppBrowser = () => {
  const ua = navigator.userAgent
  const hit = /KAKAOTALK|NAVER\(inapp|Line\/|Instagram|FBAN|FBAV|DaumApps|everytimeApp|BAND\//i.exec(ua)
  return hit ? hit[0].replace(/[\/(].*$/, '') : ''
}

/**
 * 파일 저장. 아이폰은 공유 시트(파일에 저장·사진 저장)로, 나머지는 내려받기로.
 * 실패하면 예외를 던진다 — 부르는 쪽이 안내한다.
 */
export async function downloadBlob(filename, blob) {
  if (!blob) throw new Error('파일을 만들지 못했어요.')
  if (isIOS() && navigator.canShare) {
    const file = new File([blob], filename, { type: blob.type })
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename })
        return
      } catch (e) {
        if (e?.name === 'AbortError') return // 공유 시트를 닫음
        // 공유가 안 되면 아래 내려받기로
      }
    }
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  // 사파리는 '다운로드할까요?'에 답하는 동안에도 주소가 살아 있어야 한다 — 넉넉히 1분 뒤에 푼다
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

export function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}
