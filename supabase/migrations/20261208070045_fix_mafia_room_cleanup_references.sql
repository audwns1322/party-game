-- Preserve the original room retention policy and fix its Mafia-specific
-- foreign-key deletion order. This patch was applied to Supabase as migration
-- 20261208070045 before being recorded in the repository.
create or replace function app_private.maintain_rooms_before_mafia_reconnect() returns integer
language plpgsql volatile security definer set search_path='' as $$
declare r app_private.rooms;v_deleted integer:=0;
begin
 if not pg_try_advisory_xact_lock(hashtext('party-game-maintenance')) then return 0;end if;
 for r in select * from app_private.rooms order by id for update skip locked loop
  if r.status='closed' or r.expires_at<=now() then
   -- Mafia target references do not have ON DELETE CASCADE to players.
   -- Remove a finished or expired Mafia round first so its child rows cascade.
   if r.game_type='mafia' then
    delete from app_private.mafia_rounds where room_id=r.id;
   end if;
   delete from app_private.rooms where id=r.id;
   v_deleted:=v_deleted+1;
  else
   perform app_private.advance_discussion(r.id);
  end if;
 end loop;
 delete from app_private.rate_limits where window_start<now()-interval '1 day';
 return v_deleted;
end; $$;
revoke all on function app_private.maintain_rooms_before_mafia_reconnect() from public,anon,authenticated,service_role;
