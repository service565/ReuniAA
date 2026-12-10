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
  thematics: [],
  thematicsById: new Map(),
  reflection: null,
  loadedDateKey: null
};

const shareIconSVG = `<svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line></svg>`;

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

function loadSheet(name, onRows, onError) {
  Papa.parse(sheetUrl(name), {
    download: true,
    header: true,
    skipEmptyLines: true,
    complete: results => onRows(results.data),
    error: err => { console.error(`Erro ao carregar ${name}:`, err); onError(); }
  });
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

/* ------------------------------------------------------------- reunioes do dia */

// Situação da reunião agora: null (não aparece), 'upcoming' ou 'live'.
function meetingStatus(m, now) {
  if (m.days.has(now.dow)) {
    if (now.mins < m.start) return { status: 'upcoming', sortKey: m.start };
    if (now.mins < m.end) return { status: 'live', sortKey: m.start };
  }
  // Começou ontem e atravessou a meia-noite
  const yesterday = (now.dow + 6) % 7;
  if (m.end > 1440 && m.days.has(yesterday) && now.mins < m.end - 1440) {
    return { status: 'live', sortKey: m.start - 1440 };
  }
  return null;
}

function applyFilter(lang, keepPage = false) {
  state.lang = lang;
  if (!keepPage) state.page = 1;

  document.querySelectorAll('.filters [data-lang]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.lang === lang));
  });

  const now = spParts();
  state.filtered = state.meetings
    .filter(m => lang === 'ALL' || m.lang === lang)
    .map(m => ({ meeting: m, info: meetingStatus(m, now) }))
    .filter(x => x.info)
    .sort((a, b) => a.info.sortKey - b.info.sortKey || a.meeting.name.localeCompare(b.meeting.name));

  const totalPages = Math.max(1, Math.ceil(state.filtered.length / ITEMS_PER_PAGE));
  state.page = Math.min(state.page, totalPages);
  renderPage(now);
}

function localTimeHint(minsSP) {
  const diff = userOffsetFromSP();
  if (!diff) return '';
  return ` <span class="local-time">(${fmtMins(minsSP + diff)} no seu horário)</span>`;
}

function audienceTag(m, now) {
  if (!m.audienceLabel) return '';
  if (m.audienceDays && !m.audienceDays.has(now.dow)) return '';
  return `<span class="audience-label">${escapeHtml(m.audienceLabel)}</span>`;
}

function renderPage(now = spParts()) {
  const list = document.getElementById('meetings-list');
  const pager = document.getElementById('pagination-controls');
  pager.innerHTML = '';

  if (state.filtered.length === 0) {
    list.innerHTML = '<li>Nenhuma reunião restante para o dia de hoje neste idioma.</li>';
    return;
  }

  const reminders = getReminders();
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
              ${audienceTag(m, now)}
            </div>
            ${passwordHtml}
          </div>
        </div>
        <div class="meeting-actions">
          <button type="button" class="icon-btn" data-action="calendar" data-id="${m.id}" title="Salvar na agenda" aria-label="Salvar ${escapeHtml(m.name)} na agenda">📅</button>
          <button type="button" class="icon-btn ${hasReminder ? 'is-on' : ''}" data-action="reminder" data-id="${m.id}" aria-pressed="${hasReminder}" title="${hasReminder ? 'Lembrete ativado' : 'Lembrar 10 min antes'}" aria-label="Lembrete para ${escapeHtml(m.name)}">${hasReminder ? '🔔' : '🔕'}</button>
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
  document.getElementById('meetings-list').scrollIntoView({ behavior: 'smooth', block: 'start' });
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
      : '';
    const join = t.link
      ? `<a href="${escapeHtml(t.link)}" target="_blank" rel="noopener" class="btn-action btn-meeting-link">Acessar Sala</a>`
      : '';

    return `
      <div class="thematic-card">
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
            <button type="button" class="btn-action btn-calendar-link" data-action="calendar" data-id="${t.id}">📅 Salvar na agenda</button>
            <button type="button" class="btn-action btn-reminder ${hasReminder ? 'is-on' : ''}" data-action="reminder" data-id="${t.id}" aria-pressed="${hasReminder}">${hasReminder ? '🔔 Lembrete ativo' : '🔕 Lembrar'}</button>
          </div>
        </div>
      </div>`;
  }).join('');
}

