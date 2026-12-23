/* =========================================================================
   Reuniões de AA Hoje
   Dados: planilha do Google Sheets (abas Reuniões, Reflexões, Tematicas).
   Todos os horários da planilha são de Brasília (America/Sao_Paulo).
   ========================================================================= */

const SHEET_ID = '1o8Qlr5gVE7mhOSQUSDvabBNcopmb2ccEesZKJ0KKEKo';
const sheetUrl = name =>
  `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(name)}&nocache=${Date.now()}`;

const TZ = 'America/Sao_Paulo';
const SP_OFFSET_MIN = -180; // Brasília é UTC-3 fixo (sem horário de verão desde 2019)
const ITEMS_PER_PAGE = 12;
const REMINDER_MINUTES = 10;

const MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const RRULE_DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

const state = {
  meetings: [],            // reuniões normalizadas
  meetingsById: new Map(),
  filtered: [],
  page: 1,
  lang: 'PT',
  dayOffset: 0,   // 0 = hoje, 1 = amanhã...
  search: '',
  type: 'ALL',
  thematics: [],
  thematicsById: new Map(),
  reflection: null,
  loadedDateKey: null
};

const shareIconSVG = `<svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line></svg>`;

const bellPath = '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path>';
// Sino em contorno = toque para ativar; sino preenchido = lembrete ativo
const bellIcon = on => `<svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2" fill="${on ? 'currentColor' : 'none'}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${bellPath}</svg>`;


/* ------------------------------------------------------------------ utilitários */

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Aceita só links http(s). Corrige links da planilha sem "https://".
function safeUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.href : '';
  } catch (e) {
    return '';
  }
}

function hashId(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return 'm' + (h >>> 0).toString(36);
}

function pad2(n) { return String(n).padStart(2, '0'); }
function fmtMins(mins) { const m = ((mins % 1440) + 1440) % 1440; return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`; }

function parseTime(str) {
  const match = String(str || '').trim().match(/^(\d{1,2})[:h.](\d{2})/);
  if (!match) return null;
  const h = Number(match[1]), m = Number(match[2]);
  if (h > 24 || m > 59) return null;
  return h * 60 + m;
}

/* ------------------------------------------------------------- horário de Brasília */

const spFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric',
  hour: 'numeric', minute: 'numeric', hourCycle: 'h23', weekday: 'short'
});
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Partes da data/hora em Brasília para um instante qualquer.
function spParts(date = new Date()) {
  const p = {};
  spFormatter.formatToParts(date).forEach(part => { p[part.type] = part.value; });
  const hour = Number(p.hour) % 24;
  const minute = Number(p.minute);
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour, minute, mins: hour * 60 + minute, dow: WEEKDAY_INDEX[p.weekday]
  };
}

// Instante (Date) correspondente a uma data/hora de Brasília.
function instantFromSP(year, month, day, hour = 0, minute = 0) {
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - SP_OFFSET_MIN * 60000);
}

function dateKey(p) { return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`; }

function addDaysSP(p, days) {
  return spParts(new Date(instantFromSP(p.year, p.month, p.day, 12, 0).getTime() + days * 86400000));
}

// Diferença (min) entre o fuso do aparelho e Brasília. 0 = mesmo horário.
function userOffsetFromSP() {
  return -new Date().getTimezoneOffset() - SP_OFFSET_MIN;
}

/* ------------------------------------------------------------- leitura da planilha */

function normalizeText(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

// Entende "Segunda-feira", "Seg, Qua, Sex", "Seg a Sex", "Sab", "Todos os dias"...
function parseDays(raw) {
  let s = normalizeText(raw);
  if (!s) return new Set();
  if (/todos|diari|sempre/.test(s)) return new Set([0, 1, 2, 3, 4, 5, 6]);
  s = s.replace(/[-\s]*feira/g, '').replace(/\s*-\s*/g, ' a ');

  const dayOf = word => {
    if (word.startsWith('dom')) return 0;
    if (word.startsWith('seg')) return 1;
    if (word.startsWith('ter')) return 2;
    if (word.startsWith('qui')) return 4;
    if (word.startsWith('qua')) return 3;
    if (word.startsWith('sex')) return 5;
    if (word.startsWith('sab')) return 6;
    return null;
  };

  const days = new Set();
  let prev = null, pendingRange = false;
  (s.match(/[a-z]+/g) || []).forEach(word => {
    if ((word === 'a' || word === 'ate') && prev !== null) { pendingRange = true; return; }
    const d = dayOf(word);
    if (d === null) return;
    if (pendingRange && prev !== null) {
      for (let i = prev; i !== d; i = (i + 1) % 7) days.add(i);
    }
    days.add(d);
    prev = d;
    pendingRange = false;
  });
  return days;
}

function langCode(raw) {
  const l = normalizeText(raw);
  if (l.includes('ingl') || l.includes('english') || l === 'en') return 'EN';
  if (l.includes('espanhol') || l.includes('espanol') || l === 'es') return 'ES';
  return 'PT';
}

// Senha escrita no nome, ex.: "Reunião X (Senha: 164164)".
function splitPassword(name) {
  const match = name.match(/\(?\s*senha\s*:?\s*([^)]*)\)?/i);
  if (!match) return { name: name.trim(), password: '' };
  const pwd = match[1].trim();
  const cleanName = name.replace(match[0], '').replace(/\s{2,}/g, ' ').replace(/[\s\-–]+$/, '').trim();
  const empty = !pwd || /^(none|nenhuma|sem senha|-)$/i.test(pwd);
  return { name: cleanName, password: empty ? '' : pwd };
}

function normalizeMeeting(row) {
  const rawName = (row['Nome da Reunião'] || '').trim();
  const start = parseTime(row['Horário de Início']);
  if (!rawName || start === null) return null;

  const { name, password } = splitPassword(rawName);
  let end = parseTime(row['Horário de Término']);
  if (end === null) end = start + 60; // duração padrão: 1h
  if (end <= start) end += 1440;     // atravessa a meia-noite

  const rawAudience = (row['Público'] || '').trim();
  let audienceLabel = rawAudience, audienceDays = null;
  if (rawAudience.includes('/')) {
    const [label, condition] = rawAudience.split('/');
    audienceLabel = label.trim();
    audienceDays = parseDays(condition); // "sempre" vira todos os dias
  }

  const daysRaw = row['Dia da Semana'] || '';
  const meeting = {
    name, password,
    link: safeUrl(row['Link da Reunião']),
    start, end,
    days: parseDays(daysRaw),
    lang: langCode(row['Idioma']),
    audienceLabel, audienceDays
  };
  meeting.id = hashId(`${rawName}|${start}|${meeting.link}|${daysRaw}`);
  meeting.types = meetingTypes(meeting);
  return meeting;
}

