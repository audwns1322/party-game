import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, type GamePhase, type RoomSnapshot, type Session } from '../../lib/api';
import { subscribeToRoomVersion } from '../../lib/realtime';
import { createPublicClient } from '../../lib/supabase';
import { createCoalescedRead } from '../../lib/coalescedRead';

const HEARTBEAT_MS = 10_000;
const RETRY_SAFE = new Set(['update_settings', 'lock', 'kick', 'leave', 'close_room', 'mafia_ack', 'mafia_night_action']);
const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
const realtime = url && key ? createPublicClient(url, key) : null;

const isFatal = (error: unknown) => error instanceof ApiError && (error.code === 'ROOM_CLOSED' || error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED');
type GameRequest = Parameters<typeof api.game>[1];
export function canReuseGameRequest(previous: GameRequest | null, current: Omit<GameRequest,'request_id'>): previous is GameRequest {
  return previous?.action === current.action && previous.expected_version === current.expected_version
    && previous.expected_phase === current.expected_phase && JSON.stringify(previous.payload) === JSON.stringify(current.payload);
}
export function canRetryVote(request: GameRequest, fresh: RoomSnapshot | undefined): fresh is RoomSnapshot {
  const payload = request.payload as {round_id?:unknown;ballot_no?:unknown;cycle_no?:unknown};
  return request.action === 'submit_vote' && ['VOTE_1','VOTE_RUNOFF'].includes(request.expected_phase)
    && fresh?.round?.id === payload.round_id && fresh?.round?.phase === request.expected_phase
    && fresh?.round?.vote?.ballot_no === payload.ballot_no && (fresh?.round?.vote?.cycle_no ?? 1) === (payload.cycle_no ?? 1) && fresh?.round?.me?.voted === false;
}
export function canRetryMafiaVote(previous: RoomSnapshot, targetId: string, fresh: RoomSnapshot | undefined): fresh is RoomSnapshot {
  const phase = previous.mafia?.phase;
  const eligible = phase === 'DAY_VOTE' || phase === 'DAY_RUNOFF';
  if (!eligible || !fresh?.mafia) return false;
  return fresh.mafia.id === previous.mafia?.id && fresh.mafia.phase === phase
    && fresh.mafia.day_no === previous.mafia?.day_no && fresh.mafia.me?.alive === true
    && fresh.mafia.me.day_voted === false && targetId !== fresh.me.player_id
    && (phase === 'DAY_RUNOFF' ? fresh.mafia.day_result?.runoff_ids : fresh.mafia.alive_ids)?.includes(targetId) === true;
}

/** Server snapshot is the only source of truth. Realtime and heartbeat only trigger a re-fetch. */
export function useRoom(session: Session) {
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [fatal, setFatal] = useState<ApiError | null>(null);
  /** false after a failed heartbeat or snapshot (server unreachable); the UI shows a banner. */
  const [online, setOnline] = useState(true);
  const version = useRef(0);
  const latestSnapshotTime=useRef(0);
  const lastHealthy = useRef(Date.now());
  const reads = useMemo(() => createCoalescedRead(() => api.snapshot(session)), [session]);

  const refresh = useCallback(async (requireFresh=false) => {
    try {
      const next = await reads(requireFresh);
      const timestamp=Date.parse(next.server_now??'')||0;
      if (next.room.version < version.current || (next.room.version===version.current && timestamp>0 && timestamp<latestSnapshotTime.current)) return;
      version.current = next.room.version;
      latestSnapshotTime.current=Math.max(latestSnapshotTime.current,timestamp);
      setSnapshot(next);
      lastHealthy.current=Date.now();
      setOnline(true);
      return next;
    } catch (error) {
      if (isFatal(error)) setFatal(error as ApiError);
      else if (Date.now()-lastHealthy.current>25_000) setOnline(false);
    }
  }, [reads]);

  useEffect(() => {
    let stopped = false;
    let ticks = 0;
    let beating = false;
    let failed = false;
    const stop = () => { stopped = true; clearInterval(timer); };
    const beat = async () => {
      if (stopped || beating) return;
      beating = true;
      try {
        const { version: latest } = await api.command(session, 'heartbeat');
        if (stopped) return;
        lastHealthy.current=Date.now();
        setOnline(true);
        const recovered=failed;failed=false;
        // Presence ("접속 중/자리 비움") changes without a version bump, so re-read it every ~30s too.
        ticks += 1;
        if (recovered || latest !== version.current || ticks % 3 === 0) await refresh(latest !== version.current);
      } catch (error) {
        if (stopped) return;
        // Closed room / kicked / rotated: stop polling instead of retrying forever.
        if (isFatal(error)) { stop(); setFatal(error as ApiError); }
        else { failed=true; if (Date.now()-lastHealthy.current>25_000) setOnline(false); }
      } finally { beating=false; }
    };
    const timer = setInterval(beat, HEARTBEAT_MS);
    void refresh().then(beat);
    const wake = () => { if (document.visibilityState === 'visible') { void beat();void refresh(true); } };
    const offline = () => setOnline(false);
    document.addEventListener('visibilitychange', wake);
    addEventListener('online', wake);
    addEventListener('focus', wake);
    addEventListener('offline', offline);
    const unsubscribe = realtime ? subscribeToRoomVersion(realtime, session.room_id, () => void refresh()) : () => undefined;
    return () => {
      stop();
      document.removeEventListener('visibilitychange', wake);
      removeEventListener('online', wake); removeEventListener('focus',wake); removeEventListener('offline', offline);
      void unsubscribe();
    };
  }, [session, refresh]);

  useEffect(() => {
    if (fatal || snapshot?.room.game_type!=='liar' || !snapshot.round) return;
    let active = false;
    const timer = setInterval(async () => {
      if (active || document.visibilityState !== 'visible') return;
      active = true;
      try { await refresh(); } finally { active = false; }
    }, snapshot.round.deadline_at ? 2000 : 5000);
    return () => clearInterval(timer);
  }, [fatal, snapshot?.room.game_type, snapshot?.round?.id, snapshot?.round?.phase, snapshot?.round?.deadline_at, refresh]);

  /**
   * Run a versioned command. Lobby actions are intent-based, so a VERSION_CONFLICT caused by someone
   * joining is retried once against the fresh version. Game-phase commands (M2+) must NOT reuse this.
   */
  const run = useCallback(async (action: string, payload?: object) => {
    try {
      await api.command(session, action, version.current, payload);
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'VERSION_CONFLICT')) throw error;
      if (action === 'mafia_day_vote' && snapshot) {
        const targetId = (payload as {target_id?:unknown} | undefined)?.target_id;
        if (typeof targetId !== 'string') throw error;
        // Each successful ballot bumps the room version. With 15 simultaneous voters,
        // another ballot can land between our refresh and retry several times.
        for (let attempt = 0; attempt < 15; attempt += 1) {
          const fresh = await refresh();
          // The server may have accepted this ballot before a transport failure.
          if (fresh?.mafia?.id === snapshot.mafia?.id && fresh?.mafia?.me?.day_voted) return;
          if (!canRetryMafiaVote(snapshot,targetId,fresh)) throw error;
          try { await api.command(session, action, fresh.room.version, payload); return; }
          catch (retryError) {
            if (!(retryError instanceof ApiError && retryError.code === 'VERSION_CONFLICT')) throw retryError;
          }
        }
        throw error;
      }
      if (!RETRY_SAFE.has(action)) throw error;
      await refresh(true);
      await api.command(session, action, version.current, payload);
    } finally {
      await refresh(true);
    }
  }, [session, refresh, snapshot]);

  const pending = useRef<Parameters<typeof api.game>[1] | null>(null);
  const runGame = useCallback(async (action: string, payload: object = {}) => {
    if (!snapshot) return;
    // Transport retries reuse the complete original request, including version and request_id.
    const previous = pending.current;
    const current = {
      action, payload, expected_version: version.current,
      expected_phase: (snapshot.round?.phase ?? 'LOBBY') as GamePhase,
    };
    let body = canReuseGameRequest(previous,current) ? previous : { ...current, request_id:crypto.randomUUID() };
    pending.current = body;
    try {
      try { await api.game(session,body); }
      catch (error) {
        if (!(error instanceof ApiError && error.code === 'VERSION_CONFLICT')) throw error;
        // Independent submissions can collide when several players tap at once. Revalidate the exact round,
        // phase and player's own submission state before any retry; never blindly replay a turn.
        let accepted=false;
        for(let attempt=0;attempt<15;attempt++){
          const fresh=await refresh(true);
          const payload=body.payload as {round_id?:string;hint_index?:number;guess_id?:string};
          const r=fresh?.round;
          if(!fresh||!r||r.id!==payload.round_id||r.phase!==body.expected_phase||!r.me||r.me.eliminated)throw error;
          const safe=action==='submit_vote'?canRetryVote(body,fresh):
            action==='ack_role'?!r.me.acknowledged:
            action==='submit_word'?!r.me.submitted:
            action==='finish_hint'?r.hint_index===payload.hint_index&&r.current_player_id===fresh.me.player_id:
            action==='submit_appeal_vote'?r.m5?.guess_id===payload.guess_id&&!r.m5?.my_appeal_voted:false;
          if(!safe)throw error;
          body={...body,expected_version:fresh.room.version,request_id:crypto.randomUUID()};
          pending.current=body;
          try{await api.game(session,body);accepted=true;break;}
          catch(retryError){if(!(retryError instanceof ApiError&&retryError.code==='VERSION_CONFLICT'))throw retryError;}
        }
        if(!accepted)throw error;
      }
      pending.current = null;
    }
    catch (error) {
      if (error instanceof ApiError && error.status > 0 && error.status < 500) pending.current = null;
      throw error;
    } finally { await refresh(true); }
  }, [session,snapshot,refresh]);
  return { snapshot, fatal, online, run, runGame, refresh };
}
