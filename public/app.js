/* Handledningsomröstning – frontend (ren JS, inga beroenden). */
(() => {
  'use strict';

  const POLL_MS = 4000;
  const $ = (s) => document.querySelector(s);

  const els = {
    badge: $('#badge'),
    status: $('#status'),
    conn: $('#conn'),
    courseLine: $('#course-line'),
    addForm: $('#add-form'),
    topicInput: $('#topic-input'),
    charCount: $('#char-count'),
    closeInfo: $('#close-info'),
    topicHeading: $('#topic-heading'),
    topicList: $('#topic-list'),
    topicCount: $('#topic-count'),
    emptyOpen: $('#empty-open'),
    emptyResults: $('#empty-results'),
    archiveSection: $('#archive-section'),
    archiveList: $('#archive-list'),
    toast: $('#toast'),
  };

  /* ---------- anonym klient-ID + minne av egna röster ---------- */

  function getClientId() {
    let id = localStorage.getItem('ov_client_id');
    if (!id) {
      id = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      localStorage.setItem('ov_client_id', id);
    }
    return id;
  }

  const voted = (() => {
    try { return new Set(JSON.parse(localStorage.getItem('ov_voted') || '[]')); }
    catch { return new Set(); }
  })();

  function persistVoted() {
    localStorage.setItem('ov_voted', JSON.stringify([...voted]));
  }

  const clientId = getClientId();

  /* ---------- studentgrupp (från ?COURSE=… i adressen) ---------- */

  const searchParams = new URLSearchParams(location.search);
  const COURSE = (searchParams.get('COURSE') || searchParams.get('course') || '').trim().toUpperCase();
  const courseName = COURSE ? COURSE.split('_').join(' · ') : '';

  function withCourse(path) {
    if (!COURSE) return path;
    return path + (path.includes('?') ? '&' : '?') + 'COURSE=' + encodeURIComponent(COURSE);
  }

  /* ---------- API ---------- */

  async function api(pathname, options) {
    const res = await fetch(pathname, options);
    let data = null;
    try { data = await res.json(); } catch { /* icke-JSON */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || 'Ett fel inträffade.');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const postJson = (body) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const getState = () => api(withCourse('/api/state'));
  const addTopic = (title) => api(withCourse('/api/topic'), postJson({ title, clientId }));
  const castVote = (topicId) => api(withCourse('/api/vote'), postJson({ topicId, clientId }));
  const castUnvote = (topicId) => api(withCourse('/api/unvote'), postJson({ topicId, clientId }));
  const deleteTopic = (topicId) => api(withCourse('/api/delete-topic'), postJson({ topicId, clientId }));

  /* ---------- formatering ---------- */

  function formatRemaining(ms) {
    if (ms <= 0) return 'med kort ledande';
    const sec = Math.floor(ms / 1000);
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return h > 0 ? `${d} dag${d > 1 ? 'ar' : ''} ${h} tim` : `${d} dag${d > 1 ? 'ar' : ''}`;
    if (h > 0) return `${h} tim ${m} min`;
    if (m > 0) return `${m} min`;
    return 'under en minut';
  }

  const fmtDate = (iso) => new Date(iso).toLocaleDateString('sv-SE', { weekday: 'short', day: 'numeric', month: 'short' });
  const fmtTime = (iso) => new Date(iso).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
  const voteWord = (n) => (n === 1 ? '1 röst' : `${n} röster`);

  // Deterministisk nyans per ämne – stabil oavsett sortordning och ljus/mörk mode.
  // Palett "Warm Brown with Emerald": grönt, lime, beige och pastellgult.
  const PALETTE = ['#5D9837', '#C1A17C', '#7AB74D', '#E8DEA9'];
  function colorFromId(id) {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 3600;
    return PALETTE[h % PALETTE.length];
  }

  /* ---------- rendering ---------- */

  function render(state) {
    const open = state.mode === 'open';
    const transitionIso = open ? state.votingCloses : state.periodEnd;
    const remaining = Math.max(0, new Date(transitionIso).getTime() - state.serverTime);

    // Badge + status
    els.courseLine.textContent = courseName;
    els.badge.textContent = open ? 'Röstning pågår' : 'Röstningen stängd';
    els.badge.className = 'badge ' + (open ? 'open' : 'results');
    els.status.hidden = true;

    // Bredvid badgen: när röstningen stänger (eller när nästa öppnar)
    const iso = open ? state.votingCloses : state.periodEnd;
    const when = document.createElement('strong');
    when.textContent = `${fmtDate(iso)} kl ${fmtTime(iso)}`;
    const left = document.createElement('span');
    left.className = 'time-left';
    left.textContent = `${formatRemaining(remaining)} kvar`;
    els.closeInfo.replaceChildren(open ? 'Stänger ' : 'Ny omröstning öppnar ', when, left);

    // Formulär bara i öppet läge
    els.addForm.hidden = !open;
    els.topicHeading.textContent = open ? 'Ämnen' : 'Resultat';

    // Ämneslista (sorterad efter röster)
    const topics = state.topics;
    els.topicList.replaceChildren();
    els.topicCount.textContent = topics.length ? `(${topics.length} ${topics.length === 1 ? 'ämne' : 'ämnen'})` : '';
    const maxVotes = topics.length ? Math.max(topics[0].votes, 1) : 0;

    for (let i = 0; i < topics.length; i++) {
      const t = topics[i];
      const li = document.createElement('li');
      li.className = 'topic' + (i === 0 ? ' top' : '') + (open ? '' : ' no-vote');
      li.style.setProperty('--c', colorFromId(t.id));

      // Vänster: placering
      const rank = document.createElement('div');
      rank.className = 'rank';
      rank.textContent = String(i + 1);
      rank.setAttribute('aria-label', `Plats ${i + 1}`);

      // Mitten: fråga, stapel med röster, tidsstämpel
      const body = document.createElement('div');
      body.className = 'topic-body';

      const nameEl = document.createElement('div');
      nameEl.className = 'topic-name';
      nameEl.textContent = t.title;
      nameEl.title = t.title;

      const bar = document.createElement('div');
      bar.className = 'bar';
      const fill = document.createElement('div');
      fill.className = 'bar-fill';
      fill.style.width = (t.votes > 0 ? Math.max(6, Math.round((t.votes / maxVotes) * 100)) : 0) + '%';
      const label = document.createElement('span');
      label.className = 'bar-label';
      label.textContent = voteWord(t.votes);
      bar.append(fill, label);

      const meta = document.createElement('div');
      meta.className = 'topic-meta';
      const when = new Date(t.createdAt);
      const timeEl = document.createElement('span');
      timeEl.className = 'topic-time';
      timeEl.textContent = 'Uppskrivet ' + fmtDate(when) + ' ' + fmtTime(when);
      meta.append(timeEl);

      if (open && t.deletable) {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn delete-btn';
        del.textContent = 'Ta bort';
        del.title = 'Ta bort ditt ämne (ingen annan har röstat på det)';
        del.addEventListener('click', () => onDelete(t.id, del));
        meta.append(del);
      }

      body.append(nameEl, bar, meta);
      li.append(rank, body);

      // Höger: röstknapp
      if (open) {
        const isVoted = voted.has(t.id);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn vote-btn' + (isVoted ? ' voted' : '');
        const lbl = document.createElement('span');
        lbl.className = 'lbl';
        lbl.textContent = isVoted ? 'Ångra röst' : 'Rösta';
        btn.append(lbl);
        if (isVoted) btn.addEventListener('click', () => onUnvote(t.id, btn));
        else btn.addEventListener('click', () => onVote(t.id, btn));
        li.append(btn);
      }

      els.topicList.append(li);
    }

    els.emptyOpen.hidden = !(open && topics.length === 0);
    els.emptyResults.hidden = !(!open && topics.length === 0);

    // Arkiv
    const archive = state.archive || [];
    els.archiveSection.hidden = archive.length === 0;
    els.archiveList.replaceChildren();

    for (const p of archive) {
      const details = document.createElement('details');
      details.className = 'archive-item';

      const summary = document.createElement('summary');
      summary.textContent = `${fmtDate(p.id)} ${fmtTime(p.id)} – ${fmtDate(p.closedAt)} ${fmtTime(p.closedAt)}`;
      const countEl = document.createElement('span');
      countEl.className = 'archive-count';
      const n = p.topics.length;
      countEl.textContent = n === 1 ? '1 ämne' : `${n} ämnen`;
      summary.append(countEl);
      details.append(summary);

      if (n === 0) {
        const empty = document.createElement('p');
        empty.className = 'archive-empty';
        empty.textContent = 'Inga ämnen skrevs upp denna period.';
        details.append(empty);
      } else {
        const ul = document.createElement('ul');
        ul.className = 'archive-topics';
        for (const t of p.topics) {
          const li = document.createElement('li');
          const span = document.createElement('span');
          span.className = 'archive-title';
          span.textContent = t.title;
          const when = new Date(t.createdAt);
          const tm = document.createElement('span');
          tm.className = 'topic-time';
          tm.textContent = fmtDate(when) + ' kl ' + fmtTime(when);
          const v = document.createElement('span');
          v.className = 'topic-votes';
          v.textContent = voteWord(t.votes);
          li.append(span, tm, v);
          ul.append(li);
        }
        details.append(ul);
      }

      els.archiveList.append(details);
    }
  }

  /* ---------- handlingar ---------- */

  async function onVote(topicId, btn) {
    btn.disabled = true;
    btn.textContent = 'Skickar…';
    try {
      await castVote(topicId);
      voted.add(topicId);
      persistVoted();
      btn.textContent = 'Ångra röst';
      btn.classList.add('voted');
      refresh();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Rösta';
      toast(err.message);
    }
  }

  async function onUnvote(topicId, btn) {
    btn.disabled = true;
    btn.textContent = 'Skickar…';
    try {
      await castUnvote(topicId);
      voted.delete(topicId);
      persistVoted();
      btn.textContent = 'Rösta';
      btn.classList.remove('voted');
      refresh();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Ångra röst';
      toast(err.message);
    }
  }

  async function onDelete(topicId, btn) {
    if (!confirm('Ta bort detta ämne?')) return;
    btn.disabled = true;
    try {
      await deleteTopic(topicId);
      refresh();
    } catch (err) {
      btn.disabled = false;
      toast(err.message);
    }
  }

  const MAX_LEN = 90;
  function updateCount() {
    const left = MAX_LEN - els.topicInput.value.length;
    els.charCount.textContent = left === 1 ? '1 tecken kvar' : `${left} tecken kvar`;
    els.charCount.classList.toggle('low', left <= 15);
  }
  els.topicInput.addEventListener('input', updateCount);
  els.topicInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      els.addForm.requestSubmit();
    }
  });

  els.addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = els.topicInput.value.trim();
    if (!title) return;
    const btn = els.addForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await addTopic(title);
      els.topicInput.value = '';
      updateCount();
      els.topicInput.focus();
      refresh();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  let toastTimer = 0;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 3500);
  }

  /* ---------- polling ---------- */

  let busy = false;
  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      render(await getState());
      els.conn.hidden = true;
    } catch {
      els.conn.hidden = false;
    } finally {
      busy = false;
    }
  }

  /* ---------- start ---------- */

  if (!COURSE) {
    renderMissingCourse();
  } else {
    loop();
  }

  async function renderMissingCourse() {
    els.badge.textContent = 'Ingen grupp';
    els.badge.className = 'badge missing';
    els.closeInfo.replaceChildren();
    const s = els.status;
    s.hidden = false;
    s.className = 'card status-card missing';
    s.replaceChildren();
    const title = document.createElement('div');
    title.className = 'status-title';
    title.textContent = 'Välj studentgrupp';
    const text = document.createElement('div');
    text.className = 'status-text';
    text.textContent = 'Denna omröstning är kopplad till en grupp. Lägg till gruppens kod i adressen (t.ex. /?COURSE=GDB_WUH) eller klicka på en grupp nedan:';
    s.append(title, text);
    let list = [];
    try { list = (await api('/api/courses')).courses; } catch { list = []; }
    if (list.length) {
      const ul = document.createElement('ul');
      ul.className = 'course-list';
      for (const c of list) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.href = '?COURSE=' + encodeURIComponent(c);
        a.textContent = c.split('_').join(' · ');
        li.append(a);
        ul.append(li);
      }
      s.append(ul);
    }
  }

  // Då och då, slumpmässigt: en liten animering på en röstknapp som drar blicken dit.
  // Körs direkt efter en uppdatering så att listan inte ritas om mitt i animeringen.
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let nextNudgeAt = Date.now() + 3000;
  function maybeNudge() {
    if (Date.now() < nextNudgeAt || document.hidden || reduceMotion.matches) return;
    nextNudgeAt = Date.now() + 6000 + Math.random() * 9000;
    const btns = [...document.querySelectorAll('.vote-btn:not(.voted):not(:disabled)')];
    if (!btns.length) return;
    const b = btns[Math.floor(Math.random() * btns.length)];
    b.classList.add('nudge');
    b.addEventListener('animationend', (e) => { if (e.target === b) b.classList.remove('nudge'); }, { once: false });
  }

  function loop() {
    Promise.resolve(refresh()).finally(() => { maybeNudge(); setTimeout(loop, POLL_MS); });
  }
})();