function normalizeThematic(row) {
  const title = (row['Título'] || '').trim();
  const dateMatch = String(row['Data'] || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  const start = parseTime(row['Hora']);
  if (!title || !dateMatch || start === null) return null;
  const [, dd, mm, yyyy] = dateMatch.map(Number);
  const item = {
    title,
    facilitator: (row['Facilitador(a)'] || '').trim() || 'Não informado',
    group: (row['Grupo'] || '').trim() || 'Não informado',
    link: safeUrl(row['Link']),
    image: safeUrl(row['Imagem']),
    dateLabel: `${pad2(dd)}/${pad2(mm)}/${yyyy}`,
    timeLabel: fmtMins(start),
    sp: { year: yyyy, month: mm, day: dd, mins: start },
    instant: instantFromSP(yyyy, mm, dd, Math.floor(start / 60), start % 60)
  };
  item.id = hashId(`${title}|${item.dateLabel}|${item.timeLabel}`);
  return item;
}

/* ------------------------------------------------------------- carregamento */

// O CSV do Google termina o cabeçalho com colunas vazias ("",""); o PapaParse
// entende errado e funde o cabeçalho com a 1ª linha (a 1ª reunião sumia).
// Por isso baixamos o texto e tiramos os campos "" vazios antes de ler.
function cleanSheetCsv(text) {
  return text.replace(/(^|,)""(?=,|\r?\n|$)/gm, '$1');
}

function parseSheet(name, skipEmptyLines) {
  return fetch(sheetUrl(name))
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
    .then(text => Papa.parse(cleanSheetCsv(text), { header: true, skipEmptyLines }).data);
}

function loadSheet(name, onRows, onError) {
  parseSheet(name, true)
    .then(onRows)
    .catch(err => { console.error(`Erro ao carregar ${name}:`, err); onError(); });
}

function loadAll() {
  state.loadedDateKey = dateKey(spParts());

  loadSheet('Reflexões', rows => displayDailyReflection(rows), () => {
    document.getElementById('daily-reflection').innerHTML = '<p>Não foi possível carregar a reflexão do dia. Verifique sua conexão.</p>';
  });

  loadSheet('Reuniões', rows => {
    state.meetings = rows.map(normalizeMeeting).filter(Boolean);
    state.meetingsById = new Map(state.meetings.map(m => [m.id, m]));
    applyFilter(state.lang);
    checkReminders();
  }, () => {
    document.getElementById('meetings-list').innerHTML = '<li>Não foi possível carregar as reuniões. Verifique sua conexão.</li>';
  });

  loadSheet('Tematicas', rows => {
    state.thematics = rows.map(normalizeThematic).filter(Boolean).sort((a, b) => a.instant - b.instant);
    state.thematicsById = new Map(state.thematics.map(t => [t.id, t]));
    renderThematics();
    checkReminders();
  }, () => {
    document.getElementById('thematic-meetings-list').innerHTML = '<p>Não foi possível carregar as reuniões temáticas. Verifique sua conexão.</p>';
  });
}

/* ------------------------------------------------------------- reuniões: filtros */

// Tipos de reunião a partir da coluna "Público" (e do nome, para grupos femininos)
const MEETING_TYPES = [
  { key: 'depoimentos', label: 'Depoimentos', re: /depoiment|partilha/ },
  { key: 'estudo', label: 'Estudo e Literatura', re: /estudo|literatura|passo|tradic|bill|livro|vivendo sobrio|revista|vivencia/ },
  { key: 'tematica', label: 'Temática', re: /tematic/ },
  { key: 'meditacao', label: 'Meditação', re: /medita|oracao|prece|reflexao/ },
  { key: 'novos', label: 'Iniciantes', re: /novos|novatas|iniciante/ },
  { key: 'feminina', label: 'Feminina', re: /feminin|novatas|mulher/ },
  { key: 'lgbt', label: 'LGBTQIAPN+', re: /lgbt|homoafet/ },
  { key: 'hibrida', label: 'Híbrida', re: /hibrid/ }
];

const WEEKDAYS_LONG = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const WEEKDAYS_SHORT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function meetingTypes(m) {
  const text = normalizeText(`${m.audienceLabel} ${m.name}`);
  return new Set(MEETING_TYPES.filter(t => t.re.test(text)).map(t => t.key));
}

// Situação da reunião no dia escolhido: null (não aparece), 'upcoming' ou 'live'.
function meetingStatus(m, now, dayOffset) {
  if (dayOffset > 0) {
    const target = addDaysSP(now, dayOffset);
    return m.days.has(target.dow) ? { status: 'upcoming', sortKey: m.start } : null;
  }
  // Começou ontem e atravessou a meia-noite: verificar ANTES da sessão de hoje,
  // senão uma reunião diária (ex.: 23:00–01:00) aparece só como "mais tarde".
  const yesterday = (now.dow + 6) % 7;
  if (m.end > 1440 && m.days.has(yesterday) && now.mins < m.end - 1440) {
    return { status: 'live', sortKey: m.start - 1440 };
  }
  if (m.days.has(now.dow)) {
    if (now.mins < m.start) return { status: 'upcoming', sortKey: m.start };
    if (now.mins < m.end) return { status: 'live', sortKey: m.start };
  }
  return null;
}

function updateHero(now) {
  const btn = document.querySelector('.hero-live');
  if (!btn) return;
  // Conta só o idioma escolhido (Todas = todos os idiomas)
  const live = state.meetings.filter(m =>
    (state.lang === 'ALL' || m.lang === state.lang) &&
    (meetingStatus(m, now, 0) || {}).status === 'live').length;
  btn.hidden = live === 0;
  const full = live === 1 ? '1 reunião acontecendo agora' : `${live} reuniões acontecendo agora`;
  document.getElementById('hero-live-text').innerHTML =
    `<span class="hl-full">${full}</span><span class="hl-short">${live === 1 ? '1 reunião agora' : `${live} reuniões agora`}</span>`;
  btn.setAttribute('aria-label', full);
}

function applyFilter(lang, keepPage = false) {
  state.lang = lang;
  if (!keepPage) state.page = 1;

  document.querySelectorAll('.filters [data-lang]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.lang === lang));
  });

  const now = spParts();
  const query = normalizeText(state.search);

  state.filtered = state.meetings
    .filter(m => lang === 'ALL' || m.lang === lang)
    .filter(m => state.type === 'ALL' || m.types.has(state.type))
    .filter(m => !query || normalizeText(`${m.name} ${m.audienceLabel}`).includes(query))
    .map(m => ({ meeting: m, info: meetingStatus(m, now, state.dayOffset) }))
    .filter(x => x.info)
    .sort((a, b) => (a.info.sortKey - b.info.sortKey) || a.meeting.name.localeCompare(b.meeting.name));

  const totalPages = Math.max(1, Math.ceil(state.filtered.length / ITEMS_PER_PAGE));
  state.page = Math.min(state.page, totalPages);
  renderControls(now);
  updateHero(now);
  renderPage(now);
}

