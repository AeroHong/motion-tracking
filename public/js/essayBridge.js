// essayBridge.js — essay-platform(서술형·보고서 과제 플랫폼) 연결
//
// 학생이 essay-platform 작성 화면의 [실험 시작]을 누르면
//   https://motion-tracking.web.app/?assignment=<aid>&mode=free&return=<작성 화면 URL>
// 로 들어온다. 이 모듈은 그 과제 정보를 들고 있다가, 분석이 끝나면 결과(PNG + 측정 데이터 +
// 회귀값)를 essay-platform의 Firebase 프로젝트(equipotential-surface)에 직접 써 넣는다.
//   Firestore: experimentResults/{aid}__{essayUid}
//   Storage:   experimentResults/{essayUid}/{aid}/report.png
// 두 프로젝트의 uid가 서로 달라서 essay 프로젝트 계정으로 한 번 더 로그인해야 한다(같은 구글
// 계정을 login_hint로 넘겨 계정 선택만 하면 된다). 잠금(보고서 제출·과제 마감)은
// essay 쪽 firestore.rules가 강제하므로 여기서는 안내 문구만 맞춘다.

import { initializeApp }   from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js';
import { getAuth, signInWithPopup, GoogleAuthProvider, onAuthStateChanged, signOut }
                            from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js';
import { getFirestore, doc, getDoc, setDoc, serverTimestamp, increment, collection, query, where, getDocs }
                            from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js';
import { getStorage, ref, uploadBytes, getDownloadURL }
                            from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-storage.js';

// essay-platform/src/firebase.js와 같은 공개 설정 (보안은 essay 쪽 rules가 담당)
const ESSAY_CONFIG = {
  apiKey:            'AIzaSyAKp3ooZkJPJE-SZrL6srfmmuWIFafAayY',
  // 학교망이 *.firebaseapp.com을 막는 경우가 있어, 과제 계정 로그인 창도 essay 호스팅 주소에서 연다.
  // (equipotential-surface의 'Web client (auto created by Google Service)'에
  //  https://essay-hck.web.app/__/auth/handler 가 리디렉션 URI로 등록되어 있어야 한다)
  authDomain:        'essay-hck.web.app',
  projectId:         'equipotential-surface',
  storageBucket:     'equipotential-surface.firebasestorage.app',
  messagingSenderId: '60344638100',
  appId:             '1:60344638100:web:ee101c5cf8b67c86d2b281',
};

// return 파라미터로 받아줄 주소 — 이 목록 밖으로는 돌려보내지 않는다(오픈 리다이렉트 방지)
const ESSAY_ORIGINS = [
  'https://essay-hck.web.app',
  'https://essay-hck.firebaseapp.com',
  'http://localhost:5173',
];

const STORAGE_KEY = 'essayBridge';
const SUPPORTED_MODES = ['free'];
// 소리 측정기(/sound/meter.html)는 따로 보관한다 — 같은 탭에서 영상 분석 앱을 열어도 과제가 섞이지 않게
export const SOUND_BRIDGE = { modes: ['resonance'], storageKey: 'essayBridgeSound' };

let essayApp = null, essayAuth = null, essayDb = null, essayStorage = null;
let bridge = null;      // { assignmentId, mode, returnUrl }
let assignment = null;  // essayAssignments 문서

// ─── 파라미터 ───────────────────────────────────────────────
function _safeReturnUrl(raw) {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return ESSAY_ORIGINS.includes(u.origin) && u.pathname.startsWith('/write/') ? u.href : null;
  } catch { return null; }
}

/**
 * URL 파라미터에서 과제 연결 정보를 읽는다. 읽은 뒤에는 주소창에서 지우고 sessionStorage에
 * 보관한다 — SW 자동 새로고침이나 강제 새로고침(?_r=) 뒤에도 과제 연결이 유지되게.
 * @returns {{assignmentId, mode, returnUrl}|null}
 */
