import { PGlite } from '@electric-sql/pglite';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoomHandler, joinRoomHandler, snapshotRoomHandler, commandHandler, recoverHandler, type Rpc } from '../../supabase/functions/_shared/room';
import { gameCommandHandler } from '../../supabase/functions/_shared/game';
import type { Issued, RoomSnapshot } from '../../src/lib/api';

const db = new PGlite();
const rpc: Rpc = async (fn,args) => {
  const keys = Object.keys(args);
  await db.exec('set role service_role');
  try {
    const {rows} = await db.query<{value:unknown}>(`select public.${fn}(${keys.map((key,i)=>`${key} => $${i+1}`).join(',')}) as value`,
      keys.map(key => typeof args[key] === 'object' && args[key] !== null ? JSON.stringify(args[key]) : args[key]));
    return rows[0].value;
  } finally { await db.exec('reset role'); }
};
const events: unknown[] = [];
const broadcast = async (room:string,version:number) => { events.push({room_id:room,version}); };
const api = {create:createRoomHandler(rpc,broadcast),join:joinRoomHandler(rpc,broadcast),snapshot:snapshotRoomHandler(rpc,broadcast),game:gameCommandHandler(rpc,broadcast),room:commandHandler(rpc,broadcast)};
const request = (body:object,token?:string) => new Request('https://test.invalid',{method:'POST',headers:{'x-forwarded-for':randomUUID(),...(token ? {Authorization:`Bearer ${token}`} : {})},body:JSON.stringify(body)});
const create = async () => await (await api.create(request({nickname:'방장님'}))).json() as Issued;
const join = async (s:Issued,nickname:string) => await (await api.join(request({room_code:s.code,nickname}))).json() as Issued;
const snapshot = async (s:Issued) => await (await api.snapshot(new Request(`https://test.invalid?room_id=${s.room_id}`,{headers:{Authorization:`Bearer ${s.token}`}}))).json() as RoomSnapshot;
const room = async (count=3) => { const host=await create(); const players=[host]; for(let i=1;i<count;i++) players.push(await join(host,`참가자${i}`)); return players; };
const game = async (s:Issued,action:string,payload:object={},overrides:object={}) => {
  const dto=await snapshot(s);
  return api.game(request({room_id:s.room_id,action,payload,expected_version:dto.room.version,expected_phase:dto.round?.phase ?? 'LOBBY',request_id:randomUUID(),...overrides},s.token));
};
beforeAll(async()=>{
  await db.exec('create role anon; create role authenticated; create role service_role;');
  for(const file of (await readdir('supabase/migrations')).filter(x=>x.endsWith('.sql')).sort()) await db.exec(await readFile(`supabase/migrations/${file}`,'utf8'));
},30000);
afterAll(async()=>{ await db.close(); });

