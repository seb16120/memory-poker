alter table memory_poker_private.rooms
  add column match_version integer not null default 1,
  add column time_wins integer[] not null default array[0, 0],
  add column best_hands integer[] not null default array[0, 0],
  add column rematch boolean[] not null default array[false, false],
  add column rematch_closed boolean not null default false;

create or replace function memory_poker_private.resolve(room memory_poker_private.rooms)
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

  if first_hand is not null then
    first_rank := array(select jsonb_array_elements_text(first_hand->'rank')::integer);
    if first_rank = best_rank then room.best_hands[1] := room.best_hands[1] + 1; end if;
  end if;
  if second_hand is not null then
    second_rank := array(select jsonb_array_elements_text(second_hand->'rank')::integer);
    if second_rank = best_rank then room.best_hands[2] := room.best_hands[2] + 1; end if;
  end if;
  if reason = 'time' then room.time_wins[winner] := room.time_wins[winner] + 1; end if;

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

create or replace function memory_poker_private.dispatch(p_action text, p_payload jsonb)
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

    if p_action = 'leave' and coalesce((p_payload->>'match')::integer, room.match_version) = room.match_version then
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
      else
        room.rematch := array[false, false];
        room.rematch_closed := true;
      end if;
    elsif p_action = 'ready' and room.phase in ('lobby', 'reveal')
      and coalesce((p_payload->>'round')::integer, room.round_version) = room.round_version then
      room.ready[seat] := true;
    elsif p_action = 'rematch' and room.phase = 'finished' and room.winner is not null
      and not room.rematch_closed and room.members[2] is not null and (p_payload->>'match')::integer = room.match_version then
      room.rematch[seat] := true;
      if room.rematch[1] and room.rematch[2] then
        room.match_version := room.match_version + 1;
        room.rematch := array[false, false];
        room.scores := array[0, 0];
        room.time_wins := array[0, 0];
        room.best_hands := array[0, 0];
        room.round_number := 0;
        room.result := null;
        room.winner := null;
        room.expires_at := tick + interval '12 hours';
        room.phase := 'lobby';
        room.ready := array[true, true];
      end if;
    end if;

    if room.phase in ('lobby', 'reveal') and room.members[2] is not null
      and room.ready[1] and room.ready[2] then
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
         common, starts_at, memory_until, placement_until, first_picks, second_picks, locked, result, winner,
         match_version, time_wins, best_hands, rematch, rematch_closed, expires_at)
       = (room.members, room.names, room.seen, room.ready, room.scores, room.phase, room.round_number,
          room.round_version, room.board, room.common, room.starts_at, room.memory_until, room.placement_until,
          room.first_picks, room.second_picks, room.locked, room.result, room.winner,
          room.match_version, room.time_wins, room.best_hands, room.rematch, room.rematch_closed, room.expires_at)
      where id = room.id;
    end if;
  end if;

  return jsonb_build_object(
    'id', room.id, 'code', room.code, 'seat', seat, 'phase', room.phase, 'names', room.names,
    'ready', room.ready, 'scores', room.scores, 'grid', room.grid, 'target', room.target,
    'memorySeconds', room.memory_seconds, 'placementSeconds', room.placement_seconds,
    'roundNumber', room.round_number, 'roundVersion', room.round_version, 'matchVersion', room.match_version,
    'timeWins', room.time_wins, 'bestHands', room.best_hands, 'rematch', room.rematch,
    'rematchClosed', room.rematch_closed,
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
