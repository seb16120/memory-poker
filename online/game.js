import { renderQr } from './qr.js';

const endpoint = 'https://lktwlonqzlhhkxiggotb.supabase.co';
const publishableKey = 'sb_publishable_Y50D4D2mUasb9eMDUhrw6g_hNojHzeO';
const sessionKey = 'memory-poker:guest';
const roomKey = 'memory-poker:room';
const ranks = ['2','3','4','5','6','7','8','9','10','V','D','R','A'];
const suits = ['♠','♥','♦','♣'];
const handNames = ['Carte haute','Paire','Deux paires','Brelan','Quinte','Couleur','Full','Carré','Quinte flush','Quinte flush royale'];
const number = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const $ = id => document.getElementById(id);
const show = (id, visible) => { $(id).hidden = !visible; };
const label = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value; };
const gameStarted = new Set(['memory', 'pick', 'reveal']);
let state = null;
let offset = 0;
let picks = [];
let draftsPending = 0;
let queue = Promise.resolve();
let polling = false;
let reconnecting = false;
let connectionMessageTimer;
let roomToResume = null;
let confirming = false;
let requestingRematch = false;
let lastFinishedPoll = 0;
let boardKey = '';
let playersKey = '';
let handsKey = '';
let session = readSession();

function readSession() {
  try { return JSON.parse(localStorage.getItem(sessionKey)); }
  catch { return null; }
}

function enqueue(operation) {
  const running = queue.then(operation);
  queue = running.catch(() => {});
  return running;
}

class ApiError extends Error {
  constructor(status, body) {
    super(body.message ?? body.msg ?? body.error_description ?? 'Supabase est indisponible.');
    this.status = status;
    this.code = body.code ?? body.error_code;
  }
}

class ConnectionError extends Error {}

async function request(path, body, token) {
  const headers = { apikey: publishableKey, 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  try {
    const response = await fetch(endpoint + path, {
      method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000)
    });
    if ([502, 503, 504].includes(response.status)) throw new ConnectionError('Connexion interrompue.');
    const result = await response.json();
    if (!response.ok) throw new ApiError(response.status, result);
    return result;
  } catch (error) {
    if (error instanceof ApiError || error instanceof ConnectionError) throw error;
    throw new ConnectionError('Connexion interrompue.', { cause: error });
  }
}

async function guest() {
  if (session?.access_token && session.expires_at * 1000 > Date.now() + 30000) return session;
  const old = session;
  if (old?.refresh_token) {
    try {
      session = await request('/auth/v1/token?grant_type=refresh_token', { refresh_token: old.refresh_token });
    } catch (error) {
      if (![400, 401, 403].includes(error.status)) throw error;
      session = null;
    }
  }
  if (!session?.access_token) session = await request('/auth/v1/signup', { data: {} });
  session.expires_at ??= Math.floor(Date.now() / 1000) + session.expires_in;
  localStorage.setItem(sessionKey, JSON.stringify(session));
  return session;
}

async function rpc(action, payload) {
  const identity = await guest();
  const path = '/rest/v1/rpc/memory_poker_online';
  const body = { p_action: action, p_payload: payload };
  try { return await request(path, body, identity.access_token); }
  catch (error) {
    if (error.status !== 401) throw error;
    session.expires_at = 0;
    return request(path, body, (await guest()).access_token);
  }
}

function friendly(error) {
  const known = {
    ROOM_NOT_FOUND: 'Salon introuvable ou expiré.',
    NOT_MEMBER: 'Ce navigateur ne fait plus partie du salon.',
    ROOM_FULL: 'Ce salon est complet ou la partie a commencé.',
    INVALID_NAME: 'Entre un pseudo de 1 à 24 caractères.',
    INVALID_PICKS: 'Choisis deux emplacements différents.',
    CAPTCHA_REQUIRED: 'Le projet Supabase demande une vérification avant la connexion.'
  };
  return known[error.message] ?? known[error.code] ?? (
    error instanceof ApiError ? error.message : 'Connexion interrompue. Vérifie ton réseau puis réessaie.'
  );
}

function showConnection(message) {
  clearTimeout(connectionMessageTimer);
  label('connection-status', message);
  show('connection-status', message !== '');
}

function connectionInterrupted() {
  if (reconnecting) return;
  reconnecting = true;
  showConnection('Connexion interrompue · reconnexion…');
  render();
}

function handleRoomError(error) {
  if (error instanceof ConnectionError) connectionInterrupted();
  else label('notice', friendly(error));
}