describe('M2 assignment and secrecy',()=>{
  it('randomizes liar speaking positions across early and late turns',async()=>{
    const players=await room(6);const host=players[0];
    for(const liarCount of [1,2]){
      expect((await api.room(request({room_id:host.room_id,action:'update_settings',payload:{liar_count:liarCount},expected_version:(await snapshot(host)).room.version,request_id:randomUUID()},host.token))).status).toBe(200);
      const positions=new Set<number>();
      for(let attempt=0;attempt<30;attempt++){
        expect((await game(host,'start_round')).status).toBe(200);
        const round=(await snapshot(host)).round!;
        const {rows}=await db.query<{turn_order:number}>('select turn_order from app_private.round_players where round_id=$1 and role=\'liar\'',[round.id]);
        expect(rows).toHaveLength(liarCount);
        for(const {turn_order} of rows)positions.add(turn_order);
        expect((await game(host,'cancel_round')).status).toBe(200);
      }
      expect([...positions].some(position=>position<=3)).toBe(true);
      expect([...positions].some(position=>position>=4)).toBe(true);
    }
  },120000);
  it.each([3,4,5,6,7,8,9,10,11,12,13,14,15])('assigns exactly one liar and freezes all %i participants',async count=>{
    const players=await room(count); const host=players[0];
    expect((await game(host,'start_round')).status).toBe(200);
    const dto=await snapshot(host); expect(dto.round?.participant_ids).toHaveLength(count);
    const {rows}=await db.query<{liars:number,total:number}>('select count(*) filter(where role=\'liar\')::int liars,count(*)::int total from app_private.round_players where round_id=$1',[dto.round!.id]);
    expect(rows[0]).toEqual({liars:1,total:count});
    let liars=0;
    for(const p of players){const d=await snapshot(p);if(d.round!.me!.role==='liar'){liars++;expect(d.round!.me!.word).toBeNull();}else expect(d.round!.me!.word?.length).toBeGreaterThan(0);}
    expect(liars).toBe(1);
  });
  it('host-as-liar fixture cannot read word; DTO never contains other roles, hashes or candidates',async()=>{
    const [host]=await room(); await game(host,'start_round'); const dto=await snapshot(host);
    await db.exec(`begin; update app_private.round_players set role='citizen' where round_id='${dto.round!.id}'; update app_private.round_players set role='liar' where round_id='${dto.round!.id}' and player_id='${host.player_id}'; commit;`);
    const d=await snapshot(host); expect(d.round!.me!.role).toBe('liar');expect(d.round!.me!.word).toBeNull();
    expect(JSON.stringify(d)).not.toMatch(/credential|recovery|word_candidates|"roles"|voter_id|target_id/);
    for(const p of d.players) expect(Object.keys(p).sort()).toEqual(['connected','id','join_order','nickname','status','wins']);
  });
  it('rejects 1/2 players, non-host start, disconnected players and stale phase/version',async()=>{
    const solo=await room(1);expect((await game(solo[0],'start_round')).status).toBe(409);
    const duo=await room(2);expect((await game(duo[0],'start_round')).status).toBe(409);
    const [host,guest]=await room();expect((await game(guest,'start_round')).status).toBe(403);
    expect((await game(host,'start_round',{}, {expected_phase:'HINT'})).status).toBe(409);
    expect((await game(host,'start_round',{}, {expected_version:1})).status).toBe(409);
    await db.query("update app_private.players set last_seen_at=now()-interval '1 minute' where id=$1",[guest.player_id]);
    expect(await (await game(host,'start_round')).json()).toEqual({error:'PLAYERS_OFFLINE'});
  });
  it('replays the same request once; changed body conflicts; competing start cannot create a second round',async()=>{
    const [host]=await room();const before=await snapshot(host);const id=randomUUID();
    const overrides={request_id:id,expected_version:before.room.version,expected_phase:'LOBBY'};
    const first=await (await game(host,'start_round',{},overrides)).json();events.length=0;
    expect(await (await game(host,'start_round',{},overrides)).json()).toEqual(first);expect(events).toEqual([]);
    expect((await game(host,'cancel_round',{},overrides)).status).toBe(409);
    expect((await game(host,'start_round',{}, {...overrides,request_id:randomUUID()})).status).toBe(409);
    const {rows}=await db.query<{n:number}>('select count(*)::int n from app_private.rounds where room_id=$1 and ended_at is null',[host.room_id]);expect(rows[0].n).toBe(1);
  });
  it('late joiners have no role and cannot submit/ack; cancellation safely returns everyone to lobby',async()=>{
    const [host]=await room();await game(host,'start_round');const late=await join(host,'다음참가');const dto=await snapshot(late);
    expect(dto.players.find(p=>p.id===late.player_id)?.status).toBe('waiting_next_round');expect(dto.round!.me).toBeNull();
    expect((await game(late,'ack_role',{round_id:dto.round!.id})).status).toBe(403);
    expect((await game(late,'cancel_round')).status).toBe(403);
    expect((await game(host,'cancel_round')).status).toBe(200);
    expect((await snapshot(late)).round).toBeNull();expect((await snapshot(late)).players.every(p=>p.status==='active')).toBe(true);
    expect((await game(host,'start_round')).status).toBe(200);expect((await snapshot(late)).round!.me).not.toBeNull();
  });
});
describe('M2 custom words and transitions',()=>{
  it('collects everyone once, hides all roles before reveal, excludes liar candidate and transitions on final ack',async()=>{
    const players=await room();const host=players[0];let dto=await snapshot(host);
    expect((await api.room(request({room_id:host.room_id,action:'update_settings',payload:{word_mode:'custom',custom_theme:'음식'},expected_version:dto.room.version,request_id:randomUUID()},host.token))).status).toBe(200);
    await game(host,'start_round');dto=await snapshot(host);const rid=dto.round!.id;
    const {rows}=await db.query<{player_id:string}>('select player_id from app_private.round_players where round_id=$1 and role=\'liar\'',[rid]);const liar=rows[0].player_id;
    for(const p of players){const d=await snapshot(p);expect(d.round!.me!.role).toBeNull();expect(d.round!.me!.word).toBeNull();}
    expect((await game(host,'submit_word',{round_id:rid,word:'\u200b사과'})).status).toBe(400);
    for(let i=0;i<players.length;i++){
      const p=players[i];expect((await game(p,'submit_word',{round_id:rid,word:p.player_id===liar?'절대금지':'시민단어'})).status).toBe(200);
      if(i===0) expect((await game(p,'submit_word',{round_id:rid,word:'재제출'})).status).toBe(409);
    }
    expect((await snapshot(host)).round!.phase).toBe('REVEAL_ROLE');
    for(const p of players){ const d=await snapshot(p);expect(d.round!.me!.word).toBe(p.player_id===liar ? null : '시민단어'); }
    for(const p of players)expect((await game(p,'ack_role',{round_id:rid})).status).toBe(200);
    expect((await snapshot(host)).round!.phase).toBe('HINT');
    expect((await game(host,'ack_role',{round_id:rid})).status).toBe(409);
    expect(events.every(e=>Object.keys(e as object).sort().join(',')==='room_id,version')).toBe(true);
  });
  it('blocks all private tables and game RPC for anon/authenticated and enforces liar assignment at commit',async()=>{
    for(const role of ['anon','authenticated']){
      await db.exec(`set role ${role}`);
      try{for(const table of ['rounds','round_players','round_secrets','word_candidates','command_receipts','builtin_words'])await expect(db.query(`select * from app_private.${table}`)).rejects.toThrow(/permission denied/);
        await expect(db.query("select public.game_command(repeat('a',64),gen_random_uuid(),'start_round','{}',1,'LOBBY',gen_random_uuid())")).rejects.toThrow(/permission denied/);
      }finally{await db.exec('reset role');}
    }
    const [host]=await room();await game(host,'start_round');const rid=(await snapshot(host)).round!.id;
    await expect(db.query('update app_private.round_players set role=\'citizen\' where round_id=$1',[rid])).rejects.toThrow(/INVALID_ASSIGNMENT/);
    const {rows}=await db.query<{n:number}>('select count(*)::int n from app_private.builtin_words');expect(rows[0].n).toBe(315);
  });
  it('rollback SQL removes only M2 and restores the M1 service-role API',async()=>{
    const restored=new PGlite();
    try {
      await restored.exec('create role anon; create role authenticated; create role service_role;');
      for(const file of (await readdir('supabase/migrations')).filter(x=>x.endsWith('.sql')&&!['20261208042216_liar_continue_and_english.sql','20261208111000_liar_verbal_guess_reveal.sql'].includes(x)).sort())await restored.exec(await readFile(`supabase/migrations/${file}`,'utf8'));
      await restored.exec(await readFile('supabase/rollback/m6.sql','utf8'));
      await restored.exec(await readFile('supabase/rollback/m5.sql','utf8'));
      await restored.exec(await readFile('supabase/rollback/capacity_liars.sql','utf8'));
      await restored.exec(await readFile('supabase/rollback/m4.sql','utf8'));
      await restored.exec(await readFile('supabase/rollback/themes_word_modes.sql','utf8'));
      await restored.exec(await readFile('supabase/rollback/m3.sql','utf8'));
      await restored.exec(await readFile('supabase/rollback/m2.sql','utf8'));
      await restored.exec('set role service_role');
      const {rows}=await restored.query<{value:{room_id:string}}>("select public.room_create('복구방장','복구방장',repeat('a',64),repeat('b',64)) as value");
      const result=await restored.query<{value:{players:unknown[]}}>("select public.room_snapshot(repeat('a',64),$1) as value",[rows[0].value.room_id]);
      expect(result.rows[0].value.players).toHaveLength(1);
    } finally {await restored.close();}
  },15000);
  it('rejects an active round without its frozen participant assignment',async()=>{
    const host=await create();
    await expect(db.query("insert into app_private.rounds(room_id,phase,config) values($1,'REVEAL_ROLE','{}')",[host.room_id])).rejects.toThrow(/INVALID_ASSIGNMENT/);
  });
  it('validates the source round when a participant row is moved to an ended round',async()=>{
    const [host]=await room();await game(host,'start_round');const first=(await snapshot(host)).round!.id;
    await game(host,'cancel_round');await game(host,'start_round');const second=(await snapshot(host)).round!.id;
    const {rows}=await db.query<{player_id:string;turn_order:number}>("select b.player_id,a.turn_order from app_private.round_players b join app_private.round_players a on a.player_id=b.player_id where b.round_id=$1 and a.round_id=$2 and b.role='citizen' limit 1",[second,first]);
    const player=rows[0];
    await db.query('delete from app_private.round_players where round_id=$1 and player_id=$2',[first,player.player_id]);
    await expect(db.query('update app_private.round_players set round_id=$1,turn_order=$2 where round_id=$3 and player_id=$4',[first,player.turn_order,second,player.player_id])).rejects.toThrow(/INVALID_ASSIGNMENT/);
  });
});

