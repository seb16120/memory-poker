create schema memory_poker_private;
revoke all on schema memory_poker_private from public, anon, authenticated;
grant usage on schema memory_poker_private to authenticated;

create table memory_poker_private.rooms (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  members uuid[] not null,
  names text[] not null,
  seen timestamptz[] not null,
  ready boolean[] not null default array[false, false],
  scores integer[] not null default array[0, 0],
  grid integer not null check (grid in (9, 16)),
  target integer not null check (target in (3, 5, 7)),
  memory_seconds integer not null check (memory_seconds in (20, 30, 45, 60)),
  placement_seconds integer not null check (placement_seconds in (0, 20, 30, 45, 60)),
  phase text not null default 'lobby',
  round_number integer not null default 0,
  round_version integer not null default 0,
  board integer[],
  common integer[],
  starts_at timestamptz,
  memory_until timestamptz,
  placement_until timestamptz,
  first_picks integer[] not null default '{}',
  second_picks integer[] not null default '{}',
  locked timestamptz[] not null default array[null::timestamptz, null],
  result jsonb,
  winner integer,
  expires_at timestamptz not null default (now() + interval '12 hours')
);

alter table memory_poker_private.rooms enable row level security;
revoke all on memory_poker_private.rooms from public, anon, authenticated;

create function memory_poker_private.rank_hand(cards integer[])
returns integer[] language plpgsql immutable set search_path = '' as $$
declare
  ranks integer[];
  groups integer[];
  counts integer[];
  flush boolean;
  straight integer;
begin
  select array_agg(card % 13 + 2 order by card % 13 desc), count(distinct card / 13) = 1
  into ranks, flush
  from unnest(cards) card;

  select array_agg(rank order by n desc, rank desc), array_agg(n order by n desc, rank desc)
  into groups, counts
  from (select rank, count(*)::integer n from unnest(ranks) rank group by rank) grouped;

  if cardinality(groups) = 5 then
    if ranks = array[14, 5, 4, 3, 2] then straight := 5;
    elsif ranks[1] - ranks[5] = 4 then straight := ranks[1];
    end if;
  end if;
  if flush and straight = 14 then return array[9]; end if;
  if flush and straight is not null then return array[8, straight]; end if;
  if counts[1] = 4 then return array[7] || groups; end if;
  if counts[1] = 3 and counts[2] = 2 then return array[6] || groups; end if;
  if flush then return array[5] || ranks; end if;
  if straight is not null then return array[4, straight]; end if;
  if counts[1] = 3 then return array[3] || groups; end if;
  if counts[1] = 2 and counts[2] = 2 then return array[2] || groups; end if;
  if counts[1] = 2 then return array[1] || groups; end if;
  return array[0] || ranks;
end;
$$;

create function memory_poker_private.hand(board integer[], common integer[], picks integer[])
returns jsonb language sql immutable set search_path = '' as $$
  select case when cardinality(picks) = 2 then
    jsonb_build_object('cards', cards, 'rank', memory_poker_private.rank_hand(cards))
  end
  from (select common || array[board[picks[1]+1], board[picks[2]+1]] as cards) dealt;
$$;

create function memory_poker_private.resolve(room memory_poker_private.rooms)
returns memory_poker_private.rooms language plpgsql set search_path = '' as $$
declare
  first_hand jsonb := memory_poker_private.hand(room.board, room.common, room.first_picks);
  second_hand jsonb := memory_poker_private.hand(room.board, room.common, room.second_picks);
  first_rank integer[];
  second_rank integer[];
  best_rank integer[];
  candidate_rank integer[];
  best_picks integer[];
  first_ms integer := round(extract(epoch from (room.locked[1] - room.memory_until)) * 1000)::integer;
  second_ms integer := round(extract(epoch from (room.locked[2] - room.memory_until)) * 1000)::integer;
  winner integer;
  reason text;