export function readBridgeParams({ modes = SUPPORTED_MODES, storageKey = STORAGE_KEY } = {}) {
  _storageKey = storageKey;
  const p = new URLSearchParams(location.search);
  const aid = p.get('assignment');
  if (aid && /^[A-Za-z0-9_-]{1,64}$/.test(aid)) {
    const mode = modes.includes(p.get('mode')) ? p.get('mode') : modes[0];
    bridge = { assignmentId: aid, mode, returnUrl: _safeReturnUrl(p.get('return')) };
    try { sessionStorage.setItem(storageKey, JSON.stringify(bridge)); } catch { /* 저장 불가 환경 */ }
    history.replaceState(null, '', location.pathname);
    return bridge;
  }
  try { bridge = JSON.parse(sessionStorage.getItem(storageKey) || 'null'); } catch { bridge = null; }
  return bridge;
}
let _storageKey = STORAGE_KEY;

export function getBridge() { return bridge; }

/** 과제 연결 해제 — 이 탭에서 다시 일반 모드로 쓰고 싶을 때 */
export function clearBridge() {
  bridge = null; assignment = null;
  try { sessionStorage.removeItem(_storageKey); } catch { /* 무시 */ }
}

// ─── essay 프로젝트 연결 ─────────────────────────────────────
function _ensureApp() {
  if (essayApp) return;
  essayApp     = initializeApp(ESSAY_CONFIG, 'essay');
  essayAuth    = getAuth(essayApp);
  essayDb      = getFirestore(essayApp);
  essayStorage = getStorage(essayApp);
}

/** essay 계정 로그인 상태 변화를 구독한다. 첫 콜백은 저장된 로그인 복원 직후 온다. */
export function onEssayAuthChanged(cb) {
  _ensureApp();
  return onAuthStateChanged(essayAuth, cb);
}

export function getEssayUser() { return essayAuth?.currentUser || null; }

/**
 * essay 프로젝트 계정으로 로그인. 팝업 차단을 피하려면 클릭 핸들러 안에서 await 없이 바로
 * 불러야 한다. Motion Tracker에 로그인한 계정을 login_hint로 넘긴다.
 */
export async function essayLogin(hintEmail) {
  _ensureApp();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters(hintEmail ? { login_hint: hintEmail, prompt: 'select_account' } : { prompt: 'select_account' });
  const res = await signInWithPopup(essayAuth, provider);
  return res.user;
}

// 과제 계정 연결 실패 원인을 한국어로 (auth.js의 LOGIN_ERRORS와 같은 방식)
const ESSAY_LOGIN_ERRORS = {
  'auth/popup-blocked':          '로그인 창이 차단되었습니다. 브라우저 주소창 오른쪽의 팝업 차단 아이콘에서 허용한 뒤 다시 눌러 주세요.',
  'auth/network-request-failed': '네트워크 연결에 실패했습니다. 와이파이나 학교망 상태를 확인해 주세요.',
  'auth/unauthorized-domain':    '이 주소에서는 과제 계정 연결이 허용되지 않았습니다. motion-tracking.web.app 으로 접속해 주세요.',
  'auth/internal-error':         '로그인 처리 중 오류가 났습니다. 잠시 뒤 다시 시도해 주세요.',
};

/** 사용자가 창을 닫은 경우는 null, 그 밖에는 보여 줄 오류 문구 */
export function essayLoginErrorMessage(e) {
  if (e?.code === 'auth/popup-closed-by-user' || e?.code === 'auth/cancelled-popup-request') return null;
  const msg = ESSAY_LOGIN_ERRORS[e?.code] || '과제 계정 연결에 실패했습니다. 다시 시도해 주세요.';
  return `${msg}\n\n(오류 코드: ${e?.code || e?.message || '알 수 없음'} · ${location.hostname})`;
}

export async function essayLogout() {
  if (essayAuth) await signOut(essayAuth);
}