async function hints(laps=1,seconds=60,count=3) {
  const players=await room(count); const host=players[0]; const dto=await snapshot(host);
  expect((await api.room(request({room_id:host.room_id,action:'update_settings',payload:{hint_rounds:laps,discussion_seconds:seconds},expected_version:dto.room.version,request_id:randomUUID()},host.token))).status).toBe(200);
  expect((await game(host,'start_round')).status).toBe(200);
  const rid=(await snapshot(host)).round!.id;
  for(const p of players) expect((await game(p,'ack_role',{round_id:rid})).status).toBe(200);
  return players;
}
async function finishAll(players:Issued[]) {
  for(let i=0;i<=45;i++) {
    const r=(await snapshot(players[0])).round!; if(r.phase!=='HINT') return;
    const p=players.find(p=>p.player_id===r.current_player_id)!;
    expect((await game(p,'finish_hint',{round_id:r.id,hint_index:r.hint_index})).status).toBe(200);
  }
  throw new Error('Hint cursor did not finish');
}
describe('M3 server progression',()=>{
  it('finishes the maximum 12-player three-lap round at exactly 36 hints',async()=>{
    const players=await hints(3,60,12);await finishAll(players);
    const dto=await snapshot(players[0]);expect(dto.round!.hint_index).toBe(36);expect(dto.round!.phase).toBe('DISCUSS');expect(dto.round!.deadline_at).not.toBeNull();
  });
  it('only the host can explicitly skip a timed discussion, with idempotent retry',async()=>{
    const players=await hints();await finishAll(players);const host=players[0];const dto=await snapshot(host);const rid=dto.round!.id;
    expect((await game(players[1],'start_vote',{round_id:rid,skip_timer:true})).status).toBe(403);
    expect((await game(host,'start_vote',{round_id:rid,skip_timer:'true'})).status).toBe(409);
    const overrides={expected_version:dto.room.version,expected_phase:'DISCUSS',request_id:randomUUID()};
    const payload={round_id:rid,skip_timer:true};
    const first=await game(host,'start_vote',payload,overrides);expect(first.status).toBe(200);
    const result=await first.json();events.length=0;
    expect(await (await game(host,'start_vote',payload,overrides)).json()).toEqual(result);expect(events).toHaveLength(0);
    const after=await snapshot(host);expect(after.round!.phase).toBe('VOTE_1');expect(after.round!.deadline_at).toBeNull();expect(after.room.version).toBe(dto.room.version+1);
    expect((await game(host,'start_vote',payload)).status).toBe(409);
  });
  it.each([1,2,3])('completes exactly %i laps in frozen speaking order',async laps=>{
    const players=await hints(laps);const first=(await snapshot(players[0])).round!;
    for(let i=0;i<3*laps;i++) {
      const r=(await snapshot(players[0])).round!;
      expect(r.current_player_id).toBe(first.participant_ids[i%3]);expect(r.hint_round).toBe(Math.floor(i/3)+1);
      expect((await game(players.find(p=>p.player_id===r.current_player_id)!,'finish_hint',{round_id:r.id,hint_index:i})).status).toBe(200);
    }
    const r=(await snapshot(players[0])).round!;expect(r.phase).toBe('DISCUSS');expect(r.hint_index).toBe(3*laps);
  });
  it('rejects wrong speaker, stale cursor, waiters and guest pause; replays one finish exactly once',async()=>{
    const players=await hints();const dto=await snapshot(players[0]);const r=dto.round!;
    const speaker=players.find(p=>p.player_id===r.current_player_id)!;const other=players.find(p=>p!==speaker)!;
    expect(await (await game(other,'finish_hint',{round_id:r.id,hint_index:0})).json()).toEqual({error:'NOT_YOUR_TURN'});
    expect((await game(speaker,'finish_hint',{round_id:r.id,hint_index:1})).status).toBe(409);
    expect((await game(players[1],'pause',{round_id:r.id})).status).toBe(403);
    const late=await join(players[0],'대기참가');
    expect((await game(late,'finish_hint',{round_id:r.id,hint_index:0})).status).toBe(403);
    const version=(await snapshot(speaker)).room.version;
    const overrides={expected_version:version,expected_phase:'HINT',request_id:randomUUID()};
    const payload={round_id:r.id,hint_index:0};
    const first=await (await game(speaker,'finish_hint',payload,overrides)).json();events.length=0;
    expect(await (await game(speaker,'finish_hint',payload,overrides)).json()).toEqual(first);expect(events).toHaveLength(0);
    expect((await snapshot(speaker)).round!.hint_index).toBe(1);
    expect((await game(speaker,'finish_hint',payload,{...overrides,request_id:randomUUID()})).status).toBe(409);
  });
  it.each([60,120,180,300])('uses %i-second server deadline and settles it only once',async seconds=>{
    const players=await hints(1,seconds);await finishAll(players);const before=await snapshot(players[0]);const r=before.round!;
    expect((Date.parse(r.deadline_at!)-Date.parse(before.server_now!))/1000).toBeGreaterThan(seconds-2);
    expect(await (await game(players[0],'start_vote',{round_id:r.id})).json()).toEqual({error:'DISCUSSION_NOT_OVER'});
    await db.query("update app_private.rounds set deadline_at=clock_timestamp()-interval '1 second' where id=$1",[r.id]);
    events.length=0;const after=await snapshot(players[1]);expect(after.round!.phase).toBe('VOTE_1');expect(after.room.version).toBe(before.room.version+1);
    expect(after).not.toHaveProperty('_transition_applied');expect(events).toHaveLength(1);
    expect((await snapshot(players[2])).room.version).toBe(after.room.version);expect(events).toHaveLength(1);
    for(const p of players){const dto=await snapshot(p);if(dto.round!.me!.role==='liar')expect(dto.round!.me!.word).toBeNull();}
  });
  it('freezes hint cursor and discussion remaining time across pause/resume',async()=>{
    const players=await hints();const host=players[0];let r=(await snapshot(host)).round!;
    expect((await game(host,'pause',{round_id:r.id})).status).toBe(200);
    expect((await snapshot(host)).round!.phase).toBe('PAUSED_HOST');
    expect((await game(players.find(p=>p.player_id===r.current_player_id)!,'finish_hint',{round_id:r.id,hint_index:0})).status).toBe(409);
    await game(host,'resume',{round_id:r.id});expect((await snapshot(host)).round!.current_player_id).toBe(r.current_player_id);
    await finishAll(players);r=(await snapshot(host)).round!;await game(host,'pause',{round_id:r.id});
    const paused=(await snapshot(host)).round!;expect(paused.deadline_at).toBeNull();expect(paused.remaining_ms).toBeGreaterThan(58000);
    await db.query("update app_private.rounds set phase_started_at=now()-interval '1 hour' where id=$1",[r.id]);
    expect((await snapshot(host)).round!.remaining_ms).toBe(paused.remaining_ms);
    await game(host,'resume',{round_id:r.id});const resumed=await snapshot(host);
    expect(resumed.round!.phase).toBe('DISCUSS');expect(Date.parse(resumed.round!.deadline_at!)-Date.parse(resumed.server_now!)).toBeGreaterThan(paused.remaining_ms!-1000);
  });
  it('keeps unlimited discussion until host starts vote, including pause/resume',async()=>{
    const players=await hints(1,0);await finishAll(players);const host=players[0];const r=(await snapshot(host)).round!;
    expect(r.deadline_at).toBeNull();expect((await game(players[1],'start_vote',{round_id:r.id})).status).toBe(403);
    await game(host,'pause',{round_id:r.id});await game(host,'resume',{round_id:r.id});expect((await snapshot(host)).round!.deadline_at).toBeNull();
    expect((await game(host,'start_vote',{round_id:r.id})).status).toBe(200);expect((await snapshot(host)).round!.phase).toBe('VOTE_1');
  });
  it('heartbeat settles an expired deadline and invalid tokens cannot advance it',async()=>{
    const players=await hints();await finishAll(players);const host=players[0];const r=(await snapshot(host)).round!;
    await db.query("update app_private.rounds set deadline_at=clock_timestamp()-interval '1 second' where id=$1",[r.id]);
    expect((await api.snapshot(new Request('https://test.invalid?room_id='+host.room_id,{headers:{Authorization:'Bearer '+ 'f'.repeat(64)}}))).status).toBe(403);
    events.length=0;expect((await api.room(request({room_id:host.room_id,action:'heartbeat',request_id:randomUUID()},host.token))).status).toBe(200);expect(events).toHaveLength(1);
    expect((await snapshot(host)).round!.phase).toBe('VOTE_1');
  });
});
async function settings(s:Issued,payload:object) {
  const d=await snapshot(s);
  return api.room(request({room_id:s.room_id,action:'update_settings',payload,expected_version:d.room.version,request_id:randomUUID()},s.token));
}
describe('themes and confusion liar',()=>{
  it.each(['음식','동물','생활용품','장소','취미','자연','운동','크로스핏','여행'])('selects only %s words with private classic/easy/hard assignments',async theme=>{
    const players=await room();const host=players[0];
    for(const mode of ['classic','easy','hard']) {
      expect((await settings(host,{theme,game_mode:mode==='classic'?'classic':'confusion',difficulty:mode==='hard'?'hard':'easy'})).status).toBe(200);
      expect((await game(host,'start_round')).status).toBe(200);
      const r=(await snapshot(host)).round!;
      const {rows}=await db.query<{word:string;liar_word:string|null;easy_word:string;hard_word:string}>(`select s.word,s.liar_word,w.easy_word,w.hard_word from app_private.round_secrets s join app_private.builtin_words w on w.category=s.category and w.word=s.word where s.round_id=$1`,[r.id]);
      expect(rows[0].liar_word).toBe(mode==='classic'?null:mode==='easy'?rows[0].easy_word:rows[0].hard_word);
      for(const p of players){const own=(await snapshot(p)).round!;expect(own.theme).toBe(theme);expect(own.game_mode).toBe(mode==='classic'?'classic':'confusion');expect(own.me!.word).toBe(own.me!.role==='liar'?rows[0].liar_word:rows[0].word);expect(Object.keys(own.me!).sort()).toEqual(['acknowledged','eliminated','role','submitted','voted','word']);}
      expect((await game(host,'cancel_round')).status).toBe(200);
    }
  });
  it('validates settings and requires a custom theme while keeping single-word submission',async()=>{
    const players=await room();const host=players[0];
    expect((await settings(players[1],{theme:'운동'})).status).toBe(403);
    for(const payload of [{theme:'없는테마'},{theme:null},{game_mode:'unknown'},{difficulty:null},{word_mode:null},{hint_rounds:null},{discussion_seconds:null},{custom_theme:3},{custom_theme:'가'.repeat(31)},{custom_theme:'음식\u200b'},{word_mode:'custom',game_mode:'confusion'}])expect((await settings(host,payload)).status).toBe(400);
    await settings(host,{word_mode:'custom'});expect(await (await game(host,'start_round')).json()).toEqual({error:'INVALID_SETTINGS'});
    expect((await settings(host,{custom_theme:'  우리 학교  '})).status).toBe(200);
    expect((await game(host,'start_round')).status).toBe(200);const r=(await snapshot(host)).round!;
    expect(r.theme).toBe('우리 학교');expect(r.phase).toBe('COLLECT_WORDS');
    expect((await settings(host,{custom_theme:'다른 테마'})).status).toBe(409);
    for(let i=0;i<players.length;i++){const own=(await snapshot(players[i])).round!;expect(own.me!.role).toBeNull();expect(own.me!.word).toBeNull();expect((await game(players[i],'submit_word',{round_id:r.id,word:'교실단어'+i})).status).toBe(200);}
    const after=(await snapshot(host)).round!;expect(after.theme).toBe('우리 학교');
    const own=await Promise.all(players.map(snapshot));expect(own.filter(d=>d.round!.me!.role==='liar').every(d=>d.round!.me!.word===null)).toBe(true);
  });
  it('freezes random theme and alternate word across hint and pause, and keeps waiters private',async()=>{
    const players=await room();const host=players[0];await settings(host,{theme:'random',game_mode:'confusion',difficulty:'hard'});await game(host,'start_round');
    const before=await Promise.all(players.map(snapshot));const r=before[0].round!;
    expect(r.theme).toBeTruthy();expect(before.every(d=>d.round!.theme===r.theme)).toBe(true);
    for(const p of players)await game(p,'ack_role',{round_id:r.id});
    await game(host,'pause',{round_id:r.id});
    for(let i=0;i<players.length;i++){const after=(await snapshot(players[i])).round!;expect(after.phase).toBe('PAUSED_HOST');expect(after.theme).toBe(r.theme);expect(after.me!.word).toBe(before[i].round!.me!.word);}
    const late=await join(host,'테마대기자');const dto=await snapshot(late);expect(dto.round!.me).toBeNull();expect(JSON.stringify(dto)).not.toMatch(/liar_word|easy_word|hard_word/);
  });
  it('has 35 words per theme and every reviewed easy/hard partner is distinct and in the same theme',async()=>{
    const {rows}=await db.query<{category:string;n:number}>(`select category,count(*)::int n from app_private.builtin_words group by category`);expect(rows).toHaveLength(9);expect(rows.every(r=>r.n===35)).toBe(true);
    const unique=await db.query<{n:number}>(`select count(distinct word)::int n from app_private.builtin_words`);expect(unique.rows[0].n).toBe(315);
    const invalid=await db.query<{n:number}>(`select count(*)::int n from app_private.builtin_words w left join app_private.builtin_words e on e.category=w.category and e.word=w.easy_word left join app_private.builtin_words h on h.category=w.category and h.word=w.hard_word where e.word is null or h.word is null or w.word=w.easy_word or w.word=w.hard_word or w.easy_word=w.hard_word`);expect(invalid.rows[0].n).toBe(0);
  });
});
async function voting(count=3){const players=await hints(1,0,count);await finishAll(players);const r=(await snapshot(players[0])).round!;expect((await game(players[0],'start_vote',{round_id:r.id})).status).toBe(200);return players;}
async function cast(s:Issued,target:string,overrides:object={}){const r=(await snapshot(s)).round!;return game(s,'submit_vote',{round_id:r.id,ballot_no:r.vote!.ballot_no,cycle_no:r.vote!.cycle_no,target_id:target},overrides);}
describe('M4 private voting',()=>{
  it.each([3,6,12])('tallies %i voters once, hides partial totals and chooses one player',async count=>{
    const players=await voting(count);const host=players[0];
    for(let i=0;i<count;i++){
      const before=await snapshot(players[i]);expect(before.round!.vote!.tallies).toEqual([]);expect(JSON.stringify(before)).not.toMatch(/voter_id|target_id/);
      expect((await cast(players[i],players[i===0?1:0].player_id)).status).toBe(200);
      if(i<count-1){const dto=await snapshot(host);expect(dto.round!.phase).toBe('VOTE_1');expect(dto.round!.vote!.submitted_count).toBe(i+1);expect(dto.round!.vote!.tallies).toEqual([]);}
    }
    const dto=await snapshot(host);expect(dto.round!.phase).toBe('REVEAL_VOTE');expect(dto.round!.vote!.selected_player_id).toBe(host.player_id);expect(dto.round!.vote!.tallies).toHaveLength(1);
    expect(dto.round!.vote!.tallies[0].counts.reduce((sum,c)=>sum+c.votes,0)).toBe(count);expect(dto.players.every(p=>p.wins===0)).toBe(true);
    expect((await cast(host,players[1].player_id)).status).toBe(409);
    await game(host,'cancel_round');expect((await snapshot(host)).round).toBeNull();
  });
  it.each([3,6,12])('ends a repeated %i-way tie as a draw without points and returns to lobby',async count=>{
    const players=await voting(count);const host=players[0];
    for(let i=0;i<count;i++)expect((await cast(players[i],players[(i+1)%count].player_id)).status).toBe(200);
    const runoff=(await snapshot(host)).round!;expect(runoff.phase).toBe('VOTE_RUNOFF');expect(runoff.vote!.candidate_ids).toHaveLength(count);expect(runoff.vote!.tallies).toHaveLength(1);
    for(let i=0;i<count;i++)expect((await cast(players[i],players[(i+1)%count].player_id)).status).toBe(200);
    const result=(await snapshot(host)).round!;expect(result.phase).toBe('FINAL_RESULT');expect(result.vote!.outcome).toBe('DRAW');expect(result.vote!.selected_player_id).toBeNull();expect(result.vote!.tallies).toHaveLength(2);
    expect((await snapshot(host)).players.every(p=>p.wins===0)).toBe(true);
    const ended=await db.query<{n:number}>('select count(*)::int n from app_private.rounds where id=$1 and ended_at is not null',[result.id]);expect(ended.rows[0].n).toBe(1);
    expect((await game(players[1],'return_lobby',{round_id:result.id})).status).toBe(403);
    expect((await game(host,'return_lobby',{round_id:result.id})).status).toBe(200);expect((await snapshot(host)).round).toBeNull();
    expect((await game(host,'start_round')).status).toBe(200);await game(host,'cancel_round');
  });
  it('limits runoff targets to the tied leaders, but all six participants still vote',async()=>{
    const p=await voting(6);const first=[1,0,0,0,1,1];
    for(let i=0;i<6;i++)await cast(p[i],p[first[i]].player_id);
    const r=(await snapshot(p[0])).round!;expect(r.phase).toBe('VOTE_RUNOFF');expect(r.vote!.candidate_ids.sort()).toEqual([p[0].player_id,p[1].player_id].sort());
    expect((await cast(p[0],p[2].player_id)).status).toBe(400);expect((await cast(p[0],p[0].player_id)).status).toBe(400);
    expect((await game(p[2],'submit_vote',{round_id:r.id,ballot_no:1,target_id:p[0].player_id})).status).toBe(409);
    const second=[1,0,0,0,0,1];for(let i=0;i<6;i++)expect((await cast(p[i],p[second[i]].player_id)).status).toBe(200);
    const d=(await snapshot(p[0])).round!;expect(d.phase).toBe('REVEAL_VOTE');expect(d.vote!.selected_player_id).toBe(p[0].player_id);expect(d.vote!.tallies).toHaveLength(2);
  });
  it('rejects self/foreign/waiter/malformed targets and votes from waiters or another room',async()=>{
    const p=await voting();const host=p[0];const other=await room(1);const late=await join(host,'투표대기자');const r=(await snapshot(host)).round!;
    for(const target of [host.player_id,other[0].player_id,late.player_id,'invalid'])expect((await cast(host,target)).status).toBe(400);
    expect((await game(host,'submit_vote',{round_id:r.id,ballot_no:1,target_id:{id:p[1].player_id}})).status).toBe(400);
    expect((await cast(late,p[0].player_id)).status).toBe(403);
    expect((await game(other[0],'submit_vote',{round_id:r.id,ballot_no:1,target_id:p[0].player_id},{room_id:host.room_id,expected_version:(await snapshot(host)).room.version,expected_phase:'VOTE_1'})).status).toBe(403);
    const dto=await snapshot(late);expect(dto.round!.me).toBeNull();expect(JSON.stringify(dto)).not.toMatch(/voter_id|target_id/);
  });
  it('replays a ballot receipt once and never changes or doubles a submitted vote',async()=>{
    const p=await voting();const host=p[0];const d=await snapshot(host);const r=d.round!;
    const overrides={request_id:randomUUID(),expected_version:d.room.version,expected_phase:'VOTE_1'};
    const payload={round_id:r.id,ballot_no:1,target_id:p[1].player_id};
    const first=await game(host,'submit_vote',payload,overrides);expect(first.status).toBe(200);const response=await first.json();events.length=0;
    expect(await (await game(host,'submit_vote',payload,overrides)).json()).toEqual(response);expect(events).toHaveLength(0);
    expect((await game(host,'submit_vote',{...payload,target_id:p[2].player_id},overrides)).status).toBe(409);
    expect(await (await cast(host,p[2].player_id)).json()).toEqual({error:'ALREADY_VOTED'});
    expect((await cast(p[1],p[0].player_id,{expected_version:d.room.version})).status).toBe(409);
    expect((await snapshot(p[1])).round!.me!.voted).toBe(false);
    expect((await snapshot(host)).round!.vote!.submitted_count).toBe(1);
  });
  it('keeps votes inaccessible even to service_role and enforces unique/self/foreign round constraints',async()=>{
    const p=await voting();const r=(await snapshot(p[0])).round!;await cast(p[0],p[1].player_id);
    for(const role of ['anon','authenticated','service_role']){await db.exec('set role '+role);try{await expect(db.query('select * from app_private.votes')).rejects.toThrow(/permission denied/);}finally{await db.exec('reset role');}}
    await expect(db.query('insert into app_private.votes(round_id,ballot_no,voter_id,target_id) values($1,1,$2,$3)',[r.id,p[0].player_id,p[2].player_id])).rejects.toThrow(/unique/);
    await expect(db.query('insert into app_private.votes(round_id,ballot_no,voter_id,target_id) values($1,1,$2,$2)',[r.id,p[1].player_id])).rejects.toThrow(/check constraint/);
    const foreign=await room(1);await expect(db.query('insert into app_private.votes(round_id,ballot_no,voter_id,target_id) values($1,1,$2,$3)',[r.id,p[1].player_id,foreign[0].player_id])).rejects.toThrow(/foreign key/);
  });
});

