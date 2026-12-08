-- Spoken guess is a final, host-controlled reveal in every outcome.
-- Do not alter the established guess/appeal adjudication or wins.
alter table app_private.rounds
 add column word_revealed boolean not null default false;

-- Preserve word visibility in games already finished before this release.
update app_private.rounds set word_revealed=true where phase='FINAL_RESULT';

-- Authenticated host-only operation. Preserve command idempotency and
-- send one version bump to all clients after the secret is revealed.
create function app_private.reveal_liar_word(
  p_credential_hash text,p_room uuid,p_payload jsonb,
  p_expected_version integer,p_expected_phase text,p_request_id uuid
) returns jsonb language plpgsql security definer set search_path='' as $$
declare r app_private.rooms;g app_private.rounds;v_me uuid;
  v_fingerprint jsonb;receipt app_private.command_receipts;v_result jsonb;
begin
 if not exists(select 1 from app_private.players
  where room_id=p_room and credential_hash=p_credential_hash and status<>'left')
  then raise exception 'FORBIDDEN' using errcode='P0001'; end if;
 select * into r from app_private.rooms where id=p_room for update;
 select id into v_me from app_private.players
  where room_id=p_room and credential_hash=p_credential_hash and status<>'left' for update;
 if v_me is null then raise exception 'FORBIDDEN' using errcode='P0001';end if;
 if r.status<>'open' or r.expires_at<=now() then raise exception 'ROOM_CLOSED' using errcode='P0001';end if;
 if r.game_type<>'liar' then raise exception 'PHASE_CONFLICT' using errcode='P0001';end if;
 if p_request_id is null or p_expected_version is null or p_expected_phase is null
    or jsonb_typeof(p_payload) is distinct from 'object' then
  raise exception 'INVALID_REQUEST' using errcode='P0001';end if;
 v_fingerprint:=jsonb_build_object('room',p_room,'action','reveal_word',
   'payload',p_payload,'version',p_expected_version,'phase',p_expected_phase);
 select * into receipt from app_private.command_receipts
  where player_id=v_me and request_id=p_request_id;
 if found then
  if receipt.fingerprint<>v_fingerprint then raise exception 'REQUEST_CONFLICT' using errcode='P0001';end if;
  return receipt.response_meta||jsonb_build_object('changed',false);
 end if;
 if r.host_player_id<>v_me then raise exception 'HOST_ONLY' using errcode='P0001';end if;
 if r.version is distinct from p_expected_version then raise exception 'VERSION_CONFLICT' using errcode='P0001';end if;
 select * into g from app_private.rounds
  where room_id=p_room and (ended_at is null or phase='FINAL_RESULT')
  order by (ended_at is null) desc,created_at desc limit 1 for update;
 if g.id is null or g.phase<>'FINAL_RESULT' or g.word_revealed
   or p_expected_phase<>'FINAL_RESULT'
   or p_payload->>'round_id' is distinct from g.id::text then
   raise exception 'PHASE_CONFLICT' using errcode='P0001';end if;
 if (p_payload - 'round_id')<>'{}'::jsonb then
   raise exception 'INVALID_REQUEST' using errcode='P0001';end if;
 update app_private.rounds set word_revealed=true,version=version+1 where id=g.id;
 v_result:=jsonb_build_object('version',app_private.bump(p_room),'changed',true);
 insert into app_private.command_receipts(room_id,player_id,request_id,fingerprint,response_meta,created_at)
 values(p_room,v_me,p_request_id,v_fingerprint,v_result,now());
 update app_private.players set last_seen_at=clock_timestamp() where id=v_me;
 perform app_private.touch_room(p_room);
 return v_result;
end; $$;
revoke all on function app_private.reveal_liar_word(text,uuid,jsonb,integer,text,uuid) from public,anon,authenticated,service_role;

-- The final answer is never included in the API snapshot until host reveals it.
CREATE OR REPLACE FUNCTION app_private.room_dto(p_room uuid, p_me uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select case when g.id is null or base.value->'round' is null or base.value->'round'='null'::jsonb then base.value
 else base.value||jsonb_build_object('round',(base.value->'round')||jsonb_build_object(
  'm5',(base.value->'round'->'m5')||jsonb_build_object(
    'word_revealed',g.word_revealed,
    'correct_word',case when g.phase='FINAL_RESULT' and g.word_revealed
      then base.value->'round'->'m5'->'correct_word' else 'null'::jsonb end),
  'language',coalesce(g.config->>'language','ko'),
  'current_player_id',case when g.phase='HINT' or (g.phase='PAUSED_HOST' and g.paused_phase='HINT') then app_private.liar_hint_speaker(g.id) else null end,
  'hint_pending_ids',case when g.phase='HINT' then coalesce((select jsonb_agg(rp.player_id order by rp.turn_order) from app_private.round_players rp where rp.round_id=g.id and rp.hints_done=g.hint_index/(select count(*)::int from app_private.round_players where round_id=g.id)),'[]'::jsonb) else '[]'::jsonb end,
  'away_ids',coalesce((select jsonb_agg(p.id order by p.join_order) from app_private.round_players rp join app_private.players p on p.id=rp.player_id where rp.round_id=g.id and rp.eliminated_at is null and (p.status='left' or p.last_seen_at<=statement_timestamp()-interval '30 seconds')),'[]'::jsonb)
 )) end
 from (select app_private.room_dto_before_liar_continue(p_room,p_me) value) base
 left join lateral(select * from app_private.rounds where room_id=p_room and (ended_at is null or phase='FINAL_RESULT') order by (ended_at is null) desc,created_at desc limit 1) g on true;
$function$;

-- Keep the current Mafia guard and every other game command unchanged.
CREATE OR REPLACE FUNCTION public.game_command(p_credential_hash text, p_room uuid, p_action text, p_payload jsonb, p_expected_version integer, p_expected_phase text, p_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
 if exists(select 1 from app_private.rooms where id=p_room and game_type='mafia') then
  if not exists(select 1 from app_private.players where room_id=p_room and credential_hash=p_credential_hash and status<>'left') then
   raise exception 'FORBIDDEN' using errcode='P0001';
  end if;
  raise exception 'GAME_NOT_READY' using errcode='P0001';
 end if;
 if p_action='reveal_word' then
  return app_private.reveal_liar_word(p_credential_hash,p_room,p_payload,p_expected_version,p_expected_phase,p_request_id);
 end if;
 return app_private.game_command_before_mafia(p_credential_hash,p_room,p_action,p_payload,p_expected_version,p_expected_phase,p_request_id);
end; $function$;
revoke all on function public.game_command(text,uuid,text,jsonb,integer,text,uuid) from public,anon,authenticated;
grant execute on function public.game_command(text,uuid,text,jsonb,integer,text,uuid) to service_role;