// Título, abas de dia e filtros de tipo
function renderControls(now) {
  const target = addDaysSP(now, state.dayOffset);
  const title = state.dayOffset === 0 ? 'Reuniões Restantes Hoje'
    : state.dayOffset === 1 ? `Reuniões de Amanhã (${pad2(target.day)}/${pad2(target.month)})`
    : `Reuniões de ${WEEKDAYS_LONG[target.dow]} (${pad2(target.day)}/${pad2(target.month)})`;
  document.getElementById('meetings-title').textContent = title;

  const dayTabs = document.getElementById('day-tabs');
  dayTabs.innerHTML = Array.from({ length: 7 }, (_, i) => {
    const d = addDaysSP(now, i);
    const label = i === 0 ? 'Hoje' : i === 1 ? 'Amanhã' : `${WEEKDAYS_SHORT[d.dow]} ${pad2(d.day)}`;
    const short = i === 0 ? 'Hoje' : WEEKDAYS_SHORT[d.dow];
    return `<button type="button" class="chip day-chip" data-day="${i}" aria-pressed="${i === state.dayOffset}" aria-label="${label}"><span class="dc-full">${label}</span><span class="dc-short"><small>${short}</small><b>${pad2(d.day)}</b></span></button>`;
  }).join('');

  const typeBox = document.getElementById('type-filters');
  const chips = [{ key: 'ALL', label: 'Todos os tipos' }, ...MEETING_TYPES];
  typeBox.innerHTML = chips.map(t =>
    `<button type="button" class="type-option" role="menuitemradio" data-type="${t.key}" aria-checked="${t.key === state.type}">${t.label}</button>`).join('');
  const toggle = document.getElementById('type-toggle');
  if (toggle) {
    const active = chips.find(t => t.key === state.type);
    const open = !typeBox.hidden;
    toggle.innerHTML = `Filtrar por tipo${state.type !== 'ALL' && active ? `: <strong>${active.label}</strong>` : ''} <span class="type-toggle-arrow">${open ? '▴' : '▾'}</span>`;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.classList.toggle('is-active', state.type !== 'ALL');
  }
}

function localTimeHint(minsSP) {
  const diff = userOffsetFromSP();
  if (!diff) return '';
  return ` <span class="local-time">(${fmtMins(minsSP + diff)} no seu horário)</span>`;
}

function audienceTag(m, dow) {
  if (!m.audienceLabel) return '';
  if (m.audienceDays && !m.audienceDays.has(dow)) return '';
  return `<span class="audience-label">${escapeHtml(m.audienceLabel)}</span>`;
}

function emptyMessage() {
  if (state.search) return `Nenhuma reunião encontrada para "${escapeHtml(state.search)}" neste dia.`;
  if (state.type !== 'ALL') return 'Nenhuma reunião deste tipo neste dia. Tente "Todos os tipos" ou outro idioma.';
  return state.dayOffset === 0
    ? 'Nenhuma reunião restante para o dia de hoje neste idioma. Veja as reuniões de amanhã.'
    : 'Nenhuma reunião neste dia e idioma.';
}

function renderPage(now = spParts()) {
  const list = document.getElementById('meetings-list');
  const pager = document.getElementById('pagination-controls');
  pager.innerHTML = '';

  if (state.filtered.length === 0) {
    list.innerHTML = `<li class="empty-item">${emptyMessage()}</li>`;
    return;
  }

  const reminders = getReminders();
  const targetDow = addDaysSP(now, state.dayOffset).dow;
  const startIndex = (state.page - 1) * ITEMS_PER_PAGE;
  const pageItems = state.filtered.slice(startIndex, startIndex + ITEMS_PER_PAGE);

  const flags = { PT: ['br', 'BR'], EN: ['gb', 'UK'], ES: ['es', 'ES'] };

  list.innerHTML = pageItems.map(({ meeting: m, info }) => {
    const [flagCode, flagAlt] = flags[m.lang];
    const live = info.status === 'live';
    const hasReminder = reminders.includes(m.id);
    const passwordHtml = m.password ? `<div class="meeting-password">Senha: ${escapeHtml(m.password)}</div>` : '';
    const joinHtml = m.link
      ? `<a href="${escapeHtml(m.link)}" target="_blank" rel="noopener" class="btn-join">Acessar Sala</a>`
      : `<span class="btn-join btn-disabled">Sem link</span>`;

    return `
      <li class="${live ? 'is-live' : ''}" data-id="${m.id}">
        <div class="meeting-info">
          <img src="https://flagcdn.com/w20/${flagCode}.png" alt="${flagAlt}" class="flag-icon">
          <div class="meeting-text-container">
            <div class="meeting-title-line">
              <span><strong>${fmtMins(m.start)} às ${fmtMins(m.end)}</strong>${localTimeHint(m.start)} - ${escapeHtml(m.name)}</span>
              ${live ? '<span class="live-tag">Acontecendo agora</span>' : ''}
              ${audienceTag(m, targetDow)}
            </div>
            ${passwordHtml}
          </div>
        </div>
        <div class="meeting-actions">
          <button type="button" class="icon-btn ${hasReminder ? 'is-on' : ''}" data-action="remind-save" data-id="${m.id}" aria-pressed="${hasReminder}" title="${hasReminder ? 'Lembrete ativo (toque para ver opções)' : 'Lembrar e salvar na agenda'}" aria-label="Lembrar e salvar ${escapeHtml(m.name)} na agenda">${bellIcon(hasReminder)}</button>
          ${joinHtml}
        </div>
      </li>`;
  }).join('');

  const totalPages = Math.ceil(state.filtered.length / ITEMS_PER_PAGE);
  if (totalPages > 1) {
    pager.innerHTML = `
      <button type="button" data-action="page" data-dir="-1" ${state.page === 1 ? 'disabled' : ''}>Anterior</button>
      <span>Página ${state.page} de ${totalPages}</span>
      <button type="button" data-action="page" data-dir="1" ${state.page === totalPages ? 'disabled' : ''}>Próxima</button>`;
  }
}

