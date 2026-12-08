import QRCode from 'qrcode';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { MAFIA_ROLES, messageFor, THEMES, type MafiaRoles, type Player, type Settings } from '../../lib/api';
import { navigate } from '../../lib/router';
import { clearSession, type StoredSession } from '../../lib/session';
import { mafiaNarration } from './mafiaNarration';
import { useRoom } from './useRoom';
import { RoundPanel } from './RoundPanel';
// Retain access to existing Quoridor rooms without loading the 3D engine for other games.
const QuoridorOnline = lazy(() => import('../quoridor/QuoridorOnline').then(m => ({ default: m.QuoridorOnline })));
import { BombPassOnline } from '../bomb-pass/BombPassOnline';

const MAX_PLAYERS = 15;
const MIN_PLAYERS = 3;
const ROLE_NAMES: Record<keyof MafiaRoles, string> = { mafia:'마피아',spy:'스파이',citizen:'시민',police:'경찰',doctor:'의사',journalist:'기자',traitor:'배신자' };

type MafiaView = NonNullable<import('../../lib/api').RoomSnapshot['mafia']>;
function MafiaNarrator({mafia,players,isHost}: {mafia:MafiaView;players:Player[];isHost:boolean}) {
  const narration = mafiaNarration(mafia,players);
  const [playing,setPlaying] = useState(false);
  const [unsupported,setUnsupported] = useState(false);
  useEffect(()=>{
    setPlaying(false);
    return ()=>{if (typeof window!=='undefined' && 'speechSynthesis' in window) window.speechSynthesis.cancel();};
  },[narration.key]);

  function speak() {
    if (!('speechSynthesis' in window) || !('SpeechSynthesisUtterance' in window)) {setUnsupported(true);return;}
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(narration.text);
    utterance.lang='ko-KR';
    utterance.rate=0.95;
    const koreanVoice=window.speechSynthesis.getVoices().find(voice=>voice.lang.toLowerCase().startsWith('ko'));
    if (koreanVoice) utterance.voice=koreanVoice;
    utterance.onend=()=>setPlaying(false);
    utterance.onerror=()=>setPlaying(false);
    setPlaying(true);
    window.speechSynthesis.speak(utterance);
  }

  return <section className="card" aria-label="사회자 안내">
    <h2>🎙️ 사회자 안내</h2>
    {isHost && <p className="notice"><strong>지금 누를 때:</strong> {narration.cue}</p>}
    <p>{narration.text}</p>
    {isHost && <div className="row">
      <button className="primary" type="button" onClick={speak}>{playing?'사회자 멘트 다시 듣기':'🔊 지금 사회자 멘트 듣기'}</button>
      {playing && <button type="button" onClick={()=>{window.speechSynthesis.cancel();setPlaying(false);}}>음성 중지</button>}
    </div>}
    {unsupported && <p role="status" className="hint">이 기기에서는 음성 재생을 지원하지 않아요. 위 멘트를 읽고 진행해 주세요.</p>}
    {!isHost && <p className="hint">사회자 음성은 방장 기기에서 재생됩니다.</p>}
  </section>;
}
function MafiaDisconnectPanel({mafia,players,isHost,act,busy,serverNow}: {mafia:MafiaView;players:Player[];isHost:boolean;act:(action:string,payload?:object)=>Promise<boolean>;busy:boolean;serverNow?:string}) {
  const [clock,setClock]=useState({base:serverNow?Date.parse(serverNow):Date.now(),sampled:Date.now(),now:Date.now()});
  const [confirmCancel,setConfirmCancel]=useState(false);
  useEffect(()=>{
    const timer=setInterval(()=>setClock(c=>({...c,now:Date.now()})),1000);
    return ()=>clearInterval(timer);
  },[]);
  useEffect(()=>{
    const sampled=Date.now();
    setClock({base:serverNow?Date.parse(serverNow):sampled,sampled,now:sampled});
  },[serverNow]);
  const now=clock.base+(clock.now-clock.sampled);
  const remaining=Math.max(0,Math.ceil((Date.parse(mafia.disconnect?.grace_until??'')-now)/1000)||0);
  return <section className="card">
    <h2>참가자 연결을 기다리고 있어요</h2>
    <p>연결이 끊긴 생존자가 있어 게임을 잠시 멈췄어요. 다시 접속하면 자동으로 이어집니다.</p>
    <p>재접속 대기: {mafia.disconnect?.missing_ids.map(id=>players.find(p=>p.id===id)?.nickname??'참가자').join(', ')||'연결 확인 중'}</p>
    {isHost && <>
      {remaining>0 && <p>방장 선택까지 약 {remaining}초 남았어요.</p>}
      <button disabled={busy||remaining>0} onClick={()=>void act('mafia_wait_reconnect')}>30초 더 기다리기</button>
      <button className="danger" disabled={busy||remaining>0} onClick={()=>{
        if (confirmCancel) {setConfirmCancel(false);void act('mafia_cancel_round');}
        else setConfirmCancel(true);
      }}>{confirmCancel?'정말 현재 판을 취소하기':'현재 판 취소'}</button>
    </>}
  </section>;
}
function MafiaRolePanel({mafia,players,act,busy,isHost}: {mafia:MafiaView;players:Player[];act:(action:string,payload?:object)=>Promise<boolean>;busy:boolean;isHost:boolean}) {
  const [revealed,setRevealed] = useState(false);
  const own = mafia.me;
  if (!own) return <p className="notice">이번 게임은 참가하지 않아요. 관전하며 다음 판을 기다려 주세요.</p>;
  return <section className="card" aria-labelledby="mafia-role">
    <h2 id="mafia-role">{mafia.phase==='INTRO'?'첫날 자기소개':'비밀 역할 확인'}</h2>
    {mafia.phase==='INTRO' && <p>모두 역할을 확인했어요. 첫날은 돌아가며 자기소개만 하고 투표하지 않아요.</p>}
    <p className="hint">역할은 주변 사람에게 보이지 않도록 조심해 주세요.</p>
    {!revealed ? <button type="button" onClick={()=>setRevealed(true)}>내 역할 보기</button> : <>
      <p role="status"><strong>나의 역할: {ROLE_NAMES[own.role]}</strong></p>
      {(own.role==='mafia'||own.role==='spy') && <p>알고 있는 마피아: {own.teammate_ids.map(id=>players.find(p=>p.id===id)?.nickname??'참가자').join(', ')||'없음'}</p>}
      {own.original_role==='traitor' && <p>비밀 미션: {players.find(p=>p.id===own.mission_target_id)?.nickname??'지정 인물'} 님이 탈락하면 마피아로 전향합니다.</p>}
      <button type="button" onClick={()=>setRevealed(false)}>역할 숨기기</button>
    </>}
    {mafia.phase==='REVEAL_ROLE' && (own.acknowledged ? <p>역할 확인 완료 · {mafia.acknowledged_count}/{mafia.participant_ids.length}명</p> :
      <button className="primary" disabled={busy || !revealed} onClick={()=>{setRevealed(false);void act('mafia_ack');}}>역할 확인 완료</button>)}
    {mafia.phase==='INTRO' && isHost && <button className="primary" disabled={busy} onClick={()=>{setRevealed(false);void act('mafia_intro_done');}}>자기소개 마침 · 첫날 밤 시작</button>}
  </section>;
}