describe('M4 result host handoff',()=>{
  it('lets a waiting player who becomes host return a draw result to the lobby',async()=>{
    const p=await voting();const late=await join(p[0],'새방장대기');
    for(let ballot=1;ballot<=2;ballot++)for(let i=0;i<3;i++)expect((await cast(p[i],p[(i+1)%3].player_id)).status).toBe(200);
    const result=(await snapshot(p[0])).round!;expect(result.phase).toBe('FINAL_RESULT');
    for(const player of p){const d=await snapshot(player);expect((await api.room(request({room_id:player.room_id,action:'leave',payload:{},expected_version:d.room.version,request_id:randomUUID()},player.token))).status).toBe(200);}
    const inherited=await snapshot(late);expect(inherited.me.is_host).toBe(true);expect(inherited.round!.me).toBeNull();
    expect((await game(late,'return_lobby',{round_id:result.id})).status).toBe(200);expect((await snapshot(late)).round).toBeNull();
  });
});

describe('15-player capacity and two liars',()=>{
 it('freezes two liars among 15 players and completes all 45 hints',async()=>{
  const p=await room(15);const host=p[0];expect((await settings(host,{liar_count:2,hint_rounds:3})).status).toBe(200);expect((await game(host,'start_round')).status).toBe(200);const r=(await snapshot(host)).round!;
  expect(r.participant_ids).toHaveLength(15);expect(r.liar_count).toBe(2);let liars=0;for(const s of p){const me=(await snapshot(s)).round!.me!;if(me.role==='liar'){liars++;expect(me.word).toBeNull();}await game(s,'ack_role',{round_id:r.id});}expect(liars).toBe(2);
  await finishAll(p);expect((await snapshot(host)).round!.hint_index).toBe(45);expect((await snapshot(host)).round!.phase).toBe('DISCUSS');
  await expect(db.query("update app_private.round_players set role='liar' where round_id=$1 and player_id=(select player_id from app_private.round_players where round_id=$1 and role='citizen' limit 1)",[r.id])).rejects.toThrow(/INVALID_ASSIGNMENT/);
 });
 it('rejects invalid liar settings and excludes both liar candidates in custom mode',async()=>{
  const p=await room(5),host=p[0];for(const liar_count of [0,3,null,'2'])expect((await settings(host,{liar_count})).status).toBe(400);
  expect((await settings(host,{word_mode:'custom',custom_theme:'학교',liar_count:2})).status).toBe(200);await game(host,'start_round');const r=(await snapshot(host)).round!;
  const secret=await db.query<{player_id:string}>("select player_id from app_private.round_players where round_id=$1 and role='liar'",[r.id]);const liars=new Set(secret.rows.map(x=>x.player_id));
  for(let i=0;i<p.length;i++)expect((await game(p[i],'submit_word',{round_id:r.id,word:(liars.has(p[i].player_id)?'제외단어':'시민단어')+i})).status).toBe(200);
  for(const s of p){const d=(await snapshot(s)).round!;if(liars.has(s.player_id))expect(d.me!.word).toBeNull();else expect(d.me!.word).toMatch(/^시민단어/);}
 });
});
async function m5Setup(count=5,liar_count=1){
 const p=await room(count);await settings(p[0],{liar_count,discussion_seconds:0});await game(p[0],'start_round');const rid=(await snapshot(p[0])).round!.id;
 await db.query("update app_private.round_secrets set word='돈가스' where round_id=$1",[rid]);
 const roles=await db.query<{player_id:string;role:string}>('select player_id,role from app_private.round_players where round_id=$1',[rid]);const ids=new Set(roles.rows.filter(x=>x.role==='liar').map(x=>x.player_id));
 for(const s of p)await game(s,'ack_role',{round_id:rid});await finishAll(p);await game(p[0],'start_vote',{round_id:rid});
 return{p,rid,liars:p.filter(s=>ids.has(s.player_id)),citizens:p.filter(s=>!ids.has(s.player_id))};
}
async function expire(s:Issued){await db.query("update app_private.rounds set deadline_at=clock_timestamp()-interval '1 second' where room_id=$1 and ended_at is null",[s.room_id]);return snapshot(s);}
async function accuse(p:Issued[],target:Issued){const active=(await snapshot(p[0])).round!.participant_ids;const alive=p.filter(s=>active.includes(s.player_id));for(const s of alive)expect((await cast(s,s.player_id===target.player_id?alive.find(x=>x.player_id!==s.player_id)!.player_id:target.player_id)).status).toBe(200);}
async function reveal(s:Issued){expect((await expire(s)).round!.phase).toBe('REVEAL_LIAR');return expire(s);}
async function guess(s:Issued,answer:string,overrides:object={}){const r=(await snapshot(s)).round!;return game(s,'submit_guess',{round_id:r.id,answer},overrides);}
async function appeal(s:Issued){const r=(await snapshot(s)).round!;return game(s,'open_appeal',{round_id:r.id,guess_id:r.m5!.guess_id});}
async function judge(s:Issued,accept:boolean,overrides:object={}){const r=(await snapshot(s)).round!;return game(s,'submit_appeal_vote',{round_id:r.id,guess_id:r.m5!.guess_id,accept},overrides);}
describe('M5 outcomes and normalization',()=>{
 it.each([['돈가스','돈까스'],['가나','가나'],['Blue Sky','  blue   SKY  '],['버피','BURPEE']])('recognizes %s / %s without exposing the canonical word early',async(word,answer)=>{
  const{p,rid,liars}=await m5Setup(3);await db.query('update app_private.round_secrets set word=$1 where round_id=$2',[word,rid]);await accuse(p,liars[0]);
  expect((await snapshot(liars[0])).round!.m5!.selected_role).toBeNull();expect((await reveal(p[0])).round!.phase).toBe('GUESS');
  expect((await guess(liars[0],answer)).status).toBe(200);const pending=await snapshot(liars[0]);expect(pending.round!.m5!.provisional_correct).toBe(true);expect(pending.round!.m5!.correct_word).toBeNull();expect(pending.round!.m5!.liar_ids).toBeNull();expect(pending.round!.me!.word).toBeNull();
  const final=await expire(p[0]);expect(final.round!.m5!.winner).toBe('liar');expect(final.round!.m5!.correct_word).toBeNull();
  expect(final.round!.m5!.word_revealed).toBe(false);
  expect((await game(p[0],'reveal_word',{round_id:rid})).status).toBe(200);
  expect((await snapshot(liars[0])).round!.m5!.correct_word).toBe(word);
  const before=final.players.map(p=>p.wins);await snapshot(p[0]);await snapshot(p[1]);expect((await snapshot(p[0])).players.map(p=>p.wins)).toEqual(before);
 });
 it('awards the liar team when a citizen is accused, once only',async()=>{
  const{p,rid,liars,citizens}=await m5Setup(5,2);await accuse(p,citizens[0]);const final=await reveal(p[0]);expect(final.round!.phase).toBe('FINAL_RESULT');expect(final.round!.m5!.winner).toBe('liar');expect(final.round!.m5!.liar_ids).toHaveLength(2);
  expect(final.players.filter(x=>liars.some(l=>l.player_id===x.id)).every(x=>x.wins===1)).toBe(true);expect(final.players.filter(x=>citizens.some(c=>c.player_id===x.id)).every(x=>x.wins===0)).toBe(true);
  const second=await db.query<{v:boolean}>("select app_private.finalize_result($1,'citizen','duplicate') v",[rid]);expect(second.rows[0].v).toBe(false);expect((await snapshot(p[0])).players.map(x=>x.wins)).toEqual(final.players.map(x=>x.wins));
  expect((await game(p[0],'return_lobby',{round_id:rid})).status).toBe(200);expect((await snapshot(p[0])).round).toBeNull();expect((await game(p[0],'start_round')).status).toBe(200);await game(p[0],'cancel_round');
 });
 it('allows only the selected liar to guess once and replays the original receipt',async()=>{
  const{p,liars,citizens}=await m5Setup(5,2);await accuse(p,liars[0]);await reveal(p[0]);
  expect((await guess(liars[1],'돈가스')).status).toBe(403);expect((await guess(citizens[0],'돈가스')).status).toBe(403);
  for(const bad of ['','가'.repeat(61),'돈\u200b가스'])expect((await guess(liars[0],bad)).status).toBe(400);
  const before=await snapshot(liars[0]);const overrides={expected_version:before.room.version,expected_phase:'GUESS',request_id:randomUUID()};const first=await guess(liars[0],'오답',overrides);expect(first.status).toBe(200);const data=await first.json();
  expect(await (await guess(liars[0],'오답',overrides)).json()).toEqual(data);expect((await guess(liars[0],'다른답',overrides)).status).toBe(409);expect((await guess(liars[0],'다른답')).status).toBe(409);
 });
 it.each([false,true])('eliminates the first liar, then resolves the second guess (correct=%s) for the full team',async finalCorrect=>{
  const{p,rid,liars,citizens}=await m5Setup(5,2);await accuse(p,liars[0]);await reveal(p[0]);await guess(liars[0],'오답');
  const next=await expire(p[0]);expect(next.round!.phase).toBe('DISCUSS');expect(next.round!.vote!.cycle_no).toBe(2);expect(next.round!.participant_ids).toHaveLength(4);expect(next.round!.eliminated_ids).toEqual([liars[0].player_id]);expect(next.round!.m5!.correct_word).toBeNull();expect(next.players.every(x=>x.wins===0)).toBe(true);
  await game(p[0],'start_vote',{round_id:rid});expect((await cast(liars[0],liars[1].player_id)).status).toBe(403);expect((await cast(citizens[0],liars[0].player_id)).status).toBe(400);
  const r=(await snapshot(citizens[0])).round!;expect((await game(citizens[0],'submit_vote',{round_id:rid,ballot_no:1,cycle_no:1,target_id:liars[1].player_id})).status).toBe(409);expect(r.vote!.cycle_no).toBe(2);
  await accuse(p,liars[1]);await reveal(p[0]);await guess(liars[1],finalCorrect?'돈가스':'오답');const final=await expire(p[0]);expect(final.round!.m5!.winner).toBe(finalCorrect?'liar':'citizen');expect(final.round!.eliminated_ids).toHaveLength(finalCorrect?1:2);
  expect(final.players.filter(x=>citizens.some(c=>c.player_id===x.id)).every(x=>x.wins===(finalCorrect?0:1))).toBe(true);expect(final.players.filter(x=>liars.some(l=>l.player_id===x.id)).every(x=>x.wins===(finalCorrect?1:0))).toBe(true);
 });
 it.each([3,2,0])('appeal accepts only an overall majority: %i yes votes out of four citizens',async yes=>{
  const{p,liars,citizens}=await m5Setup();await accuse(p,liars[0]);await reveal(p[0]);await guess(liars[0],'오답');expect((await appeal(liars[0])).status).toBe(403);expect((await appeal(citizens[0])).status).toBe(200);
  const start=await snapshot(citizens[0]);expect(start.round!.m5!.citizen_count).toBe(4);expect(start.round!.phase).toBe('APPEAL_VOTE');expect((await judge(liars[0],true)).status).toBe(403);
  for(let i=0;i<yes;i++)expect((await judge(citizens[i],true)).status).toBe(200);
  const final=yes===3?await snapshot(p[0]):await expire(p[0]);expect(final.round!.m5!.winner).toBe(yes===3?'liar':'citizen');expect(JSON.stringify(final)).not.toMatch(/voter_id|target_id|opened_by/);
 });
 it('rejects duplicate appeal votes and resolves an all-submitted rejection without counting abstentions as votes',async()=>{
  const{p,liars,citizens}=await m5Setup();await accuse(p,liars[0]);await reveal(p[0]);await guess(liars[0],'돈가스');await appeal(citizens[0]);
  expect((await judge(citizens[0],false)).status).toBe(200);expect(await (await judge(citizens[0],true)).json()).toEqual({error:'ALREADY_APPEAL_VOTED'});
  for(let i=1;i<citizens.length;i++)expect((await judge(citizens[i],false)).status).toBe(200);
  const final=await snapshot(p[0]);expect(final.round!.m5!.winner).toBe('citizen');expect(final.round!.m5!.appeal_submitted_count).toBe(4);
 });
 it('does not award cancelled guesses and keeps all guess/appeal/result/alias tables private',async()=>{
  const{p,rid,liars}=await m5Setup(3);await accuse(p,liars[0]);await reveal(p[0]);await guess(liars[0],'돈가스');await game(p[0],'cancel_round');
  expect((await snapshot(p[0])).round).toBeNull();const rows=await db.query<{n:number}>('select count(*)::int n from app_private.round_results where round_id=$1',[rid]);expect(rows.rows[0].n).toBe(0);expect((await snapshot(p[0])).players.every(x=>x.wins===0)).toBe(true);
  for(const role of ['anon','authenticated','service_role']){await db.exec('set role '+role);try{for(const table of ['guesses','appeals','appeal_votes','round_results','word_aliases'])await expect(db.query('select * from app_private.'+table)).rejects.toThrow(/permission denied/);}finally{await db.exec('reset role');}}
 });
});