function playerLines() {
  const key = JSON.stringify([state.names, state.ready, state.scores, state.locks, state.phase]);
  if (key === playersKey) return;
  playersKey = key;
  $('players').replaceChildren(...state.names.map((name, index) => {
    const row = document.createElement('div');
    row.className = 'player';
    const title = document.createElement('strong');
    title.textContent = name ? name + (state.seat === index + 1 ? ' (toi)' : '') : 'Place libre';
    const value = document.createElement('small');
    const status = (state.phase === 'lobby' || state.phase === 'reveal') && state.ready[index]
      ? ' · Prêt' : (state.phase === 'pick' && state.locks[index] ? ' · Validé' : '');
    value.textContent = 'Score ' + state.scores[index] + ' / ' + state.target + status;
    row.append(title, value);
    return row;
  }));
}

function cardText(card) {
  return ranks[card % 13] + suits[Math.floor(card / 13)];
}

function cardNode(card, slot, interactive, markers, hasBest) {
  const node = document.createElement(interactive ? 'button' : 'span');
  node.className = 'card';
  if (card === null) node.classList.add('back');
  if (card !== null && [1,2].includes(Math.floor(card / 13))) node.classList.add('red');
  if (hasBest) node.classList.add('best');
  node.textContent = card === null ? String(slot + 1) : cardText(card);
  node.setAttribute('aria-label', (slot === null ? '' : 'Carte ' + (slot + 1) + ' ') + (card === null ? '' : cardText(card)));
  if (interactive) {
    node.type = 'button';
    node.dataset.slot = String(slot);
    node.setAttribute('aria-pressed', String(picks.includes(slot)));
  }
  if (markers) {
    const badge = document.createElement('small');
    badge.className = 'markers';
    badge.textContent = markers;
    node.append(badge);
  }
  return node;
}

function renderTable(phase, locked) {
  const result = state.result;
  const reveal = result?.best != null;
  const interactive = phase === 'pick' && !locked && !reconnecting;
  const key = JSON.stringify([phase, interactive, state.grid, state.roundVersion, state.board, state.common, picks, result]);
  if (key === boardKey) return;
  boardKey = key;
  const focusSlot = document.activeElement?.dataset.slot;
  const visible = ['memory','preparing','transition','pick','resolving'].includes(phase) || reveal;
  show('table', visible);
  show('legend', reveal);
  const common = ['pick','resolving'].includes(phase) || reveal ? state.common : null;
  show('common-area', common !== null);
  $('common').replaceChildren(...(common ?? []).map(card => cardNode(card, null, false, '', false)));
  $('board').style.setProperty('--side', Math.sqrt(state.grid));
  label('grid-label', 'Grille de ' + state.grid + ' cartes');
  const faces = (phase === 'memory' || reveal) ? state.board : null;
  const cards = Array.from({ length: state.grid }, (_, slot) => {
    const best = reveal && result.bestPicks.includes(slot);
    const markers = reveal
      ? (result.firstPicks.includes(slot) ? '①' : '') + (result.secondPicks.includes(slot) ? '②' : '') + (best ? '★' : '')
      : (['pick','resolving'].includes(phase) && picks.includes(slot) ? '●' : '');
    return cardNode(faces?.[slot] ?? null, slot, interactive, markers, best);
  });
  $('board').replaceChildren(...cards);
  if (focusSlot !== undefined && interactive) cards[Number(focusSlot)]?.focus({ preventScroll: true });
}

function resultDetails() {
  const result = state.result;
  show('hands', Boolean(result?.best));
  const key = JSON.stringify([state.names, result]);
  if (!result?.best || key === handsKey) return;
  handsKey = key;
  $('hands').replaceChildren(...[
    [state.names[0], result.first, result.firstMs],
    [state.names[1], result.second, result.secondMs],
    ['★ Meilleure main possible', result.best, null]
  ].map(([name, hand, ms]) => {
    const row = document.createElement('p');
    const title = document.createElement('strong');
    title.textContent = name;
    const value = hand ? handNames[hand.rank[0]] + ' · ' + hand.cards.map(cardText).join(' ') : 'Main incomplète';
    row.append(title, document.createTextNode(' · ' + value + (ms === null ? '' : ' · ' + number.format(ms / 1000) + ' s')));
    return row;
  }));
}