function MafiaNightPanel({mafia,players,meId,act,busy}: {mafia:MafiaView;players:Player[];meId:string;act:(action:string,payload?:object)=>Promise<boolean>;busy:boolean}) {
  const [open,setOpen]=useState(false);
  const [target,setTarget]=useState('');
  const [ready,setReady]=useState(false);
  const own=mafia.me;
  const active=new Set(mafia.alive_ids??[]);
  const actionable=own && own.alive && ['mafia','police','doctor','spy','journalist'].includes(own.role);
  return <section className="card" aria-labelledby="mafia-night">
    <h2 id="mafia-night">{mafia.night_no ?? 1}번째 밤</h2>
    <p>각자 비밀 행동을 확인해 주세요. 모든 필수 행동이 완료되면 아침이 됩니다.</p>
    {own?.alive && !actionable ? ready ? <p>오늘 밤 확인을 마쳤어요. 다른 참가자를 기다려 주세요.</p> : !open ?
      <button onClick={()=>setOpen(true)}>내 비밀 행동 보기</button> :
      <><p className="hint">오늘은 선택할 대상이 없어요. 자신의 역할을 확인하고 아래 버튼을 눌러 주세요.</p>
        <button className="primary" disabled={busy} onClick={()=>{setOpen(false);setReady(true);}}>오늘 밤 확인 완료</button>
        <button type="button" onClick={()=>setOpen(false)}>행동 숨기기</button></> :
    !actionable ? <p className="hint">탈락자는 오늘 밤 행동할 수 없어요.</p> : own.night_submitted ? <p>밤 행동을 제출했어요. 결과를 기다려 주세요.</p> : !open ?
      <button onClick={()=>setOpen(true)}>내 비밀 행동 보기</button> : <>
      <p><strong>{ROLE_NAMES[own.role]}</strong>의 밤 행동을 선택해 주세요.</p>
      {!(own.role==='journalist' && own.journalist_used) && <label>대상 선택
        <select value={target} onChange={e=>setTarget(e.target.value)}>
          <option value="">대상을 선택해 주세요</option>
          {players.filter(p=>active.has(p.id)&&(p.id!==meId||own.role==='doctor')&&!(own.role==='mafia'&&own.teammate_ids.includes(p.id))).map(p=><option key={p.id} value={p.id}>{p.nickname}{p.id===meId?' (나)':''}</option>)}
        </select>
      </label>}
      {own.role==='journalist' && <p className="hint">{own.journalist_used?'이미 취재를 사용했어요. 오늘은 행동 완료만 제출하세요.':'기자는 게임당 한 번만 취재할 수 있어요. 오늘 사용하지 않아도 됩니다.'}</p>}
      <button className="primary" disabled={busy||(!target&&own.role!=='journalist')} onClick={()=>{setOpen(false);void act('mafia_night_action',{target_id:own.role==='journalist'&&own.journalist_used?null:target||null});}}>비밀 행동 제출{!target||own.journalist_used?' · 오늘 건너뛰기':''}</button>
      <button type="button" onClick={()=>setOpen(false)}>행동 숨기기</button>
    </>}
  </section>;
}