function changePage(dir) {
  state.page += dir;
  renderPage();
  document.getElementById('meetings-title').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ------------------------------------------------------------- reflexão diária */

function displayDailyReflection(rows) {
  const container = document.getElementById('daily-reflection');
  const now = spParts();
  const monthName = MONTHS[now.month - 1];

  const todayRef = rows.find(r =>
    String(r['Dia'] || '').trim() === String(now.day) &&
    normalizeText(r['Mês']) === normalizeText(monthName)
  );

  if (!todayRef) {
    container.innerHTML = '<p>Reflexão do dia não encontrada.</p>';
    return;
  }

  const text = String(todayRef['Texto'] || '').replace(/COMO BILL VÊ\s*(IT)?/gi, 'NA OPINIÃO DE BILL');
  // Citação = livro em MAIÚSCULAS seguido da página: "ALCOÓLICOS ANÔNIMOS, p. 25", "O MELHOR DE BILL, pp. 42-43"
  const citation = /[A-ZÀ-Ý][A-ZÀ-Ý0-9.'’ ]{5,}?,?\s*p{1,2}[áa]?g?\.?\s*\d+(?:\s*[-–]\s*\d+)?\.?/;

  // Separa a citação do comentário (o texto é escapado antes de inserir as quebras)
  let quote = '', rest = text;
  const match = text.match(citation);
  if (match) {
    const cut = match.index + match[0].length;
    quote = text.slice(0, cut);
    rest = text.slice(cut);
  }

  const title = `${todayRef['Dia']} de ${String(todayRef['Mês']).trim()} - ${todayRef['Título'] || ''}`;
  state.reflection = { title, text: (quote ? quote + '\n\n' : '') + rest.trim() };

  let videoHtml = '';
  const videoLink = embedYouTube(todayRef['Meditação']);
  if (videoLink) {
    videoHtml = `
      <hr class="meditation-divider">
      <h3 class="meditation-title">Meditação</h3>
      <div class="video-responsive">
        <iframe src="${escapeHtml(videoLink)}" title="Vídeo de meditação" loading="lazy" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>
      </div>`;
  }

  container.innerHTML = `
    <div class="reflection-actions">
      <button type="button" class="btn-reflection" data-action="speak">🔊 Ouvir</button>
      <button type="button" class="btn-reflection" data-action="stop-speak">⏹ Parar</button>
      <button type="button" class="btn-share-icon-circle" title="Compartilhar" aria-label="Compartilhar reflexão" data-action="share-reflection">${shareIconSVG}</button>
    </div>
    <p><strong>${escapeHtml(title)}</strong></p>
    <p>${quote ? escapeHtml(quote) + '<br><br>' : ''}${escapeHtml(rest.trim())}</p>
    ${videoHtml}`;
}

function embedYouTube(raw) {
  const url = safeUrl(raw);
  if (!url) return '';
  const match = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{6,})/);
  return match ? `https://www.youtube.com/embed/${match[1]}` : '';
}

function speak() {
  if (!state.reflection) return;
  if (!('speechSynthesis' in window)) {
    showToast('Seu navegador não suporta leitura em voz alta.');
    return;
  }
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(`${state.reflection.title}. ${state.reflection.text}`);
  utterance.lang = 'pt-BR';
  window.speechSynthesis.speak(utterance);
}

function stopSpeaking() {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}

/* ------------------------------------------------------------- temáticas */

function renderThematics() {
  const container = document.getElementById('thematic-meetings-list');
  const nowDate = new Date();
  const now = spParts(nowDate);
  const todayKey = dateKey(now);
  const tomorrowKey = dateKey(addDaysSP(now, 1));
  const reminders = getReminders();

  const upcoming = state.thematics.filter(t => t.instant.getTime() + 30 * 60000 > nowDate.getTime());

  if (upcoming.length === 0) {
    container.innerHTML = '<p class="empty-note">Nenhuma reunião temática agendada para os próximos dias.</p>';
    return;
  }

  container.innerHTML = upcoming.map(t => {
    const key = dateKey(t.sp);
    let tag = '';
    if (t.instant <= nowDate) tag = '<span class="thematic-tag thematic-tag-agora">Agora</span>';
    else if (key === todayKey) tag = '<span class="thematic-tag thematic-tag-hoje">Hoje</span>';
    else if (key === tomorrowKey) tag = '<span class="thematic-tag thematic-tag-amanha">Amanhã</span>';

    const hasReminder = reminders.includes(t.id);
    const image = t.image
      ? `<img src="${escapeHtml(t.image)}" alt="${escapeHtml(t.title)}" class="thematic-img" loading="lazy">`
      : thematicPlaceholder(t);
    const join = t.link
      ? `<a href="${escapeHtml(t.link)}" target="_blank" rel="noopener" class="btn-action btn-meeting-link">Acessar Sala</a>`
      : '';

    return `
      <div class="thematic-card" data-id="${t.id}">
        ${image}
        <div class="thematic-details">
          <div>
            <div class="thematic-header-line">
              <h3>${escapeHtml(t.title)} ${tag}</h3>
              <button type="button" class="btn-share-icon-circle" title="Compartilhar" aria-label="Compartilhar temática" data-action="share-thematic" data-id="${t.id}">${shareIconSVG}</button>
            </div>
            <p><strong>Facilitador(a):</strong> ${escapeHtml(t.facilitator)}</p>
            <p><strong>Data:</strong> ${t.dateLabel}</p>
            <p><strong>Hora:</strong> ${t.timeLabel}${localTimeHint(t.sp.mins)}</p>
            <p><strong>Grupo:</strong> ${escapeHtml(t.group)}</p>
          </div>
          <div class="thematic-actions">
            ${join}
            <button type="button" class="btn-action btn-remind-save ${hasReminder ? 'is-on' : ''}" data-action="remind-save" data-id="${t.id}" aria-pressed="${hasReminder}">${bellIcon(hasReminder)} ${hasReminder ? 'Lembrete ativo' : 'Lembrar e salvar na agenda'}</button>
          </div>
        </div>
      </div>`;
  }).join('');
}

// Temática sem imagem (ou com imagem quebrada): faixa com dia e hora no lugar.
function thematicPlaceholder(t) {
  const dow = new Date(Date.UTC(t.sp.year, t.sp.month - 1, t.sp.day)).getUTCDay();
  return `<div class="thematic-placeholder" aria-hidden="true">
      <span class="tp-dow">${WEEKDAYS_LONG[dow]}</span>
      <span class="tp-date">${pad2(t.sp.day)} de ${MONTHS[t.sp.month - 1]}</span>
      <span class="tp-time">${t.timeLabel}</span>
    </div>`;
}

document.addEventListener('error', e => {
  const el = e.target;
  if (!el || !el.classList || !el.classList.contains('thematic-img')) return;
  const card = el.closest('.thematic-card');
  const t = card && state.thematicsById && state.thematicsById.get(card.dataset.id);
  if (t) el.outerHTML = thematicPlaceholder(t); else el.remove();
}, true);

