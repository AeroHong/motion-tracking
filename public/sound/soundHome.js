// soundHome.js — 소리 실험 첫 화면
// essay 작성 화면의 [실험 시작]은 /sound/?assignment=…&mode=resonance&return=… 로 들어온다.
// 과제 연결 정보를 이 탭(sessionStorage)에 담아 두고 모둠 임무(발생기·측정기)를 고르게 한다.
// 측정기는 같은 탭에서 열리므로 저장된 연결 정보를 그대로 읽어 과제 제출 모드가 된다.
import { readBridgeParams, SOUND_BRIDGE, clearBridge } from '../js/essayBridge.js'

const $ = id => document.getElementById(id)
const bridge = readBridgeParams(SOUND_BRIDGE)

if (bridge) {
  $('roleView').classList.remove('hidden')
  $('plainView').classList.add('hidden')
  $('plainHint').classList.add('hidden')
  $('roleUnlink').addEventListener('click', e => {
    e.preventDefault()
    clearBridge()
    location.reload()
  })
}