function MafiaDayPanel({mafia,players,meId,isHost,act,busy}: {mafia:MafiaView;players:Player[];meId:string;isHost:boolean;act:(action:string,payload?:object)=>Promise<boolean>;busy:boolean}) {
  const [showSecret,setShowSecret]=useState(false);
  const [target,setTarget]=useState('');
  const result=mafia.night_result;
  const name=(id:string|null|undefined)=>players.find(p=>p.id===id)?.nickname??'참가자';
  const voting=mafia.phase==='DAY_VOTE'||mafia.phase==='DAY_RUNOFF';
  const candidates=(mafia.phase==='DAY_RUNOFF' ? mafia.day_result?.runoff_ids : mafia.alive_ids)??[];
  const canVote=voting && mafia.me?.alive && !mafia.me.day_voted;
  return <section className="card">
    <h2>{mafia.phase==='FINAL_RESULT'?'게임 결과':voting?'낮 비밀 투표':mafia.phase==='DAY_RESULT'?'낮 투표 결과':'아침이 밝았습니다'}</h2>
    {['DAY_DISCUSS','DAY_VOTE','DAY_RUNOFF'].includes(mafia.phase) && <p>{result?.eliminated_player_id?`${name(result.eliminated_player_id)} 님 탈락 · ${result.eliminated_team==='mafia'?'마피아 팀':'시민 팀'}`:'밤에 탈락한 사람이 없어요.'}</p>}
    {['DAY_DISCUSS','DAY_VOTE','DAY_RUNOFF'].includes(mafia.phase) && result?.journalist && <p>기자 발표: {name(result.journalist.player_id)} 님의 직업은 {ROLE_NAMES[result.journalist.role]}입니다.</p>}
    {['DAY_RESULT','FINAL_RESULT'].includes(mafia.phase) && mafia.day_result && <p>{mafia.day_result.eliminated_player_id?`${name(mafia.day_result.eliminated_player_id)} 님 투표 탈락 · ${mafia.day_result.eliminated_team==='mafia'?'마피아 팀':'시민 팀'}`:'재투표 동률 · 이번 낮에는 탈락자가 없어요.'}</p>}
    {mafia.winner && <p><strong>{mafia.winner==='mafia'?'마피아 팀':'시민 팀'} 승리!</strong></p>}
    {mafia.phase==='FINAL_RESULT' && mafia.final_roles && <div>
      <h3>전체 직업 공개</h3>
      <ul>{mafia.final_roles.map(p=><li key={p.player_id}>{name(p.player_id)} · {ROLE_NAMES[p.role]}{p.original_role!==p.role?` (최초 ${ROLE_NAMES[p.original_role]})`:''}</li>)}</ul>
    </div>}
    {mafia.phase==='FINAL_RESULT' && isHost && <button className="primary" disabled={busy} onClick={()=>void act('mafia_finish')}>결과 확인 완료 · 대기실로 돌아가기</button>}
    {mafia.phase==='DAY_DISCUSS' && <><p>생존자끼리 토론하세요. 첫날 밤 이후부터 투표합니다.</p>{isHost && <button className="primary" disabled={busy} onClick={()=>void act('mafia_day_start_vote')}>토론 종료 · 비밀 투표 시작</button>}</>}
    {voting && <><p>투표 완료 {mafia.vote_submitted_count??0}/{mafia.alive_ids?.length??0}명 · {mafia.phase==='DAY_RUNOFF'?'동률 후보 재투표(마지막)':'생존자 전원 투표'}</p>
      {!mafia.me?.alive ? <p>탈락자는 투표할 수 없어요.</p> : !canVote ? <p>투표를 제출했어요. 다른 참가자를 기다려 주세요.</p> : <>
        <label>탈락시킬 참가자
          <select value={target} onChange={e=>setTarget(e.target.value)}><option value="">선택해 주세요</option>
            {players.filter(p=>candidates.includes(p.id)&&p.id!==meId).map(p=><option key={p.id} value={p.id}>{p.nickname}</option>)}
          </select>
        </label>
        <button className="primary" disabled={busy||!target} onClick={()=>void act('mafia_day_vote',{target_id:target})}>비밀 투표 제출</button>
      </>}
    </>}
    {mafia.phase==='DAY_RESULT' && isHost && <button className="primary" disabled={busy} onClick={()=>void act('mafia_day_next_night')}>결과 확인 · 다음 밤 시작</button>}
    {showSecret && mafia.me?.investigation && <p>내 조사 결과: {name(mafia.me.investigation.target_id)} 님 · {mafia.me.investigation.result==='mafia'?'마피아':mafia.me.investigation.result==='not_mafia'?'마피아 아님':ROLE_NAMES[mafia.me.investigation.result]}</p>}
    {showSecret && mafia.me?.original_role==='traitor' && <p>{mafia.me.role==='mafia'?'비밀 미션 성공 · 마피아로 전향했어요.':'비밀 미션은 아직 완료되지 않았어요.'}</p>}
    {(mafia.me?.investigation || mafia.me?.original_role==='traitor') && <button onClick={()=>setShowSecret(v=>!v)}>{showSecret?'비밀 결과 숨기기':'내 비밀 결과 보기'}</button>}
  </section>;
}