describe('spoken answer reveal after every voting result',()=>{
 it('keeps the citizen word hidden after a wrong accusation until host reveal, with auth and replay',async()=>{
  const {p,rid,citizens}=await m5Setup(3);
  await accuse(p,citizens[0]);
  const final=await reveal(p[0]);
  expect(final.round!.phase).toBe('FINAL_RESULT');
  expect(final.round!.m5!.winner).toBe('liar');
  expect(final.round!.m5!.correct_word).toBeNull();
  expect(final.round!.m5!.word_revealed).toBe(false);
  for(const player of p){
   const dto=await snapshot(player);
   expect(dto.round!.m5!.correct_word).toBeNull();
  }
  expect((await game(p[1],'reveal_word',{round_id:rid})).status).toBe(403);
  expect((await game(p[0],'reveal_word',{round_id:rid,extra:true})).status).toBe(400);
  const before=await snapshot(p[0]);
  const id=randomUUID();
  const overrides={request_id:id,expected_version:before.room.version,expected_phase:'FINAL_RESULT'};
  const first=await game(p[0],'reveal_word',{round_id:rid},overrides);
  expect(first.status).toBe(200);
  const firstVersion=(await first.json() as {version:number}).version;
  const repeated=await game(p[0],'reveal_word',{round_id:rid},overrides);
  expect(repeated.status).toBe(200);
  expect((await repeated.json() as {version:number}).version).toBe(firstVersion);
  expect((await game(p[0],'reveal_word',{round_id:rid})).status).toBe(409);
  const visible=await snapshot(p[2]);
  expect(visible.round!.m5!.word_revealed).toBe(true);
  expect(visible.round!.m5!.correct_word).toBe('돈가스');
  expect(visible.players.map(x=>x.wins)).toEqual(final.players.map(x=>x.wins));
 });
 it('also hides the word when citizens eliminate all liars after a wrong guess',async()=>{
  const {p,rid,liars}=await m5Setup(3);
  await accuse(p,liars[0]);await reveal(p[0]);await guess(liars[0],'오답');
  const final=await expire(p[0]);
  expect(final.round!.phase).toBe('FINAL_RESULT');
  expect(final.round!.m5!.winner).toBe('citizen');
  expect(final.round!.m5!.correct_word).toBeNull();
  expect((await game(p[0],'reveal_word',{round_id:rid})).status).toBe(200);
  expect((await snapshot(liars[0])).round!.m5!.correct_word).toBe('돈가스');
 });
});