function renderLobbySettings() {
  const side = Math.sqrt(state.grid);
  label('room-grid', side + ' × ' + side + ' · ' + state.grid + ' cartes');
  label('room-target', 'FT' + state.target + ' / BO' + (state.target * 2 - 1));
  label('room-memory', state.memorySeconds + ' s');
  label('room-placement', state.placementSeconds ? state.placementSeconds + ' s' : '∞ Illimité');
}

function renderMatchEnd() {
  const finished = state.phase === 'finished';
  const completed = finished && state.winner != null && Boolean(state.names[1]);
  show('after-match', finished);
  show('match-summary', completed);
  show('rematch', completed && state.matchVersion != null && !state.rematchClosed);
  if (!completed) {
    show('rematch-status', false);
    return;
  }
  for (const [index, side] of ['first', 'second'].entries()) {
    label('stats-' + side, state.names[index]);
    label('score-' + side, String(state.scores[index]));
    label('time-' + side, String(state.timeWins?.[index] ?? 0));
    label('best-' + side, String(state.bestHands?.[index] ?? 0));
  }
  const own = state.seat - 1;
  const accepted = Boolean(state.rematch?.[own]);
  const invited = Boolean(state.rematch?.[1 - own]);
  $('rematch').disabled = accepted || requestingRematch || reconnecting;
  $('another').disabled = reconnecting;
  label('rematch', accepted ? 'Revanche acceptée' : 'Revanche');
  show('rematch-status', state.rematchClosed || accepted || invited);
  if (state.rematchClosed) {
    label('rematch-status', 'L’autre joueur a quitté le salon. La revanche est annulée.');
  } else {
    label('rematch-status', accepted ? 'En attente de l’autre joueur.' : 'Ton adversaire propose une revanche.');
  }
}

function serverTime() { return performance.now() + offset; }
function msUntil(time, now) { return time ? Date.parse(time) - now : Infinity; }
function secondsLeft(ms) { return Math.max(0, Math.ceil(ms / 1000)) + ' s'; }

function render() {
  if (!state) return;
  const now = serverTime();
  const own = state.seat - 1;
  let phase = state.phase;
  const remaining = msUntil(phase === 'memory' ? state.memoryUntil : state.placementUntil, now);
  if (phase === 'memory') {
    if (msUntil(state.startsAt, now) > 0) phase = 'preparing';
    else if (remaining <= 0) phase = 'transition';
  }
  if (phase === 'pick' && remaining <= 0) phase = 'resolving';

  const locked = state.locks[own] || confirming;
  const winnerSeat = state.winner ?? state.result?.winner;
  const winnerName = state.names[winnerSeat - 1];
  const forfeitingName = state.names[2 - winnerSeat] ?? 'Un joueur';
  const title = {
    lobby: 'Salon privé', preparing: 'Préparez-vous', memory: 'Mémorisez les cartes', transition: 'Cartes retournées',
    pick: locked ? 'Jetons validés' : 'Place tes jetons', resolving: 'Temps écoulé',
    reveal: winnerName ? winnerName + ' gagne la manche' : 'Manche nulle',
    finished: winnerName ? winnerName + ' gagne le match' : 'Salon fermé'
  }[phase];
  const reasons = {
    rank: 'La meilleure main de poker l’emporte.',
    time: 'Mains égales. La validation la plus rapide départage la manche.',
    tie: 'Mains et temps égaux. La manche est rejouée.',
    incomplete: 'Le temps est écoulé pour le joueur dont la main est incomplète.',
    both_incomplete: 'Deux mains incomplètes. La manche est rejouée.',
    disconnect: forfeitingName + ' ne s’est pas reconnecté à temps.',
    left: forfeitingName + ' a abandonné le match.',
    closed: 'L’hôte a fermé le salon.'
  };
  const description = {
    lobby: state.names[1] ? 'Les deux joueurs doivent être prêts.' : 'Invite un adversaire pour commencer.',
    preparing: 'La grille va apparaître sur les deux écrans.',
    memory: 'Repère les cartes avant la fin du compte à rebours.',
    transition: 'Les cartes communes arrivent.',
    pick: locked ? 'En attente de ton adversaire.' : picks.length + ' / 2 jetons placés.',
    resolving: 'Synchronisation du résultat…',
    reveal: reasons[state.result?.reason],
    finished: reasons[state.result?.reason]
  }[phase];
  label('phase-title', title);
  label('phase-description', description ?? '');
  label('room-label', 'Salon ' + state.code + (state.roundNumber ? ' · Manche ' + state.roundNumber : ''));
  show('invitations', phase === 'lobby');
  if (phase === 'lobby') renderLobbySettings();
  show('ready', phase === 'lobby' || phase === 'reveal');
  $('ready').disabled = Boolean(state.ready[own]) || reconnecting;
  label('ready', phase === 'reveal' ? 'Prêt pour la suite' : 'Je suis prêt');
  show('confirm', phase === 'pick' && !state.locks[own]);
  $('confirm').disabled = picks.length !== 2 || locked || reconnecting;
  show('leave', phase !== 'finished');
  $('leave').disabled = reconnecting;
  $('confirm-leave').disabled = reconnecting;
  label('leave', gameStarted.has(state.phase) ? 'Abandonner le match' : 'Quitter le salon');
  label('clock', phase === 'preparing' ? secondsLeft(msUntil(state.startsAt, now))
    : phase === 'memory' || (phase === 'pick' && !locked) ? (Number.isFinite(remaining) ? secondsLeft(remaining) : '∞ Illimité') : '');
  const missing = state.opponentMissingSince && gameStarted.has(state.phase);
  const reconnectUntil = Date.parse(state.opponentMissingSince) + 60000;
  show('disconnect', Boolean(missing));
  if (missing) {
    const timerRunning = ['memory', 'pick'].includes(state.phase) && !['preparing', 'transition', 'resolving'].includes(phase);
    let detail = '';
    if (state.placementSeconds === 0) detail = ' · délai de retour ' + secondsLeft(reconnectUntil - now);
    else if (timerRunning) detail = ' · le chronomètre continue';
    label('disconnect', 'Adversaire déconnecté' + detail + '.');
  }
  playerLines();
  renderTable(phase, locked);
  resultDetails();
  renderMatchEnd();
}