function MafiaSettings({roles, participants, editable, save}: {roles:MafiaRoles;participants:number;editable:boolean;save:(roles:MafiaRoles)=>Promise<boolean>}) {
  const [draft,setDraft] = useState<MafiaRoles>(roles);
  const [saving,setSaving] = useState(false);
  useEffect(() => { setDraft(roles); }, [roles]);
  const total = Object.values(draft).reduce((sum,n)=>sum+n,0);
  const valid = total>=4 && total<=15 && draft.mafia>=1 && draft.mafia<=4 && draft.citizen>=1 && draft.mafia+draft.spy<total-draft.mafia-draft.spy;
  const changed = MAFIA_ROLES.some(role=>draft[role]!==roles[role]);
  return <section className="card" aria-labelledby="mafia-settings">
    <h2 id="mafia-settings">직업 구성 {editable ? '(방장 설정)' : '(방장만 변경)'}</h2>
    <p className="hint">7종 중 원하는 직업의 인원을 정하면 게임 시작 시 무작위로 배정돼요.</p>
    {MAFIA_ROLES.map(role=><label key={role}>{ROLE_NAMES[role]}
      <select disabled={!editable || saving} value={draft[role]} onChange={e=>setDraft(old=>({...old,[role]:Number(e.target.value)}))}>
        {Array.from({length:role==='mafia'?5:role==='citizen'?16:2},(_,n)=><option key={n} value={n}>{n}명</option>)}
      </select>
    </label>)}
    <p role="status">설정 {total}명 · 현재 참가자 {participants}명</p>
    {!valid && <p className="error">총 4~15명, 마피아 1~4명, 시민 1명 이상이며 시민 팀이 더 많아야 해요.</p>}
    {total!==participants && <p className="hint">게임을 시작하려면 직업 수와 참가자 수가 같아야 해요.</p>}
    {editable && <button className="primary" disabled={!changed || !valid || saving} onClick={()=>{setSaving(true);void save(draft).finally(()=>setSaving(false));}}>직업 구성 저장</button>}
  </section>;
}

/** Two-step confirm without native confirm(): first tap arms, second tap within 4s runs. */
function useArm() {
  const [armed, setArmed] = useState<string | null>(null);
  useEffect(() => { if (!armed) return; const t = setTimeout(() => setArmed(null), 4000); return () => clearTimeout(t); }, [armed]);
  return { armed, arm: (id: string) => setArmed(id), disarm: () => setArmed(null) };
}