/* ------------------------------------------------------------- agenda (Google / .ics) */

function spStamp(p, mins) {
  return `${p.year}${pad2(p.month)}${pad2(p.day)}T${pad2(Math.floor(mins / 60))}${pad2(mins % 60)}00`;
}

// Monta início/fim (Brasília) + regra de repetição para uma reunião ou temática.
function calendarEvent(id) {
  const m = state.meetingsById.get(id);
  if (m) {
    const now = spParts();
    let first = now;
    for (let i = 0; i < 7; i++) {
      const candidate = addDaysSP(now, i);
      if (m.days.has(candidate.dow)) { first = candidate; break; }
    }
    const startDate = instantFromSP(first.year, first.month, first.day, Math.floor(m.start / 60), m.start % 60);
    const endDate = new Date(startDate.getTime() + (m.end - m.start) * 60000);
    const days = [...m.days].sort();
    const rrule = days.length === 7 || days.length === 0
      ? 'FREQ=DAILY'
      : `FREQ=WEEKLY;BYDAY=${days.map(d => RRULE_DAYS[d]).join(',')}`;
    return {
      title: `AA - ${m.name}`,
      details: [m.link && `Link da sala: ${m.link}`, m.password && `Senha: ${m.password}`, 'Horário de Brasília.', location.href.split('#')[0]].filter(Boolean).join('\n'),
      link: m.link, start: startDate, end: endDate, rrule
    };
  }
  const t = state.thematicsById.get(id);
  if (t) {
    return {
      title: `AA Temática - ${t.title}`,
      details: [`Facilitador(a): ${t.facilitator}`, `Grupo: ${t.group}`, t.link && `Link da sala: ${t.link}`, 'Horário de Brasília.'].filter(Boolean).join('\n'),
      link: t.link, start: t.instant, end: new Date(t.instant.getTime() + 60 * 60000), rrule: ''
    };
  }
  return null;
}

function googleCalendarUrl(ev) {
  const s = spParts(ev.start), e = spParts(ev.end);
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: ev.title,
    dates: `${spStamp(s, s.mins)}/${spStamp(e, e.mins)}`,
    details: ev.details,
    ctz: TZ
  });
  if (ev.link) params.set('location', ev.link);
  if (ev.rrule) params.set('recur', `RRULE:${ev.rrule}`);
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function icsEscape(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function downloadIcs(ev, id) {
  const s = spParts(ev.start), e = spParts(ev.end);
  const utcStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ReuniAA//Reunioes de AA//PT', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VTIMEZONE', `TZID:${TZ}`, 'BEGIN:STANDARD', 'DTSTART:19700101T000000',
    'TZOFFSETFROM:-0300', 'TZOFFSETTO:-0300', 'TZNAME:-03', 'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:${id}@service565.github.io`,
    `DTSTAMP:${utcStamp}`,
    `DTSTART;TZID=${TZ}:${spStamp(s, s.mins)}`,
    `DTEND;TZID=${TZ}:${spStamp(e, e.mins)}`,
    ev.rrule ? `RRULE:${ev.rrule}` : '',
    `SUMMARY:${icsEscape(ev.title)}`,
    `DESCRIPTION:${icsEscape(ev.details)}`,
    ev.link ? `LOCATION:${icsEscape(ev.link)}` : '',
    ev.link ? `URL:${ev.link}` : '',
    'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEscape(ev.title)}`, `TRIGGER:-PT${REMINDER_MINUTES}M`, 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'
  ].filter(Boolean);

  const blob = new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${ev.title.replace(/[^\w\- ]+/g, '').trim().slice(0, 50) || 'reuniao'}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function openCalendarSheet(id) {
  const ev = calendarEvent(id);
  if (!ev) return;
  const repeatNote = ev.rrule ? '<p class="sheet-note">O evento se repete nos dias desta reunião e avisa 10 minutos antes.</p>' : '<p class="sheet-note">O evento avisa 10 minutos antes.</p>';
  openSheet('Salvar na agenda', `
    <p><strong>${escapeHtml(ev.title)}</strong></p>
    ${repeatNote}
    <div class="sheet-actions">
      <a class="btn-primary" href="${escapeHtml(googleCalendarUrl(ev))}" target="_blank" rel="noopener" data-close-sheet>Google Agenda</a>
      <button type="button" class="btn-secondary" data-action="ics" data-id="${id}">iPhone / Outlook (.ics)</button>
    </div>`);
}

/* ------------------------------------------------------------- lembretes (notificações) */

function getReminders() {
  try { return JSON.parse(localStorage.getItem('reminders') || '[]'); } catch (e) { return []; }
}
function setReminders(list) {
  try { localStorage.setItem('reminders', JSON.stringify(list)); } catch (e) {}
}

function rerenderAll() {
  applyFilter(state.lang, true);
  renderThematics();
}

async function toggleReminder(id) {
  const list = getReminders();
  if (list.includes(id)) {
    setReminders(list.filter(x => x !== id));
    rerenderAll();
    showToast('Lembrete desativado.');
    return;
  }

  if (!('Notification' in window)) {
    const iosHint = isIOS() && !isStandalone()
      ? '<p>No iPhone, as notificações só funcionam com o app instalado na tela inicial.</p><div class="sheet-actions"><button type="button" class="btn-primary" data-action="install">Como instalar</button></div>'
      : '';
    openSheet('Notificações indisponíveis', `
      <p>Este navegador não permite notificações.</p>${iosHint}
      <p class="sheet-note">Alternativa garantida: salve a reunião na agenda do celular, que avisa 10 minutos antes.</p>
      <div class="sheet-actions"><button type="button" class="btn-secondary" data-action="calendar" data-id="${id}">📅 Salvar na agenda</button></div>`);
    return;
  }

  let permission = Notification.permission;
  if (permission === 'default') permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    openSheet('Notificações bloqueadas', `
      <p>As notificações deste site estão bloqueadas. Para liberar, toque no cadeado ao lado do endereço e permita "Notificações".</p>
      <p class="sheet-note">Ou salve a reunião na agenda do celular, que avisa 10 minutos antes.</p>
      <div class="sheet-actions"><button type="button" class="btn-secondary" data-action="calendar" data-id="${id}">📅 Salvar na agenda</button></div>`);
    return;
  }

  list.push(id);
  setReminders(list);
  rerenderAll();

  let infoSeen = false;
  try { infoSeen = localStorage.getItem('reminderInfoSeen') === '1'; localStorage.setItem('reminderInfoSeen', '1'); } catch (e) {}
  if (!infoSeen) {
    openSheet('Lembrete ativado 🔔', `
      <p>Você recebe uma notificação ${REMINDER_MINUTES} minutos antes, com o link da sala.</p>
      <p class="sheet-note">O aviso aparece enquanto o app ou o site estiver aberto (pode ficar em segundo plano). Para ser avisado com o celular bloqueado, use também <strong>Salvar na agenda</strong>.</p>
      <div class="sheet-actions">
        <button type="button" class="btn-primary" data-action="close-sheet">Entendi</button>
        <button type="button" class="btn-secondary" data-action="calendar" data-id="${id}">📅 Salvar na agenda</button>
      </div>`);
  } else {
    showToast(`Lembrete ativado: aviso ${REMINDER_MINUTES} min antes.`);
  }
  checkReminders();
}