/** 과제 문서(제목·마감·상태·작성 교사)를 읽는다. 로그인 후에만 읽을 수 있다. */
export async function loadAssignment() {
  if (!bridge || !getEssayUser()) return null;
  const snap = await getDoc(doc(essayDb, 'essayAssignments', bridge.assignmentId));
  assignment = snap.exists() ? { id: snap.id, ...snap.data() } : null;
  return assignment;
}

export function getAssignment() { return assignment; }

/**
 * essay 쪽 사용자 이름에서 학번·이름을 뽑는다. 개인 계정은 "10305-홍길동" 형식으로
 * 저장되어 있고(essay-platform services/users.js), 학교 계정은 구글 표시 이름 그대로다.
 * @returns {Promise<{studentId: string, name: string}>}
 */
export async function getStudentIdentity() {
  const user = getEssayUser();
  if (!user) return { studentId: '', name: '' };
  let raw = user.displayName || '';
  try {
    const snap = await getDoc(doc(essayDb, 'users', user.uid));
    if (snap.exists() && snap.data().name) raw = snap.data().name;
  } catch { /* 문서가 없거나 권한 없음 — 표시 이름 사용 */ }
  const m = raw.match(/^(\d{5})\s*[-_ ]?\s*(.+)$/);
  return m ? { studentId: m[1], name: m[2].trim() } : { studentId: '', name: raw.trim() };
}

/** 이 학생의 기존 실험 결과 (없으면 null) */
export async function getMyResult() {
  const user = getEssayUser();
  if (!bridge || !user) return null;
  const snap = await getDoc(doc(essayDb, 'experimentResults', `${bridge.assignmentId}__${user.uid}`));
  return snap.exists() ? snap.data() : null;
}

/**
 * 분석 결과 제출. Storage 업로드 → Firestore 문서 저장(덮어쓰기, 제출 횟수 누적).
 * @param {object} r { pngBlob, trackBlob, layout, studentName, motionLabel, unit, data, fit, calibration, origin, fps }
 */
export async function submitExperimentResult(r) {
  const user = getEssayUser();
  if (!bridge || !user) throw new Error('과제 계정에 로그인해야 합니다.');
  if (!assignment) await loadAssignment();
  if (!assignment) throw new Error('과제를 찾을 수 없습니다. 선생님께 링크를 확인해 달라고 하세요.');
  if (assignment.status === 'closed') throw new Error('마감된 과제라 실험 결과를 제출할 수 없습니다.');

  const aid  = bridge.assignmentId;
  const path = `experimentResults/${user.uid}/${aid}/report.png`;
  // 서버 규칙이 어차피 막지만, 업로드 전에 먼저 확인해 알기 쉬운 안내를 띄운다
  const sub = await getDoc(doc(essayDb, 'essaySubmissions', `${aid}__${user.uid}`)).catch(() => null);
  if (sub?.exists() && sub.data().status === 'submitted') {
    throw new Error('보고서를 이미 제출해서 실험 결과를 바꿀 수 없습니다.\n수정이 필요하면 선생님께 "재열기"를 요청하세요.');
  }
  try {

    const objRef = ref(essayStorage, path);
    await uploadBytes(objRef, r.pngBlob, { contentType: 'image/png' });
    const pngUrl = await getDownloadURL(objRef);

    // 웹 보고서용 궤적 이미지 (영상 위에 점을 찍은 부분)
    let trackPngPath = null, trackPngUrl = null;
    if (r.trackBlob) {
      trackPngPath = `experimentResults/${user.uid}/${aid}/track.png`;
      const trackRef = ref(essayStorage, trackPngPath);
      await uploadBytes(trackRef, r.trackBlob, { contentType: 'image/png' });
      trackPngUrl = await getDownloadURL(trackRef);
    }

    const docRef = doc(essayDb, 'experimentResults', `${aid}__${user.uid}`);
    const exists = (await getDoc(docRef)).exists();
    const c = r.calibration;
    await setDoc(docRef, {
      assignmentId: aid,
      studentUid:   user.uid,
      teacherUid:   assignment.createdBy,
      studentName:  r.studentName || user.displayName || '',
      studentEmail: (user.email || '').toLowerCase(),
      tool:         'motion-tracker',
      mode:         bridge.mode,
      motionLabel:  r.motionLabel || '',
      unit:         r.unit,
      pngPath:      path,
      pngUrl,
      // 결과 화면 배치 그대로의 웹 보고서 (essay ExperimentReport.jsx)
      reportVersion: r.layout ? 2 : 1,
      layout:        r.layout || null,
      trackPngPath,
      trackPngUrl,
      calib: c?.isCalibrated
        ? { scale: c.scale, realLengthCm: c.realLengthCm, pxDist: c.pixelDistance }
        : null,
      origin: r.origin || null,
      fps:    r.fps || null,
      dt:     r.fps ? 1 / r.fps : null,
      points: r.data.map(p => ({
        t: +(p.relTSec?.toFixed(4) ?? 0),
        x: +(p.relXCm?.toFixed(3)  ?? 0),
        y: +(p.relYCm?.toFixed(3)  ?? 0),
      })),
      fit: r.fit || null,
      attemptCount: increment(1),
      updatedAt:    serverTimestamp(),
      ...(exists ? {} : { createdAt: serverTimestamp() }),
    }, { merge: true });
  } catch (e) {
    if (e?.code === 'permission-denied' || e?.code === 'storage/unauthorized') {
      throw new Error('보고서를 이미 제출했거나 과제가 마감되어 실험 결과를 바꿀 수 없습니다.\n수정이 필요하면 선생님께 "재열기"를 요청하세요.');
    }
    throw e;
  }
}