function accept(next) {
  const previous = state;
  const recovered = reconnecting;
  reconnecting = false;
  state = next;
  offset = Date.parse(next.serverNow) - performance.now();
  if (previous?.id !== next.id || previous.roundVersion !== next.roundVersion) {
    picks = [...next.ownPicks];
    $('qr').replaceChildren();
    show('qr', false);
    show('invite-link', false);
    $('show-qr').setAttribute('aria-expanded', 'false');
  } else if (recovered || draftsPending === 0 || state.locks[state.seat - 1]) {
    picks = [...next.ownPicks];
  }
  roomToResume = next.id;
  localStorage.setItem(roomKey, next.id);
  const url = new URL(location.href);
  if (url.searchParams.has('room')) {
    url.searchParams.delete('room');
    history.replaceState(null, '', url.href);
  }
  show('room', true);
  show('lobby', false);
  show('share', typeof navigator.share === 'function');
  if (recovered) {
    showConnection('Connexion rétablie.');
    connectionMessageTimer = setTimeout(() => showConnection(''), 3500);
  }
  render();
}

function resetRoom() {
  localStorage.removeItem(roomKey);
  state = null;
  roomToResume = null;
  reconnecting = false;
  showConnection('');
  picks = [];
  boardKey = playersKey = handsKey = '';
  label('notice', '');
  show('room', false);
  show('lobby', true);
}

function change(action, data = {}) {
  const id = state?.id;
  return enqueue(async () => {
    if (!id || id !== state?.id || reconnecting) return;
    accept(await rpc(action, { id, ...data }));
    label('notice', '');
  }).catch(handleRoomError);
}

async function poll() {
  const id = state?.id ?? roomToResume;
  if (polling || !id) return;
  if (navigator.onLine === false) {
    connectionInterrupted();
    return;
  }
  if (state?.phase === 'finished' && !reconnecting) {
    if (state.winner == null || state.matchVersion == null || state.rematchClosed) return;
    const now = performance.now();
    if (now - lastFinishedPoll < 2500) return;
    lastFinishedPoll = now;
  }
  polling = true;
  try {
    await enqueue(async () => {
      if ((state?.id ?? roomToResume) !== id) return;
      accept(await rpc('state', { id }));
      label('notice', '');
    });
  } catch (error) {
    if (error.message === 'ROOM_NOT_FOUND' || error.message === 'NOT_MEMBER') resetRoom();
    handleRoomError(error);
  } finally { polling = false; }
}