// Botão único das temáticas: ativa o lembrete (notificação) e abre a escolha da agenda.
async function remindAndSave(id) {
  const ev = calendarEvent(id);
  if (!ev) return;
  const googleBtn = `<a class="btn-primary" href="${escapeHtml(googleCalendarUrl(ev))}" target="_blank" rel="noopener" data-close-sheet>Google Agenda</a>`;
  const icsBtn = `<button type="button" class="btn-secondary" data-action="ics" data-id="${id}">iPhone / Outlook (.ics)</button>`;

  if (getReminders().includes(id)) {
    openSheet('Lembrete ativo 🔔', `
      <p><strong>${escapeHtml(ev.title)}</strong></p>
      <p class="sheet-note">Você recebe uma notificação ${REMINDER_MINUTES} minutos antes. Para ser avisado com o celular bloqueado, mantenha o evento salvo na agenda.</p>
      <div class="sheet-actions">
        ${googleBtn}${icsBtn}
        <button type="button" class="btn-secondary" data-action="reminder-off" data-id="${id}">Desativar lembrete</button>
      </div>`);
    return;
  }

  let status = 'ok';
  if (!('Notification' in window)) status = 'unsupported';
  else {
    let permission = Notification.permission;
    if (permission === 'default') { try { permission = await Notification.requestPermission(); } catch (e) { permission = 'denied'; } }
    if (permission !== 'granted') status = 'denied';
  }

  let head;
  if (status === 'ok') {
    setReminders([...getReminders(), id]);
    rerenderAll();
    checkReminders();
    head = `<p>🔔 Lembrete ativado: aviso ${REMINDER_MINUTES} minutos antes, com o link da sala.</p>`;
  } else if (status === 'denied') {
    head = '<p class="sheet-note">Notificações bloqueadas neste navegador (libere no cadeado ao lado do endereço). A agenda abaixo avisa de qualquer forma.</p>';
  } else {
    head = '<p class="sheet-note">Este navegador não permite notificações' + (isIOS() && !isStandalone() ? ' (no iPhone, só com o app instalado na tela inicial)' : '') + '. A agenda abaixo avisa de qualquer forma.</p>';
  }
  openSheet('Salvar na agenda', `
    ${head}
    <p><strong>${escapeHtml(ev.title)}</strong></p>
    <p class="sheet-note">Escolha onde salvar o evento (avisa ${REMINDER_MINUTES} minutos antes):</p>
    <div class="sheet-actions">${googleBtn}${icsBtn}</div>`);
}

// Próximo início (Date) de um item com lembrete, ou null.
function nextStart(id, nowDate) {
  const m = state.meetingsById.get(id);
  if (m) {
    const now = spParts(nowDate);
    for (let i = 0; i < 2; i++) {
      const day = addDaysSP(now, i);
      if (!m.days.has(day.dow)) continue;
      const start = instantFromSP(day.year, day.month, day.day, Math.floor(m.start / 60), m.start % 60);
      if (start > nowDate) return start;
    }
    return null;
  }
  const t = state.thematicsById.get(id);
  return t && t.instant > nowDate ? t.instant : null;
}

function checkReminders() {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const nowDate = new Date();
  let fired = {};
  try { fired = JSON.parse(localStorage.getItem('remindersFired') || '{}'); } catch (e) {}

  getReminders().forEach(id => {
    const start = nextStart(id, nowDate);
    if (!start) return;
    const minutesLeft = (start - nowDate) / 60000;
    const key = `${id}|${start.getTime()}`;
    if (minutesLeft > REMINDER_MINUTES || fired[key]) return;

    const item = state.meetingsById.get(id) || state.thematicsById.get(id);
    const name = item.name || item.title;
    const startSP = spParts(start);
    notify(`Sua reunião começa em ${Math.max(1, Math.round(minutesLeft))} min`, {
      body: `${fmtMins(startSP.mins)} - ${name}${item.password ? `\nSenha: ${item.password}` : ''}\nToque para entrar na sala.`,
      icon: 'icons/icon-192.png',
      badge: 'icons/icon-192.png',
      tag: key,
      data: { url: item.link || '' }
    });
    fired[key] = Date.now();
  });

  // limpa registros com mais de 2 dias
  Object.keys(fired).forEach(k => { if (Date.now() - fired[k] > 2 * 86400000) delete fired[k]; });
  try { localStorage.setItem('remindersFired', JSON.stringify(fired)); } catch (e) {}
}

function notify(title, options) {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistration()
      .then(reg => reg ? reg.showNotification(title, options) : new Notification(title, options))
      .catch(() => { try { new Notification(title, options); } catch (e) {} });
  } else {
    try { new Notification(title, options); } catch (e) {}
  }
}

/* ------------------------------------------------------------- compartilhar */

function invokeShare({ title, text, url }) {
  const full = [title, text, url].filter(Boolean).join('\n\n');
  if (navigator.share) {
    navigator.share({ title, text: [text, url].filter(Boolean).join('\n\n') }).catch(() => {});
  } else {
    window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(full)}`, '_blank', 'noopener');
  }
}

function sharePage() {
  invokeShare({
    title: 'Reuniões de AA Hoje',
    text: 'Encontre reuniões online de AA, reflexões diárias e grupos temáticos.',
    url: location.href.split('#')[0]
  });
}

function shareReflection() {
  if (!state.reflection) return;
  invokeShare({ title: 'Reflexão Diária - AA', text: `*${state.reflection.title}*\n\n${state.reflection.text}`, url: location.href.split('#')[0] });
}

function shareThematic(id) {
  const t = state.thematicsById.get(id);
  if (!t) return;
  const shareText = `*${t.title}*\n\n📅 Data: ${t.dateLabel}\n⏰ Hora: ${t.timeLabel} (Brasília)\n🗣 Facilitador: ${t.facilitator}\n👥 Grupo: ${t.group}\n\n🔗 Link da sala: ${t.link}\n🌐 ${location.href.split('#')[0]}`;

  const shareWithoutImage = () => {
    if (navigator.share) navigator.share({ text: shareText }).catch(() => {});
    else window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(shareText)}`, '_blank', 'noopener');
  };
  const shareFile = blob => {
    if (!blob) return shareWithoutImage();
    const ext = blob.type.includes('png') ? 'png' : 'jpeg';
    const file = new File([blob], `reuniao.${ext}`, { type: blob.type || 'image/jpeg' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ text: shareText, files: [file] }).catch(() => shareWithoutImage());
    } else {
      shareWithoutImage();
    }
  };

  if (!t.image || !navigator.share) return shareWithoutImage();

  fetch(t.image, { mode: 'cors' })
    .then(res => { if (!res.ok) throw new Error('fetch falhou'); return res.blob(); })
    .then(shareFile)
    .catch(() => {
      // CORS bloqueou: tenta converter a imagem via canvas
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          canvas.getContext('2d').drawImage(img, 0, 0);
          canvas.toBlob(shareFile, 'image/jpeg', 0.9);
        } catch (e) { shareWithoutImage(); }
      };
      img.onerror = shareWithoutImage;
      img.src = t.image;
    });
}