// Imagem quebrada: some com ela em vez de mostrar ícone de erro.
document.addEventListener('error', e => {
  if (e.target && e.target.classList && e.target.classList.contains('thematic-img')) e.target.remove();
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

/* ------------------------------------------------------------- instalação (PWA) */

let deferredInstallPrompt = null;

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
function isIOS() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function installDismissedRecently() {
  try {
    const ts = Number(localStorage.getItem('installDismissed') || 0);
    return Date.now() - ts < 14 * 86400000;
  } catch (e) { return false; }
}

function updateInstallUi() {
  const standalone = isStandalone();
  document.querySelector('.floating-install-btn').hidden = standalone;
  const banner = document.getElementById('install-banner');
  banner.hidden = standalone || installDismissedRecently() || !(deferredInstallPrompt || isIOS());
  document.body.classList.toggle('has-install-banner', !banner.hidden);
}

async function installApp() {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice.catch(() => null);
    deferredInstallPrompt = null;
    if (choice && choice.outcome === 'accepted') showToast('App instalado! Procure "Reuniões AA" na tela inicial.');
    updateInstallUi();
    return;
  }

  if (isIOS()) {
    openSheet('Instalar no iPhone', `
      <ol class="install-steps">
        <li>Toque em <strong>Compartilhar</strong> <span class="ios-share" aria-hidden="true">⬆︎</span> na barra do Safari.</li>
        <li>Role e toque em <strong>Adicionar à Tela de Início</strong>.</li>
        <li>Toque em <strong>Adicionar</strong>. O ícone do AA aparece na tela inicial.</li>
      </ol>
      <p class="sheet-note">Se o botão não aparecer, abra este site no Safari.</p>`);
    return;
  }

  openSheet('Instalar o app', `
    <ol class="install-steps">
      <li><strong>Android (Chrome):</strong> toque nos 3 pontinhos ⋮ e escolha <strong>Instalar app</strong> ou <strong>Adicionar à tela inicial</strong>.</li>
      <li><strong>Computador (Chrome/Edge):</strong> clique no ícone de instalar na barra de endereço.</li>
    </ol>`);
}

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredInstallPrompt = e;
  updateInstallUi();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  updateInstallUi();
  showToast('App instalado! Procure "Reuniões AA" na tela inicial.');
});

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

  if (e.target.closest('[data-close-sheet]')) setTimeout(closeSheet, 100);

  const el = e.target.closest('[data-action]');
  if (!el) return;
  const id = el.dataset.id;

  switch (el.dataset.action) {
    case 'page': changePage(Number(el.dataset.dir)); break;
    case 'calendar': openCalendarSheet(id); break;
    case 'ics': { const ev = calendarEvent(id); if (ev) downloadIcs(ev, id); closeSheet(); break; }
    case 'reminder': toggleReminder(id); break;
    case 'speak': speak(); break;
    case 'stop-speak': stopSpeaking(); break;
    case 'share-reflection': shareReflection(); break;
    case 'share-thematic': shareThematic(id); break;
    case 'share-page': sharePage(); break;
    case 'install': closeSheet(); installApp(); break;
    case 'dismiss-install':
      try { localStorage.setItem('installDismissed', String(Date.now())); } catch (err) {}
      updateInstallUi();
      break;
    case 'toggle-theme': toggleTheme(); break;
    case 'close-sheet': closeSheet(); break;
  }
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !document.getElementById('sheet').hidden) closeSheet();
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
setInterval(tick, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

/* ------------------------------------------------------------- início */

function init() {
  if (userOffsetFromSP() !== 0) {
    const note = document.getElementById('timezone-note');
    note.textContent = 'Horários de Brasília. Entre parênteses, o horário do seu aparelho.';
    note.hidden = false;
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker não registrado:', err));
  }
  updateInstallUi();
  loadAll();
}

init();