/** Announce joins/leaves to screen readers. */
function useRosterAnnouncement(players: Player[] | undefined, hostId: string | undefined) {
  const previous = useRef<{ names: Map<string, string>; host?: string } | null>(null);
  const [message, setMessage] = useState('');
  const [hostChange, setHostChange] = useState('');
  useEffect(() => {
    if (!players) return;
    const names = new Map(players.map((p) => [p.id, p.nickname]));
    const before = previous.current;
    if (before) {
      const joined = [...names].filter(([id]) => !before.names.has(id)).map(([, n]) => `${n}님이 들어왔어요.`);
      const left = [...before.names].filter(([id]) => !names.has(id)).map(([, n]) => `${n}님이 나갔어요.`);
      if (joined.length || left.length) setMessage([...joined, ...left].join(' '));
      if (before.host && hostId && before.host !== hostId) setHostChange(`방장이 ${names.get(hostId) ?? '다른 참가자'}님으로 바뀌었어요.`);
    }
    previous.current = { names, host: hostId };
  }, [players, hostId]);
  return { message, hostChange };
}

const THEME_EN:Record<string,string>={"음식":"Food","동물":"Animals","생활용품":"Everyday objects","장소":"Places","취미":"Hobbies","자연":"Nature","운동":"Sports","크로스핏":"CrossFit","여행":"Travel"};
export function Lobby({ session }: { session: StoredSession }) {
  const { snapshot, fatal, online, run, runGame, refresh } = useRoom(session);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [qr, setQr] = useState('');
  const { armed, arm, disarm } = useArm();
  const { message: announcement, hostChange } = useRosterAnnouncement(snapshot?.players, snapshot?.room.host_player_id);
  const en=snapshot?.room.game_type==='liar' && snapshot.room.settings.language==='en';
  const t=(ko:string,english:string)=>en?english:ko;
  const language=en?'en':'ko';
  const inviteUrl = `${location.origin}/room/${session.code}${en?'?lang=en':''}`;

  useEffect(() => { QRCode.toDataURL(inviteUrl, { margin: 1, width: 220 }).then(setQr).catch(() => setQr('')); }, [inviteUrl]);
  useEffect(() => { if (fatal) clearSession(session.code); }, [fatal, session.code]);

  async function act(action: string, payload?: object) {
    setBusy(true); setError(''); setNotice(''); disarm();
    try { await run(action, payload); return true; } catch (e) { setError(messageFor(e,language)); return false; } finally { setBusy(false); }
  }
  async function share() {
    setError(''); setNotice('');
    try {
      if (navigator.share) await navigator.share({ title: snapshot?.room.game_type==='mafia'?'마피아 게임 초대':t('라이어 게임 초대','Join the Liar Game'), text: t(`방 코드 ${session.code}`,`Room code ${session.code}`), url: inviteUrl });
      else { await navigator.clipboard.writeText(inviteUrl); setNotice(t('초대 링크를 복사했어요.','Invite link copied.')); }
    } catch { /* user cancelled */ }
  }
  async function copyRecovery() {
    try { await navigator.clipboard.writeText(session.recovery_code ?? ''); setNotice(t('이어하기 코드를 복사했어요.','Recovery code copied.')); } catch { /* ignore */ }
  }

  if (fatal) {
    const closed = fatal.code === 'ROOM_CLOSED';
    return (
      <main>
        <h1>{closed ? t('종료된 방이에요','Room closed') : t('이 방에 접속할 수 없어요','Cannot join this room')}</h1>
        <p>{messageFor(fatal,language)}</p>
        {!closed && <button className="primary" onClick={() => navigate(`/room/${session.code}${en?'?lang=en':''}`)}>{t('이 방에 다시 참가하기','Rejoin this room')}</button>}
        <button onClick={() => navigate('/')}>{t('처음으로','Home')}</button>
      </main>
    );
  }
  if (!snapshot) {
    return (
      <main>
        {online ? <p aria-live="polite">{t('방 정보를 불러오는 중…','Loading room…')}</p> : (
          <>
            <p role="alert" className="error">{t('서버에 연결할 수 없어요. 인터넷 연결을 확인해 주세요.','Cannot reach the server. Check your internet connection.')}</p>
            <button className="primary" onClick={() => void refresh()}>{t('다시 시도','Try again')}</button>
            <button onClick={() => navigate('/')}>처음으로</button>
          </>
        )}
      </main>
    );
  }

  const { room, me, players } = snapshot;
  if (room.game_type === 'quoridor') return <Suspense fallback={<main>기존 쿼리도 방을 불러오는 중…</main>}><QuoridorOnline session={session} room={room} me={me} players={players} online={online} /></Suspense>;
  if (room.game_type === 'bomb-pass') return <BombPassOnline session={session} room={room} me={me} players={players} online={online} run={run} />;
  const round = snapshot.round;
  const play = async (action: string,payload?: object) => {
    setBusy(true); setError('');
    try { await runGame(action,payload); } catch (e) { setError(messageFor(e,language)); } finally { setBusy(false); }
  };
  const isHost = me.is_host;
  const needsTheme = room.settings.word_mode === 'custom' && !room.settings.custom_theme?.trim();
  const setting = (patch: Partial<Settings>) => act('update_settings', patch);
  const mafiaCard = room.game_type!=='mafia' ? null : snapshot.mafia ? snapshot.mafia.phase==='PAUSED_DISCONNECT' ?
    <MafiaDisconnectPanel mafia={snapshot.mafia} players={players} isHost={isHost} act={act} busy={busy} serverNow={snapshot.server_now}/> :
    snapshot.mafia.phase==='NIGHT' ?
      <MafiaNightPanel key={`${snapshot.mafia.id}:${snapshot.mafia.phase}`} mafia={snapshot.mafia} players={players} meId={me.player_id} act={act} busy={busy}/> :
    ['DAY_DISCUSS','DAY_VOTE','DAY_RUNOFF','DAY_RESULT','FINAL_RESULT'].includes(snapshot.mafia.phase) ?
      <MafiaDayPanel key={`${snapshot.mafia.id}:${snapshot.mafia.phase}`} mafia={snapshot.mafia} players={players} meId={me.player_id} isHost={isHost} act={act} busy={busy}/> :
      <MafiaRolePanel key={`${snapshot.mafia.id}:${snapshot.mafia.phase}`} mafia={snapshot.mafia} players={players} act={act} busy={busy} isHost={isHost}/> : isHost ?
      <button className="primary" disabled={busy || !online || players.length<4 || players.length!==Object.values(room.settings.mafia_roles??{}).reduce((a,b)=>a+b,0) || players.some(p=>!p.connected)} onClick={()=>void act('mafia_start')}>
        {players.length<4?'4명 이상 모이면 시작할 수 있어요':'게임 시작 · 비밀 역할 배정'}
      </button> : <p className="hint">방장이 마피아 게임을 시작하면 역할을 확인할 수 있어요.</p>;

  return (
    <main>
      {!online && <p className="banner" role="status">{t("연결이 끊겼어요. 다시 연결하는 중…","Reconnecting… Your game is saved.")}</p>}
      <p className="sr-only" aria-live="polite">{en?'Room participants updated.':announcement}</p>
      {hostChange && <p role="status" className="notice">{en?'The host has changed.':hostChange}</p>}

      <span className="badge">{room.game_type === 'mafia' ? '마피아 대기실 · 방 코드' : t('라이어 대기실 · 방 코드','LIAR GAME · Room code')}</span>
      <h1 className="code" aria-label={t(`방 코드 ${room.code.split('').join(' ')}`,`Room code ${room.code.split('').join(' ')}`)}>{room.code}</h1>
      <div className="row">
        <button type="button" className="primary" onClick={share}>{t("친구 초대하기","Invite friends")}</button>
      </div>
      <details className="card">
        <summary>{t("QR 코드로 초대","Invite by QR code")}</summary>
        {qr && <img className="qr" src={qr} alt={t('이 방 초대 QR 코드','Room invite QR code')} width={180} height={180} />}
      </details>

      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {room.game_type==='mafia' && snapshot.mafia && <MafiaNarrator key={snapshot.mafia.id} mafia={snapshot.mafia} players={players} isHost={isHost}/>}
      {mafiaCard}

      <section className="card" aria-labelledby="roster">
        <h2 id="roster">{t('참가자','Players')} {players.length}/{MAX_PLAYERS}{room.locked && <span className="tag">{t("입장 잠김","Room locked")}</span>}</h2>
        <ul className="roster">
          {players.map((p) => (
            <li key={p.id}>
              <span className="name">{p.nickname}</span>
              {p.id === room.host_player_id && <span className="tag host">{t("방장","Host")}</span>}
              {p.id === me.player_id && <span className="tag">{t("나","You")}</span>}
              {p.status === 'waiting_next_round' && <span className="tag">{t("다음 판 대기","Waiting for next round")}</span>}
              <span className={`tag ${p.connected ? 'on' : 'off'}`}>{p.connected ? t("접속 중","Online") : t("자리 비움","Away")}</span>
              {isHost && p.id !== me.player_id && (
                <button type="button" className="mini" disabled={busy || Boolean(round)}
                  onClick={() => (armed === `kick:${p.id}` ? void act('kick', { player_id: p.id }) : arm(`kick:${p.id}`))}>
                  {armed === `kick:${p.id}` ? t("정말 내보내기","Confirm removal") : t("내보내기","Remove")}
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>

      {room.game_type === 'mafia' ? null : round ? <RoundPanel key={`${round.id}:${round.phase}`} snapshot={snapshot} busy={busy} run={play} /> : isHost ? (
        <button className="primary" disabled={busy || !online || needsTheme || players.length < MIN_PLAYERS || players.some(p => !p.connected)} onClick={() => void play('start_round')}>
          {needsTheme ? t("게임 설정에서 테마를 저장해 주세요","Save the category in settings first") : players.length < MIN_PLAYERS ? t(`${MIN_PLAYERS}명 이상 모이면 시작할 수 있어요`,`At least ${MIN_PLAYERS} players required`) : t("게임 시작 · 역할 배정","Start game · Assign roles")}
        </button>
      ) : <p className="hint">{t("방장이 게임을 시작하면 자동으로 넘어가요.","Waiting for the host to start.")}</p>}

      {room.game_type === 'mafia' ? !snapshot.mafia && <MafiaSettings roles={room.settings.mafia_roles ?? {mafia:1,spy:0,citizen:2,police:1,doctor:0,journalist:0,traitor:0}} participants={players.length} editable={isHost && !busy && online} save={roles=>act('update_settings',{mafia_roles:roles})}/> : <details className="card" open={isHost}>
        <summary>{t('게임 설정','Game settings')} {isHost ? '' : t('(방장만 변경)','(Host only)')}</summary>
        <label>{t('게임 언어','Game language')}<select disabled={!isHost || busy || Boolean(round)} value={room.settings.language ?? 'ko'} onChange={e=>void setting({language:e.target.value as 'ko'|'en'})}><option value="ko">한국어</option><option value="en">English</option></select></label>
        <label>{t("제시어","Word source")}
          <select disabled={!isHost || busy || Boolean(round)} value={room.settings.word_mode} onChange={(e) => setting({ word_mode: e.target.value as Settings['word_mode'],game_mode:'classic' })}>
            <option value="builtin">{t("기본 제시어","Built-in words")}</option>
            <option value="custom">{t("직접 입력","Custom words")}</option>
          </select>
        </label>
        {room.settings.word_mode === 'builtin' ? <>
          <label>{t("테마","Category")}
            <select disabled={!isHost || busy || Boolean(round)} value={room.settings.theme ?? 'random'} onChange={e => void setting({theme:e.target.value as Settings['theme']})}>
              <option value="random">{t("랜덤 테마","Random category")}</option>
              {THEMES.map(theme => <option key={theme} value={theme}>{en?THEME_EN[theme]:theme}</option>)}
            </select>
          </label>
          {room.settings.theme === '크로스핏' && <p className="hint">{t("크로스핏 동작 용어를 아는 참가자끼리 선택해 주세요.","Choose CrossFit only if everyone knows the movements.")}</p>}
          <label>{t("게임 방식","Game mode")}
            <select disabled={!isHost || busy || Boolean(round)} value={room.settings.game_mode ?? 'classic'} onChange={e => void setting({game_mode:e.target.value as Settings['game_mode']})}>
              <option value="classic">{t("기본 라이어","Classic liar")}</option><option value="confusion">{t("혼선 라이어","Confusion liar")}</option>
            </select>
          </label>
          {room.settings.game_mode === 'confusion' && <label>{t("라이어 난이도","Liar difficulty")}
            <select disabled={!isHost || busy || Boolean(round)} value={room.settings.difficulty ?? 'easy'} onChange={e => void setting({difficulty:e.target.value as Settings['difficulty']})}>
              <option value="easy">{t("이지 · 비슷한 제시어","Easy · Similar words")}</option><option value="hard">{t("하드 · 차이가 큰 제시어","Hard · Different words")}</option>
            </select>
          </label>}
          <p className="hint">{room.settings.game_mode === 'confusion' ? t("라이어도 같은 테마의 다른 제시어를 받아요. 난이도는 라이어 기준이에요.","The liar gets a different word from the same category.") : t("라이어는 테마만 알고, 제시어는 받지 않아요.","The liar knows the category but not the secret word.")}</p>
        </> : <>
          <form key={`${room.id}:${room.settings.custom_theme ?? ''}`} onSubmit={event => {
            event.preventDefault();
            void setting({custom_theme:String(new FormData(event.currentTarget).get('theme') ?? '')});
          }}>
            <label>{t("공통 테마","Shared category")}<input name="theme" defaultValue={room.settings.custom_theme ?? ''} maxLength={60} placeholder={t('예: 음식, 우리 학교','e.g. Food, our school')} disabled={!isHost || busy || Boolean(round)} required /></label>
            {isHost && <button disabled={busy || Boolean(round)}>{t("테마 저장","Save category")}</button>}
          </form>
          <p className="hint">{t("기본 라이어로 진행해요. 각자 테마에 맞는 단어 하나만 제출해 주세요.","Classic mode. Everyone submits one word for the category.")}</p>
        </>}
        <label>{t("힌트 바퀴 수","Clue rounds")}
          <span className="hint">{t("라이어 수와 힌트 바퀴 수는 시작 후 바꿀 수 없어요.","Liar count and clue rounds cannot change after starting.")}</span>
          <select disabled={!isHost || busy || Boolean(round)} value={room.settings.hint_rounds} onChange={(e) => setting({ hint_rounds: Number(e.target.value) as Settings['hint_rounds'] })}>
            {[1, 2, 3].map((n) => <option key={n} value={n}>{n}{t('바퀴',' rounds')}</option>)}
          </select>
        </label>
        <label>{t("라이어 수","Number of liars")}
          <select disabled={!isHost || busy || Boolean(round)} value={room.settings.liar_count ?? 1} onChange={e => void setting({liar_count:Number(e.target.value) as 1 | 2})}>
            <option value={1}>{t("1명","1 player")}</option><option value={2}>{t("2명","2 players")}</option>
          </select>
        </label>
        {room.settings.liar_count === 2 && <p className="hint">{t("2명 모두 잡아야 시민 팀이 이겨요. 5명 이상일 때 권장해요.","Citizens must catch both liars. Recommended for 5+ players.")}</p>}
        <label>{t("토론 시간","Discussion time")}
          <select disabled={!isHost || busy || Boolean(round)} value={room.settings.discussion_seconds} onChange={(e) => setting({ discussion_seconds: Number(e.target.value) as Settings['discussion_seconds'] })}>
            {[60, 120, 180, 300].map((s) => <option key={s} value={s}>{s / 60}{t('분',' min')}</option>)}
            <option value={0}>{t("무제한","No limit")}</option>
          </select>
        </label>
        {isHost && (
          <button type="button" disabled={busy} onClick={() => void act('lock', { locked: !room.locked })}>
            {room.locked ? t("새 참가 다시 받기","Unlock room") : t("새 참가 막기 (모르는 사람 차단)","Lock room")}
          </button>
        )}
      </details>}

      {session.recovery_code && (
        <details className="card">
          <summary>{t("다른 기기로 옮기기","Continue on another device")}</summary>
          <p>{t("폰을 바꾸거나 다른 브라우저로 이어서 할 때 이 코드를 입력하세요. 코드를 쓰면 지금 기기는 자동으로 빠져요.","Use this code on another device or browser. The previous device will be signed out.")}</p>
          <p className="recovery" aria-label={t('이어하기 코드','Recovery code')}>{session.recovery_code}</p>
          <button type="button" onClick={copyRecovery}>{t("코드 복사","Copy recovery code")}</button>
        </details>
      )}

      <p className="notice">{t('사용자 조작 없이 2시간이 지나면 방이 만료돼요. 종료·만료된 방의 참가 정보와 전적은 정리 작업으로 삭제돼요. 서버 백업은 별도 보존 정책을 따라요.','Rooms expire after two hours without player actions. Closed or expired rooms and their scores are cleaned up. Server backups follow a separate retention policy.')}</p>
      <button type="button" disabled={busy || Boolean(round?.me)}
        onClick={() => (armed === 'leave' ? void act('leave').then((ok) => { if (ok) { clearSession(session.code); navigate('/'); } }) : arm('leave'))}>
        {armed === 'leave' ? t("한 번 더 누르면 나가요","Tap again to leave") : t("방 나가기","Leave room")}
      </button>
      {isHost && (
        <button type="button" className="danger" disabled={busy}
          onClick={() => (armed === 'close' ? void act('close_room') : arm('close'))}>
          {armed === 'close' ? t("한 번 더 누르면 모두 나가요","Tap again to close for everyone") : t("방 종료","Close room")}
        </button>
      )}
    </main>
  );
}