begin
  if first_hand is null or second_hand is null then
    winner := case when first_hand is not null then 1 when second_hand is not null then 2 end;
    reason := case when winner is null then 'both_incomplete' else 'incomplete' end;
  else
    select array(select jsonb_array_elements_text(first_hand->'rank')::integer) into first_rank;
    select array(select jsonb_array_elements_text(second_hand->'rank')::integer) into second_rank;
    if first_rank <> second_rank then
      winner := case when first_rank > second_rank then 1 else 2 end;
      reason := 'rank';
    else
      winner := case when first_ms < second_ms then 1 when second_ms < first_ms then 2 end;
      reason := case when winner is null then 'tie' else 'time' end;
    end if;
  end if;

  for a in 0..(room.grid - 2) loop
    for b in (a + 1)..(room.grid - 1) loop
      candidate_rank := memory_poker_private.rank_hand(room.common || array[room.board[a+1], room.board[b+1]]);
      if best_rank is null or candidate_rank > best_rank then
        best_rank := candidate_rank;
        best_picks := array[a,b];
      end if;
    end loop;
  end loop;

  room.result := jsonb_build_object(
    'winner', winner, 'reason', reason, 'first', first_hand, 'second', second_hand,
    'firstPicks', room.first_picks, 'secondPicks', room.second_picks,
    'firstMs', first_ms, 'secondMs', second_ms, 'bestPicks', best_picks,
    'best', memory_poker_private.hand(room.board, room.common, best_picks)
  );
  room.phase := 'reveal';
  room.ready := array[false, false];
  if winner is not null then
    room.scores[winner] := room.scores[winner] + 1;
    if room.scores[winner] >= room.target then
      room.phase := 'finished';
      room.winner := winner;
    end if;
  end if;
  return room;
end;
$$;