/**
 * 소리 측정기 결과 제출 — 진동수-세기 그래프 PNG + 기록 곡선(줄인 것) + 공명 후보.
 * 같은 문서(experimentResults/{aid}__{uid})·같은 잠금 규칙을 쓰고 tool로 구분한다.
 * @param {{pngBlob: Blob, studentName: string, runs: Array<{name, color, points: Array<{f, db}>}>,
 *          peaks: Array<{f, db, n, run}>, band: number[]}} r
 */
export async function submitSoundResult(r) {
  const user = getEssayUser();
  if (!bridge || !user) throw new Error('과제 계정에 로그인해야 합니다.');
  if (!assignment) await loadAssignment();
  if (!assignment) throw new Error('과제를 찾을 수 없습니다. 선생님께 링크를 확인해 달라고 하세요.');
  if (assignment.status === 'closed') throw new Error('마감된 과제라 실험 결과를 제출할 수 없습니다.');

  const aid  = bridge.assignmentId;
  const path = `experimentResults/${user.uid}/${aid}/report.png`;
  const sub = await getDoc(doc(essayDb, 'essaySubmissions', `${aid}__${user.uid}`)).catch(() => null);
  if (sub?.exists() && sub.data().status === 'submitted') {
    throw new Error('보고서를 이미 제출해서 실험 결과를 바꿀 수 없습니다.\n수정이 필요하면 선생님께 "재열기"를 요청하세요.');
  }
  try {
    const objRef = ref(essayStorage, path);
    await uploadBytes(objRef, r.pngBlob, { contentType: 'image/png' });
    const pngUrl = await getDownloadURL(objRef);
    const docRef = doc(essayDb, 'experimentResults', `${aid}__${user.uid}`);
    const exists = (await getDoc(docRef)).exists();
    await setDoc(docRef, {
      assignmentId: aid,
      studentUid:   user.uid,
      teacherUid:   assignment.createdBy,
      studentName:  r.studentName || user.displayName || '',
      studentEmail: (user.email || '').toLowerCase(),
      tool:         'sound-lab',
      mode:         bridge.mode,
      pngPath:      path,
      pngUrl,
      reportVersion: 1,
      layout:       null,
      band:         r.band || null,
      runs: r.runs.map(run => ({
        name: run.name, color: run.color,
        points: run.points.map(p => ({ f: +p.f.toFixed(2), db: +p.db.toFixed(2) })),
      })),
      peaks: r.peaks.map(p => ({
        f: +p.f.toFixed(2), db: +p.db.toFixed(2), run: p.run || '',
        n: Number.isFinite(Number(p.n)) && String(p.n).trim() !== '' ? Number(p.n) : null,
      })),
      attemptCount: increment(1),
      updatedAt:    serverTimestamp(),
      ...(exists ? {} : { createdAt: serverTimestamp() }),
    }, { merge: true });
  } catch (e) {
    if (e?.code === 'permission-denied' || e?.code === 'storage/unauthorized') {
      throw new Error('보고서를 이미 제출했거나 과제가 마감되어 실험 결과를 바꿀 수 없습니다.\n수정이 필요하면 선생님께 "재열기"를 요청하세요.');
    }
    throw e;
  }
}