describe('M5 completed-round lifecycle',()=>{
 it('does not redisplay an older result after a legacy direct restart followed by cancellation',async()=>{
  const{p,citizens}=await m5Setup(3);await accuse(p,citizens[0]);await reveal(p[0]);expect((await snapshot(p[0])).round!.phase).toBe('FINAL_RESULT');
  expect((await game(p[0],'start_round',{}, {expected_phase:'LOBBY'})).status).toBe(200);await game(p[0],'cancel_round');expect((await snapshot(p[0])).round).toBeNull();
 });
});

const disconnect = (s:Issued,seconds=31) => db.query("update app_private.players set last_seen_at=clock_timestamp()-make_interval(secs=>$1) where id=$2",[seconds,s.player_id]);
const heartbeat = (s:Issued) => api.room(request({room_id:s.room_id,action:'heartbeat',request_id:randomUUID()},s.token));
describe('Liar connection authority and lifecycle',()=>{
 it('keeps discussion live and lets the host start voting while a guest is away',async()=>{
  const p=await hints();await finishAll(p);const before=await snapshot(p[0]);await disconnect(p[1]);
  const live=await snapshot(p[0]);expect(live.round!.phase).toBe('DISCUSS');expect(live.round!.deadline_at).toBe(before.round!.deadline_at);expect(live.round!.away_ids).toEqual([p[1].player_id]);
  expect((await game(p[0],'start_vote',{round_id:live.round!.id,skip_timer:true})).status).toBe(200);
  await heartbeat(p[1]);expect((await snapshot(p[1])).round!.phase).toBe('VOTE_1');
 });
 it('allows present participants to acknowledge and waits only for the missing acknowledgement',async()=>{
  const p=await room();await game(p[0],'start_round');const rid=(await snapshot(p[0])).round!.id;await disconnect(p[1]);
  for(const i of [0,2])expect((await game(p[i],'ack_role',{round_id:rid})).status).toBe(200);
  const pending=(await snapshot(p[0])).round!;expect(pending.phase).toBe('REVEAL_ROLE');expect(pending.acknowledged_count).toBe(2);
  await heartbeat(p[1]);expect((await game(p[1],'ack_role',{round_id:rid})).status).toBe(200);expect((await snapshot(p[0])).round!.phase).toBe('HINT');
 });
 it('defers an absent speaker within each lap and advances only after every hint',async()=>{
  const p=await hints(2,60);const first=(await snapshot(p[0])).round!;
  const absent=p.find(s=>s.player_id===first.current_player_id)!;const online=p.filter(s=>s!==absent);
  await disconnect(absent);
  for(let i=0;i<2;i++){const d=(await snapshot(online[0])).round!;expect(d.current_player_id).not.toBe(absent.player_id);const s=online.find(x=>x.player_id===d.current_player_id)!;expect((await game(s,'finish_hint',{round_id:d.id,hint_index:d.hint_index})).status).toBe(200);}
  let d=(await snapshot(online[0])).round!;expect(d.phase).toBe('HINT');expect(d.hint_index).toBe(2);expect(d.current_player_id).toBe(absent.player_id);
  await heartbeat(absent);expect((await game(absent,'finish_hint',{round_id:d.id,hint_index:d.hint_index})).status).toBe(200);
  d=(await snapshot(online[0])).round!;expect(d.hint_round).toBe(2);expect(d.hint_index).toBe(3);
  for(let i=0;i<3;i++){d=(await snapshot(online[0])).round!;expect((await game(p.find(s=>s.player_id===d.current_player_id)!,'finish_hint',{round_id:d.id,hint_index:d.hint_index})).status).toBe(200);}
  expect((await snapshot(online[0])).round!.phase).toBe('DISCUSS');
 });
 it('keeps votes private and accepts the missing participant on return',async()=>{
  const p=await voting();const d=(await snapshot(p[0])).round!;await disconnect(p[1]);
  for(const i of [0,2])expect((await game(p[i],'submit_vote',{round_id:d.id,ballot_no:1,cycle_no:1,target_id:p[1].player_id})).status).toBe(200);
  const pending=(await snapshot(p[0])).round!;expect(pending.phase).toBe('VOTE_1');expect(pending.vote!.submitted_count).toBe(2);expect(pending.vote!.tallies).toEqual([]);
  await heartbeat(p[1]);expect((await game(p[1],'submit_vote',{round_id:d.id,ballot_no:1,cycle_no:1,target_id:p[0].player_id})).status).toBe(200);
  expect((await snapshot(p[0])).round!.phase).toBe('REVEAL_VOTE');
 });
 it('keeps custom roles secret while remaining word submissions proceed',async()=>{
  const p=await room();await settings(p[0],{word_mode:'custom',custom_theme:'Food',language:'en'});await game(p[0],'start_round');const rid=(await snapshot(p[0])).round!.id;await disconnect(p[1]);
  for(const i of [0,2])expect((await game(p[i],'submit_word',{round_id:rid,word:'Apple'})).status).toBe(200);
  for(const s of p){const d=await snapshot(s);expect(d.round!.phase).toBe('COLLECT_WORDS');expect(d.round!.me!.role).toBeNull();expect(d.round!.me!.word).toBeNull();}
  await heartbeat(p[1]);expect((await game(p[1],'submit_word',{round_id:rid,word:'Banana'})).status).toBe(200);expect((await snapshot(p[0])).round!.phase).toBe('REVEAL_ROLE');
 });
 it('preserves manual pause and allows immediate host cancellation',async()=>{
  const p=await hints();const d=(await snapshot(p[0])).round!;await game(p[0],'pause',{round_id:d.id});await disconnect(p[1]);expect((await snapshot(p[0])).round!.phase).toBe('PAUSED_HOST');
  expect((await game(p[0],'cancel_round')).status).toBe(200);expect((await snapshot(p[0])).round).toBeNull();
 });
 it('transfers an absent host once and never delegates to waiting newcomers',async()=>{
  const p=await hints();const waiter=await join(p[0],'늦은손님');for(const s of p)await disconnect(s,61);
  const d=await snapshot(waiter);expect(d.room.host_player_id).toBe(p[0].player_id);expect(d.round!.me).toBeNull();expect(d.round!.phase).toBe('HINT');
  await heartbeat(p[1]);expect((await snapshot(p[1])).room.host_player_id).toBe(p[1].player_id);await heartbeat(p[0]);expect((await snapshot(p[0])).room.host_player_id).toBe(p[1].player_id);
 });
 it('rotates recovered credentials without changing the round or private words',async()=>{
  const p=await hints();const before=(await snapshot(p[1])).round!;await disconnect(p[1]);
  const recover=recoverHandler(rpc,broadcast);const response=await recover(request({room_code:p[1].code,recovery_code:p[1].recovery_code}));expect(response.status).toBe(200);const fresh=await response.json() as Issued;
  const after=(await snapshot(fresh)).round!;expect(after.id).toBe(before.id);expect(after.phase).toBe('HINT');expect(after.me!.word).toBe(before.me!.word);
  expect((await api.snapshot(new Request('https://test.invalid?room_id='+p[1].room_id,{headers:{Authorization:'Bearer '+p[1].token}}))).status).toBe(403);
  expect((await recover(request({room_code:p[1].code,recovery_code:p[1].recovery_code}))).status).toBe(403);
 });
 it('keeps automatic host transfer and heartbeat from extending expiry',async()=>{
  const p=await hints();await db.query("update app_private.rooms set last_activity_at=now()-interval '119 minutes',expires_at=now()+interval '1 minute' where id=$1",[p[0].room_id]);
  const before=(await snapshot(p[1])).room.expires_at;await heartbeat(p[1]);await disconnect(p[0],61);await snapshot(p[1]);expect((await snapshot(p[1])).room.expires_at).toBe(before);
 });
 it('allows a one-character built-in word without weakening custom submission validation',async()=>{
  const p=await room();const host=p[0];await settings(host,{theme:'자연'});await game(host,'start_round');const d=(await snapshot(host)).round!;
  await db.query("update app_private.round_secrets set word='비' where round_id=$1",[d.id]);
  for(const s of p){const own=(await snapshot(s)).round!.me!;expect(own.word).toBe(own.role==='liar'?null:'비');}
  await game(host,'cancel_round');await settings(host,{word_mode:'custom',custom_theme:'자연'});await game(host,'start_round');const r=(await snapshot(host)).round!;
  expect((await game(host,'submit_word',{round_id:r.id,word:'비'})).status).toBe(400);
 });
 it('validates English settings, all 315 English words, and excludes CrossFit from English random',async()=>{
  const p=await room();const host=p[0];expect((await settings(host,{language:'xx'})).status).toBe(400);expect((await settings(p[1],{language:'en'})).status).toBe(403);
  const rows=await db.query<{n:number}>('select count(*)::int n from app_private.builtin_words_en group by category');expect(rows.rows).toHaveLength(9);expect(rows.rows.every(r=>r.n===35)).toBe(true);
  for(const mode of ['classic','confusion']){expect((await settings(host,{language:'en',theme:'음식',game_mode:mode})).status).toBe(200);expect((await game(host,'start_round')).status).toBe(200);const d=(await snapshot(host)).round!;expect(d.language).toBe('en');
   const bank=await db.query<{word:string}>('select word from app_private.builtin_words_en where category=$1',['음식']);for(const s of p){const own=(await snapshot(s)).round!.me!;if(own.word)expect(bank.rows.some(w=>w.word===own.word)).toBe(true);}await game(host,'cancel_round');}
  expect((await settings(host,{language:'en',theme:'random'})).status).toBe(200);for(let i=0;i<4;i++){await game(host,'start_round');expect((await snapshot(host)).round!.theme).not.toBe('크로스핏');await game(host,'cancel_round');}
  await db.exec('set role anon');try{await expect(db.query('select * from app_private.builtin_words_en')).rejects.toThrow(/permission denied/);}finally{await db.exec('reset role');}
 });
 it('maintains abandoned rooms without clients and cascades closed/expired results and sessions only',async()=>{
  const {p,liars}=await m5Setup(3);await accuse(p,liars[0]);await reveal(p[0]);await guess(liars[0],'돈가스');await expire(p[0]);expect((await snapshot(p[0])).round!.phase).toBe('FINAL_RESULT');
  const expiredRid=(await snapshot(p[0])).round!.id;
  const keep=await room(1);const closed=await room(1);const closing=await snapshot(closed[0]);await api.room(request({room_id:closed[0].room_id,action:'close_room',expected_version:closing.room.version,request_id:randomUUID()},closed[0].token));
  const abandoned=await hints();for(const s of abandoned)await disconnect(s,61);
  await db.query("update app_private.rooms set expires_at=now()-interval '1 second' where id=$1",[p[0].room_id]);
  await db.exec('select app_private.maintain_rooms()');
  for(const table of ['rooms','players','rounds','round_players','command_receipts']){const column=table==='rooms'?'id':'room_id';expect((await db.query<{n:number}>(`select count(*)::int n from app_private.${table} where ${column}=$1`,[p[0].room_id])).rows[0].n).toBe(0);}
  for(const table of ['round_secrets','guesses','appeals','appeal_votes','round_results','votes','word_candidates'])expect((await db.query<{n:number}>(`select count(*)::int n from app_private.${table} where round_id=$1`,[expiredRid])).rows[0].n).toBe(0);
  expect((await db.query<{n:number}>('select count(*)::int n from app_private.rooms where id=$1',[closed[0].room_id])).rows[0].n).toBe(0);
  expect((await snapshot(keep[0])).room.id).toBe(keep[0].room_id);expect((await snapshot(abandoned[0])).round!.phase).toBe('HINT');
  for(const role of ['anon','authenticated','service_role']){await db.exec('set role '+role);try{await expect(db.query('select app_private.maintain_rooms()')).rejects.toThrow(/permission denied/);}finally{await db.exec('reset role');}}
 });
});