/* ------------------------------------------------------------- primeira vez */

function openFirstTimeSheet() {
  openSheet('Primeira vez no AA?', `
    <p>Seja bem-vindo(a). Para participar, o único requisito é o desejo de parar de beber. Não se paga nada e ninguém precisa se identificar.</p>
    <h4 class="sheet-subtitle">Como funciona uma reunião online</h4>
    <ul class="install-steps">
      <li>Escolha um horário na lista e toque em <strong>Acessar Sala</strong>. Abre o Google Meet ou o Zoom.</li>
      <li>Algumas salas pedem senha. Quando tem, ela aparece em vermelho embaixo do nome.</li>
      <li>Entre alguns minutos antes. Se a sala estiver fechada, espere ou tente outro horário.</li>
    </ul>
    <h4 class="sheet-subtitle">Por onde começar</h4>
    <ul class="install-steps">
      <li><strong>Iniciantes:</strong> reuniões pensadas para quem está chegando.</li>
      <li><strong>Depoimentos:</strong> os membros contam a própria experiência.</li>
      <li><strong>Estudo e Literatura:</strong> leitura e conversa sobre os livros de A.A.</li>
      <li><strong>Feminina</strong> e <strong>LGBTQIAPN+:</strong> grupos com público específico.</li>
    </ul>
    <div class="sheet-actions">
      <button type="button" class="btn-primary" data-action="show-newcomers">Ver reuniões para iniciantes</button>
      <a class="btn-secondary" href="https://www.aa.org.br/" target="_blank" rel="noopener">Site oficial do AA Brasil</a>
    </div>`);
}

/* ------------------------------------------------------------- instalação (PWA) */

let deferredInstallPrompt = null;

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
function isIOS() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

let justInstalled = false;
try { justInstalled = localStorage.getItem('appInstalled') === '1'; } catch (e) {}

// Depois de instalado, o botão de baixar some (no app e no navegador).
function updateInstallButton() {
  const installed = isStandalone() || justInstalled;
  const btn = document.querySelector('.floating-install-btn');
  if (btn) btn.hidden = installed;
  document.body.classList.toggle('app-installed', installed);
}

// Janela única do botão lateral: passo 1 instalar, passo 2 ativar notificações.
function installSheetHtml() {
  let installStep;
  if (isStandalone() || justInstalled) {
    installStep = '<p class="step-done">✅ App instalado. Procure "Reuniões AA" na tela inicial.</p>';
  } else if (deferredInstallPrompt) {
    installStep = '<button type="button" class="btn-primary btn-block" data-action="do-install">Instalar agora</button>';
  } else if (isIOS()) {
    installStep = `
      <ol class="install-steps">
        <li>Toque em <strong>Compartilhar</strong> <span class="ios-share" aria-hidden="true">⬆︎</span> na barra do Safari.</li>
        <li>Toque em <strong>Adicionar à Tela de Início</strong> e depois em <strong>Adicionar</strong>.</li>
        <li>Abra o app pelo ícone do AA na tela inicial.</li>
      </ol>
      <p class="sheet-note">Se a opção não aparecer, abra este site no Safari.</p>`;
  } else {
    installStep = `
      <ol class="install-steps">
        <li><strong>Android (Chrome):</strong> toque nos 3 pontinhos ⋮ e escolha <strong>Instalar app</strong> ou <strong>Adicionar à tela inicial</strong>.</li>
        <li><strong>Computador (Chrome/Edge):</strong> clique no ícone de instalar na barra de endereço.</li>
      </ol>`;
  }

  let notifyStep;
  if (!('Notification' in window)) {
    notifyStep = isIOS() && !isStandalone()
      ? '<p class="sheet-note">No iPhone, as notificações ficam disponíveis depois de instalar o app (passo 1). Abra o app pela tela inicial e toque neste botão de novo.</p>'
      : '<p class="sheet-note">Este navegador não permite notificações. Use 📅 <strong>Salvar na agenda</strong> nas reuniões para receber o aviso.</p>';
  } else if (Notification.permission === 'granted') {
    notifyStep = '<p class="step-done">✅ Notificações ativadas.</p>';
  } else if (Notification.permission === 'denied') {
    notifyStep = '<p class="sheet-note">As notificações estão bloqueadas. Para liberar, toque no cadeado ao lado do endereço (ou nas configurações do app) e permita "Notificações".</p>';
  } else {
    notifyStep = '<button type="button" class="btn-primary btn-block" data-action="enable-notifications">Ativar notificações</button>';
  }

  return `
    <p class="sheet-note">Acesso pela tela inicial, funciona sem internet e avisa antes das suas reuniões.</p>
    <div class="install-step">
      <h4><span class="step-num">1</span> Instalar</h4>
      ${installStep}
    </div>
    <div class="install-step">
      <h4><span class="step-num">2</span> Notificações</h4>
      ${notifyStep}
    </div>
    <div class="install-step">
      <h4><span class="step-num">3</span> Escolher as reuniões</h4>
      <p class="sheet-note">Toque no sino 🔔 ao lado de qualquer reunião para ser avisado ${REMINDER_MINUTES} minutos antes, ou em 📅 para salvar na agenda do celular (avisa mesmo com o celular bloqueado).</p>
    </div>`;
}

function installApp() {
  openSheet('Instalar o app', installSheetHtml());
}

function refreshInstallSheet() {
  if (!document.getElementById('sheet').hidden && document.getElementById('sheet-title').textContent === 'Instalar o app') {
    document.getElementById('sheet-body').innerHTML = installSheetHtml();
  }
}