// ─── 모둠 결과 공유(소리 측정기) ──────────────────────────────
// 모둠에 측정 기기가 한 대라, 공동 데이터를 쓰는 배정이면 결과를 모둠 문서
// essayTeamResults/{aid}__{setId}__{team}에 낸다 — 같은 반·모둠 학생 보고서에 모두 들어간다
// (essay services/teamResults.js). 같은 반이 함께 읽는 문서라 이메일은 넣지 않는다.

/** essay utils/emailHash.js와 똑같은 계산 — 공동 데이터 명단의 emailHash와 대조한다 */
export async function essayEmailHash(email) {
  const norm = String(email || '').trim().toLowerCase();
  if (!norm) return '';
  const bytes = new TextEncoder().encode(`essay-data:${norm}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** 이 배정의 공동 데이터 반 목록 [{id, label, members, status}] (반 이름 순) */
export async function loadDataSets() {
  if (!bridge || !getEssayUser()) return [];
  const snap = await getDocs(query(collection(essayDb, 'essayDataSets'), where('assignmentId', '==', bridge.assignmentId)));
  const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  list.sort((a, b) => (a.label || '').localeCompare(b.label || '', 'ko', { numeric: true }));
  return list;
}

/** 내 반·모둠 찾기 — 이메일 해시 > 학번 > 이름(한 명일 때) 순 (essay findMember와 같은 규칙) */
export function findMyTeam(sets, me) {
  for (const s of sets || []) {
    const list = Object.values(s.members || {}).filter(m => m.team && !m.missing);
    let m = me.emailHash ? list.find(x => x.emailHash && x.emailHash === me.emailHash) : null;
    if (!m && me.no) m = list.find(x => x.no && x.no === me.no);
    if (!m && me.name) {
      const hits = list.filter(x => x.name === me.name);
      if (hits.length === 1) m = hits[0];
    }
    if (m) return { setId: s.id, team: m.team };
  }
  return null;
}

// ─── 측정값 자동 저장(소리 측정기) ────────────────────────────
// 제출 전 측정값이 날아가지 않게 과제 계정의 임시 문서 essaySoundDrafts/{aid}__{uid}에 계속 덮어쓴다.
// 그래프는 (시간, 진동수, 세기) 점이라 평행 숫자 배열로 넣는다(Firestore는 배열 안 배열 불가).
// 문서 한도 1 MiB — 넘칠 것 같으면 점을 솎아 낸다.
const DRAFT_LIMIT = 800 * 1024;

function _thin(snapshot) {
  let data = snapshot;
  for (let step = 2; JSON.stringify(data).length > DRAFT_LIMIT && step <= 64; step *= 2) {
    data = {
      ...snapshot,
      runs: snapshot.runs.map(r => {
        const keep = (_, i) => i % step === 0;
        return { ...r, t: r.t.filter(keep), f: r.f.filter(keep), db: r.db.filter(keep) };
      }),
    };
  }
  return data;
}

export async function saveSoundDraft(snapshot) {
  const user = getEssayUser();
  if (!bridge || !user) return false;
  if (!assignment) await loadAssignment();
  if (!assignment) return false;
  const data = _thin(snapshot);
  await setDoc(doc(essayDb, 'essaySoundDrafts', `${bridge.assignmentId}__${user.uid}`), {
    assignmentId: bridge.assignmentId,
    uid:          user.uid,
    teacherUid:   assignment.createdBy,
    runs:         data.runs,
    peaks:        data.peaks,
    updatedAt:    serverTimestamp(),
  });
  return true;
}

export async function loadSoundDraft() {
  const user = getEssayUser();
  if (!bridge || !user) return null;
  const snap = await getDoc(doc(essayDb, 'essaySoundDrafts', `${bridge.assignmentId}__${user.uid}`));
  if (!snap.exists()) return null;
  const d = snap.data();
  return { ...d, savedAt: d.updatedAt?.toMillis?.() || null };
}

/** 이 모둠이 이미 낸 결과(없으면 null) — '이미 ○○가 냈어요' 안내용 */
export async function getTeamResult(setId, team) {
  if (!bridge || !getEssayUser() || !setId || !team) return null;
  const snap = await getDoc(doc(essayDb, 'essayTeamResults', `${bridge.assignmentId}__${setId}__${team}`));
  return snap.exists() ? snap.data() : null;
}

/**
 * 모둠 결과 제출 — 그래프 PNG(teamResults/{aid}/{setId}-{team}.png) + 곡선 + 공명 후보.
 * @param {{setId, setLabel, team, studentName, pngBlob, runs, peaks, band}} r
 */
export async function submitTeamSoundResult(r) {
  const user = getEssayUser();
  if (!bridge || !user) throw new Error('과제 계정에 로그인해야 합니다.');
  if (!assignment) await loadAssignment();
  if (!assignment) throw new Error('과제를 찾을 수 없습니다. 선생님께 링크를 확인해 달라고 하세요.');
  if (assignment.status === 'closed') throw new Error('마감된 과제라 실험 결과를 제출할 수 없습니다.');
  const team = Number(r.team);
  if (!r.setId || !Number.isInteger(team) || team < 1) throw new Error('반과 모둠을 골라 주세요.');

  const aid = bridge.assignmentId;
  const path = `teamResults/${aid}/${r.setId}-${team}.png`;
  try {
    const objRef = ref(essayStorage, path);
    await uploadBytes(objRef, r.pngBlob, { contentType: 'image/png' });
    const pngUrl = await getDownloadURL(objRef);
    const docRef = doc(essayDb, 'essayTeamResults', `${aid}__${r.setId}__${team}`);
    await setDoc(docRef, {
      assignmentId: aid,
      setId:        r.setId,
      setLabel:     r.setLabel || '',
      team,
      teacherUid:   assignment.createdBy,
      tool:         'sound-lab',
      mode:         bridge.mode,
      pngPath:      path,
      pngUrl,
      band:         r.band || null,
      runs: r.runs.map(run => ({
        name: run.name, color: run.color,
        points: run.points.map(p => ({ f: +p.f.toFixed(2), db: +p.db.toFixed(2) })),
      })),
      peaks: r.peaks.map(p => ({
        f: +p.f.toFixed(2), db: +p.db.toFixed(2), run: p.run || '',
        n: Number.isFinite(Number(p.n)) && String(p.n).trim() !== '' ? Number(p.n) : null,
      })),
      submittedBy:     user.uid,
      submittedByName: r.studentName || user.displayName || '',
      attemptCount: increment(1),
      updatedAt:    serverTimestamp(),
    }, { merge: true });
  } catch (e) {
    if (e?.code === 'permission-denied' || e?.code === 'storage/unauthorized') {
      throw new Error('결과를 낼 수 없어요. 과제가 마감됐거나 선생님이 공동 데이터 수집을 마감했어요.');
    }
    throw e;
  }
}

// ─── 화면 연결 ───────────────────────────────────────────────
// app.js가 Motion Tracker 로그인 직후 한 번 부른다. 배너(과제 제목·마감·계정)와
// 자유 물체 운동 결과 화면의 "과제에 결과 제출" 영역을 보여주고 상태를 맞춘다.

const $ = id => document.getElementById(id);
let _uiStarted = false;

function _fmtDue(ts) {
  const d = ts?.toDate?.();
  return d ? d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' }) : null;
}

function _goReturn() {
  if (bridge?.returnUrl) location.href = bridge.returnUrl;
}

/** 결과 화면 안내 문구 — freeMotion.js의 제출 처리도 같은 요소를 쓴다. */
export function setBridgeStatus(text, color = 'var(--text-dim)') {
  const el = $('fm-bridge-status');
  if (el) { el.textContent = text; el.style.color = color; }
}

async function _renderAssignment(motionEmail) {
  const user = getEssayUser();
  $('ebb-btn-login').classList.toggle('hidden', Boolean(user));
  if (!user) {
    $('ebb-title').textContent = '과제 계정 연결이 필요합니다';
    $('ebb-meta').textContent = '결과를 과제에 제출하려면 [과제 계정 연결]을 눌러 같은 구글 계정을 선택하세요.';
    return;
  }
  let a = null;
  try { a = await loadAssignment(); } catch (e) { console.warn('과제 조회 실패:', e); }
  if (!a) {
    $('ebb-title').textContent = '과제를 찾을 수 없습니다';
    $('ebb-meta').textContent = '선생님께 받은 링크로 다시 들어와 주세요.';
    return;
  }
  $('ebb-title').textContent = a.title || '실험 과제';
  const parts = [];
  const due = _fmtDue(a.dueAt);
  if (due) parts.push(`마감 ${due}`);
  if (a.status === 'closed') parts.push('<span class="ebb-warn">마감됨</span>');
  // Motion Tracker와 다른 계정으로 과제에 연결했으면 눈에 띄게 알린다(제출물이 엉뚱한 계정에 붙음)
  const sameAccount = !motionEmail || (user.email || '').toLowerCase() === motionEmail.toLowerCase();
  parts.push(sameAccount ? user.email : `<span class="ebb-warn">과제 계정 ${user.email} (Motion Tracker와 다름)</span>`);
  $('ebb-meta').innerHTML = parts.join(' · ');

  // 학번·이름 입력칸이 비어 있으면 과제 계정 정보로 채운다
  const id = await getStudentIdentity();
  if (!$('fm-student-name').value && id.name)       $('fm-student-name').value  = id.name;
  if (!$('fm-student-class').value && id.studentId) $('fm-student-class').value = id.studentId;

  const prev = await getMyResult().catch(() => null);
  if (prev?.updatedAt?.toDate) {
    setBridgeStatus(`이전에 제출한 결과가 있습니다 (${prev.updatedAt.toDate().toLocaleString('ko-KR')}). 다시 제출하면 최신 결과로 바뀝니다.`);
    $('fm-btn-bridge-return').classList.toggle('hidden', !bridge.returnUrl);
  }
}

export function startBridgeUI(motionUser) {
  if (!bridge) return;
  $('essay-bridge-banner').classList.remove('hidden');
  $('fm-bridge-section').classList.remove('hidden');
  $('ebb-btn-return').classList.toggle('hidden', !bridge.returnUrl);
  if (_uiStarted) return;
  _uiStarted = true;

  $('ebb-btn-return').addEventListener('click', _goReturn);
  $('fm-btn-bridge-return').addEventListener('click', _goReturn);
  $('ebb-btn-login').addEventListener('click', () => {
    essayLogin(motionUser.email).catch(e => {
      console.error('과제 계정 연결 실패:', e);
      const msg = essayLoginErrorMessage(e);
      if (msg) alert(msg);
    });
  });
  onEssayAuthChanged(() => _renderAssignment(motionUser.email));
}