create function memory_poker_private.dispatch(p_action text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  player uuid := auth.uid();
  room memory_poker_private.rooms;
  previous memory_poker_private.rooms;
  tick timestamptz := clock_timestamp();
  room_code text;
  nickname text := btrim(p_payload->>'name');
  seat integer;
  other integer;
  selected integer[];
  deal integer[];
  grid_size integer;
  presence_timeout interval := interval '12 seconds';
  grace_period interval := interval '60 seconds';
begin
  if player is null then raise exception 'AUTH_REQUIRED'; end if;

  if p_action in ('create', 'join') and (nickname is null or char_length(nickname) not between 1 and 24) then
    raise exception 'INVALID_NAME';
  end if;

  if p_action = 'create' then
    loop
      room_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
      insert into memory_poker_private.rooms(code, members, names, seen, grid, target, memory_seconds, placement_seconds)
      values(room_code, array[player, null], array[nickname, null], array[tick, null],
        (p_payload->>'grid')::integer, (p_payload->>'target')::integer,
        (p_payload->>'memorySeconds')::integer, (p_payload->>'placementSeconds')::integer)
      on conflict (code) do nothing returning * into room;
      exit when found;
    end loop;
    seat := 1;
  else
    if p_action = 'join' then
      select * into room from memory_poker_private.rooms
      where code = upper(btrim(p_payload->>'code')) and expires_at > tick for update;
    else
      select * into room from memory_poker_private.rooms
      where id = (p_payload->>'id')::uuid and player = any(members) and expires_at > tick for update;
    end if;
    if not found then raise exception 'ROOM_NOT_FOUND'; end if;
    previous := room;
    seat := array_position(room.members, player);
    if p_action = 'join' and seat is null then
      if room.phase <> 'lobby' or room.members[2] is not null then raise exception 'ROOM_FULL'; end if;
      room.members[2] := player;
      room.names[2] := nickname;
      seat := 2;
    end if;
    if seat is null then raise exception 'NOT_MEMBER'; end if;
    other := 3 - seat;

    -- The presence grace period starts once the last heartbeat is considered stale.
    if room.phase in ('memory', 'pick', 'reveal') and room.placement_seconds = 0
      and room.seen[seat] >= tick - presence_timeout
      and room.seen[other] <= tick - presence_timeout - grace_period
    then
      room.phase := 'finished';
      room.winner := seat;
      room.result := jsonb_build_object('winner', seat, 'reason', 'disconnect');
    end if;

    if room.seen[seat] is null or room.seen[seat] <= tick - interval '3 seconds' then
      room.seen[seat] := tick;
    end if;
    if room.phase = 'memory' and tick >= room.memory_until then room.phase := 'pick'; end if;

    if p_action = 'leave' then
      if room.phase = 'lobby' then
        if seat = 2 then
          room.members[2] := null;
          room.names[2] := null;
          room.seen[2] := null;
          room.ready := array[false, false];
        else
          room.phase := 'finished';
          room.result := jsonb_build_object('reason', 'closed');
        end if;
      elsif room.phase <> 'finished' then
        room.phase := 'finished';
        room.winner := other;
        room.result := jsonb_build_object('winner', other, 'reason', 'left');
      end if;
    elsif p_action = 'ready' and room.phase in ('lobby', 'reveal') then
      room.ready[seat] := true;
      if room.members[2] is not null and room.ready[1] and room.ready[2] then
        grid_size := room.grid;
        select array_agg(card order by ord) into deal
        from (
          select card, random() as ord from generate_series(0,51) card order by ord limit grid_size + 3
        ) shuffled;
        if room.result is null or room.result->>'winner' is not null then
          room.round_number := room.round_number + 1;
        end if;
        room.round_version := room.round_version + 1;
        room.starts_at := tick + interval '3 seconds';
        room.memory_until := room.starts_at + make_interval(secs => room.memory_seconds);
        room.placement_until := case when room.placement_seconds > 0
          then room.memory_until + make_interval(secs => room.placement_seconds) end;
        room.board := deal[1:grid_size];
        room.common := deal[grid_size+1:grid_size+3];
        room.first_picks := '{}';
        room.second_picks := '{}';
        room.locked := array[null::timestamptz, null];
        room.result := null;
        room.phase := 'memory';
        room.ready := array[false, false];
      end if;
    end if;

    if room.phase = 'pick' then
      if room.placement_until is not null and tick >= room.placement_until then
        room.locked := array[coalesce(room.locked[1], room.placement_until), coalesce(room.locked[2], room.placement_until)];
      elsif p_action in ('draft', 'confirm') and room.locked[seat] is null
        and (p_payload->>'round')::integer = room.round_version then
        selected := array(select jsonb_array_elements_text(p_payload->'picks')::integer);
        if cardinality(selected) > 2
          or exists(select 1 from unnest(selected) p where p is null or p < 0 or p >= room.grid)
          or (select count(distinct p) from unnest(selected) p) <> cardinality(selected)
          or (p_action = 'confirm' and cardinality(selected) <> 2)
        then raise exception 'INVALID_PICKS'; end if;
        if seat = 1 then room.first_picks := selected; else room.second_picks := selected; end if;
        if p_action = 'confirm' then room.locked[seat] := tick; end if;
      end if;
      if room.locked[1] is not null and room.locked[2] is not null then
        room := memory_poker_private.resolve(room);
      end if;
    end if;

    if room is distinct from previous then
      update memory_poker_private.rooms set
        (members, names, seen, ready, scores, phase, round_number, round_version, board,
         common, starts_at, memory_until, placement_until, first_picks, second_picks, locked, result, winner)
       = (room.members, room.names, room.seen, room.ready, room.scores, room.phase, room.round_number,
          room.round_version, room.board, room.common, room.starts_at, room.memory_until, room.placement_until,
          room.first_picks, room.second_picks, room.locked, room.result, room.winner)
      where id = room.id;
    end if;
  end if;

  return jsonb_build_object(
    'id', room.id, 'code', room.code, 'seat', seat, 'phase', room.phase, 'names', room.names,
    'ready', room.ready, 'scores', room.scores, 'grid', room.grid, 'target', room.target,
    'memorySeconds', room.memory_seconds, 'placementSeconds', room.placement_seconds,
    'roundNumber', room.round_number, 'roundVersion', room.round_version,
    'serverNow', tick, 'startsAt', room.starts_at, 'memoryUntil', room.memory_until,
    'placementUntil', room.placement_until, 'winner', room.winner, 'result', room.result,
    'board', case when room.phase = 'memory' and tick >= room.starts_at then room.board
      when room.result ? 'best' then room.board end,
    'common', case when room.phase = 'pick' or room.result ? 'best' then room.common end,
    'ownPicks', case when seat = 1 then room.first_picks else room.second_picks end,
    'locks', array[room.locked[1] is not null, room.locked[2] is not null],
    'opponentMissingSince', case when room.seen[3-seat] < tick - presence_timeout
      then room.seen[3-seat] + presence_timeout end
  );
end;
$$;

revoke all on all functions in schema memory_poker_private from public, anon, authenticated;
grant execute on function memory_poker_private.dispatch(text, jsonb) to authenticated;

create function public.memory_poker_online(p_action text, p_payload jsonb default '{}')
returns jsonb language sql security invoker set search_path = '' as $$
  select memory_poker_private.dispatch(p_action, p_payload);
$$;

revoke all on function public.memory_poker_online(text, jsonb) from public, anon, authenticated;
grant execute on function public.memory_poker_online(text, jsonb) to authenticated;