async function doInstall() {
  if (!deferredInstallPrompt) return refreshInstallSheet();
  deferredInstallPrompt.prompt();
  const choice = await deferredInstallPrompt.userChoice.catch(() => null);
  deferredInstallPrompt = null;
  if (choice && choice.outcome === 'accepted') {
    justInstalled = true;
    try { localStorage.setItem('appInstalled', '1'); } catch (err) {}
    updateInstallButton();
  }
  refreshInstallSheet();
}

async function enableNotifications() {
  if (!('Notification' in window)) return refreshInstallSheet();
  const permission = await Notification.requestPermission();
  if (permission === 'granted') {
    notify('Notificações ativadas 🔔', {
      body: `Você será avisado ${REMINDER_MINUTES} minutos antes das reuniões marcadas com o sino.`,
      icon: 'icons/icon-192.png',
      tag: 'notifications-enabled'
    });
  }
  refreshInstallSheet();
}

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredInstallPrompt = e;
  // Se o navegador oferece instalar, o app não está instalado (foi removido).
  justInstalled = false;
  try { localStorage.removeItem('appInstalled'); } catch (err) {}
  updateInstallButton();
  refreshInstallSheet();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  justInstalled = true;
  try { localStorage.setItem('appInstalled', '1'); } catch (err) {}
  updateInstallButton();
  refreshInstallSheet();
});

window.matchMedia('(display-mode: standalone)').addEventListener?.('change', updateInstallButton);
updateInstallButton();

/* ------------------------------------------------------------- tema claro/escuro */

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const meta = document.getElementById('theme-color-meta');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#121a22' : '#2c3e50');
}

function toggleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('theme', next); } catch (e) {}
  applyTheme(next);
}

// Segue o sistema enquanto a pessoa não escolher um tema manualmente.
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
  let saved = null;
  try { saved = localStorage.getItem('theme'); } catch (err) {}
  if (!saved) applyTheme(e.matches ? 'dark' : 'light');
});

/* ------------------------------------------------------------- janela e avisos */

let lastFocus = null;

function openSheet(title, html) {
  lastFocus = document.activeElement;
  document.getElementById('sheet-title').textContent = title;
  document.getElementById('sheet-body').innerHTML = html;
  const sheet = document.getElementById('sheet');
  sheet.hidden = false;
  sheet.querySelector('.sheet-close').focus();
}

function closeSheet() {
  document.getElementById('sheet').hidden = true;
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}

let toastTimer = null;
function showToast(message) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3500);
}

/* ------------------------------------------------------------- eventos */

document.addEventListener('click', e => {
  const langBtn = e.target.closest('[data-lang]');
  if (langBtn) { applyFilter(langBtn.dataset.lang); return; }

  const dayBtn = e.target.closest('[data-day]');
  if (dayBtn) { state.dayOffset = Number(dayBtn.dataset.day); applyFilter(state.lang); return; }

  const typeMenu = document.getElementById('type-filters');
  if (typeMenu && !typeMenu.hidden && !e.target.closest('.type-dropdown')) {
    typeMenu.hidden = true;
    renderControls(spParts());
  }

  const typeBtn = e.target.closest('[data-type]');
  if (typeBtn) { state.type = typeBtn.dataset.type; document.getElementById('type-filters').hidden = true; applyFilter(state.lang); return; }

  if (e.target.closest('[data-close-sheet]')) setTimeout(closeSheet, 100);

  const el = e.target.closest('[data-action]');
  if (!el) return;
  const id = el.dataset.id;

  switch (el.dataset.action) {
    case 'page': changePage(Number(el.dataset.dir)); break;
    case 'calendar': openCalendarSheet(id); break;
    case 'ics': { const ev = calendarEvent(id); if (ev) downloadIcs(ev, id); closeSheet(); break; }
    case 'reminder': toggleReminder(id); break;
    case 'remind-save': remindAndSave(id); break;
    case 'reminder-off': setReminders(getReminders().filter(x => x !== id)); closeSheet(); rerenderAll(); showToast('Lembrete desativado.'); break;
    case 'first-time': openFirstTimeSheet(); break;
    case 'show-newcomers':
      closeSheet();
      state.type = 'novos';
      applyFilter('ALL');
      document.getElementById('meetings-title').scrollIntoView({ behavior: 'smooth', block: 'start' });
      break;
    case 'speak': speak(); break;
    case 'stop-speak': stopSpeaking(); break;
    case 'share-reflection': shareReflection(); break;
    case 'share-thematic': shareThematic(id); break;
    case 'share-page': sharePage(); break;
    case 'install': installApp(); break;
    case 'do-install': doInstall(); break;
    case 'enable-notifications': enableNotifications(); break;
    case 'go-live':
      state.dayOffset = 0;
      state.type = 'ALL';
      state.search = '';
      { const input = document.getElementById('meeting-search'); if (input) input.value = ''; }
      applyFilter(state.lang);
      document.getElementById('meetings-title').scrollIntoView({ behavior: 'smooth', block: 'start' });
      break;
    case 'toggle-types': {
      const box = document.getElementById('type-filters');
      box.hidden = !box.hidden;
      renderControls(spParts());
      break;
    }
    case 'toggle-theme': toggleTheme(); break;
    case 'close-sheet': closeSheet(); break;
  }
});

// Busca: filtra enquanto digita (com pequena pausa)
let searchTimer = null;
document.addEventListener('input', e => {
  if (e.target.id !== 'meeting-search') return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.search = e.target.value.trim(); applyFilter(state.lang); }, 200);
});

document.addEventListener('keydown', e => {
  const sheet = document.getElementById('sheet');
  const menu = document.getElementById('type-filters');
  if (e.key === 'Escape' && menu && !menu.hidden) { menu.hidden = true; renderControls(spParts()); document.getElementById('type-toggle').focus(); return; }
  if (e.key === 'Escape' && sheet && !sheet.hidden) closeSheet();
});

// Atualiza a lista a cada minuto e recarrega a planilha quando vira o dia em Brasília.
function tick() {
  if (dateKey(spParts()) !== state.loadedDateKey) {
    loadAll();
  } else {
    rerenderAll();
    checkReminders();
  }
}
// Só a página principal tem a lista (a página verificar.html reaproveita as funções deste arquivo)
const IS_MAIN_PAGE = !!document.getElementById('meetings-list');
if (IS_MAIN_PAGE) {
  setInterval(tick, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
}

/* ------------------------------------------------------------- início */

function init() {
  try { localStorage.removeItem('favoriteGroups'); } catch (e) {} // favoritos foram removidos
  if (userOffsetFromSP() !== 0) {
    const note = document.getElementById('timezone-note');
    note.textContent = 'Horários de Brasília. Entre parênteses, o horário do seu aparelho.';
    note.hidden = false;
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker não registrado:', err));
  }
  loadAll();
}

if (IS_MAIN_PAGE) init();