const invited = new URLSearchParams(location.search).get('room');
if (invited) $('join').elements.code.value = invited.toUpperCase().slice(0, 6);
roomToResume = invited ? null : localStorage.getItem(roomKey);
if (roomToResume) void poll();
for (const name of ['create', 'join']) {
  $(name).addEventListener('submit', event => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('button');
    if (submit.disabled) return;
    submit.disabled = true;
    label('notice', 'Connexion au salon…');
    const data = Object.fromEntries(new FormData(form));
    enqueue(async () => {
      accept(await rpc(name, data));
      label('notice', '');
    }).catch(error => label('notice', friendly(error))).finally(() => { submit.disabled = false; });
  });
}

$('ready').addEventListener('click', () => void change('ready', { round: state.roundVersion }));
$('rematch').addEventListener('click', () => {
  if (state?.phase !== 'finished' || reconnecting || requestingRematch || state.rematchClosed || state.rematch?.[state.seat - 1]) return;
  requestingRematch = true;
  render();
  change('rematch', { match: state.matchVersion }).finally(() => {
    requestingRematch = false;
    render();
  });
});
$('board').addEventListener('click', event => {
  const card = event.target.closest('button[data-slot]');
  if (!card || state?.phase !== 'pick' || reconnecting || confirming || state.locks[state.seat - 1]
    || msUntil(state.placementUntil, serverTime()) <= 0) return;
  const slot = Number(card.dataset.slot);
  if (picks.includes(slot)) picks = picks.filter(position => position !== slot);
  else if (picks.length < 2) picks = [...picks, slot];
  else return;
  const data = { picks, round: state.roundVersion };
  draftsPending++;
  render();
  change('draft', data).finally(() => {
    draftsPending--;
    if (draftsPending === 0 && state) picks = [...state.ownPicks];
    render();
  });
});
$('confirm').addEventListener('click', () => {
  if (picks.length !== 2 || reconnecting || confirming || state?.phase !== 'pick'
    || msUntil(state.placementUntil, serverTime()) <= 0) return;
  confirming = true;
  render();
  change('confirm', { picks, round: state.roundVersion }).finally(() => {
    confirming = false;
    render();
  });
});
function leaveRoom(playing) {
  if (!state || reconnecting) return;
  const { id, matchVersion } = state;
  enqueue(async () => {
    const next = await rpc('leave', { id, match: matchVersion });
    if (playing) accept(next);
    else resetRoom();
  }).catch(handleRoomError);
}
const leaveDialog = $('leave-confirmation');
$('leave').addEventListener('click', () => {
  if (!state || reconnecting) return;
  if (gameStarted.has(state.phase)) {
    leaveDialog.returnValue = '';
    leaveDialog.showModal();
  } else {
    leaveRoom(false);
  }
});
leaveDialog.addEventListener('close', () => {
  if (leaveDialog.returnValue === 'abandon' && gameStarted.has(state?.phase)) leaveRoom(true);
});
$('another').addEventListener('click', () => {
  if (!state || reconnecting) return;
  const { id, matchVersion } = state;
  enqueue(async () => {
    await rpc('leave', { id, match: matchVersion });
    resetRoom();
  }).catch(handleRoomError);
});

function inviteLink() {
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set('room', state.code);
  return url.href;
}

async function copy(value, success) {
  try {
    await navigator.clipboard.writeText(value);
    label('notice', success);
  } catch {
    const field = $('invite-link');
    field.value = value;
    show('invite-link', true);
    field.focus();
    field.select();
    label('notice', 'Le texte est sélectionné pour le copier.');
  }
}
$('copy-code').addEventListener('click', () => void copy(state.code, 'Code copié.'));
$('copy-link').addEventListener('click', () => void copy(inviteLink(), 'Lien copié.'));
$('show-qr').addEventListener('click', () => {
  const panel = $('qr');
  if (panel.hidden && panel.childElementCount === 0) {
    try { panel.append(renderQr(inviteLink())); }
    catch (error) { label('notice', error.message); return; }
  }
  panel.hidden = !panel.hidden;
  $('show-qr').setAttribute('aria-expanded', String(!panel.hidden));
});
$('share').addEventListener('click', async () => {
  const url = inviteLink();
  try { await navigator.share({ title: 'Memory Poker', url }); }
  catch (error) { if (error.name !== 'AbortError') await copy(url, 'Lien copié.'); }
});

setInterval(() => void poll(), 900);
setInterval(render, 150);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void poll(); });
window.addEventListener('offline', () => { if (state || roomToResume) connectionInterrupted(); });
window.addEventListener('online', () => void poll());
