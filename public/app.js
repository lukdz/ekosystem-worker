'use strict';

(function () {
  const streetInput = document.getElementById('street-input');
  const streetSuggestions = document.getElementById('street-suggestions');
  const houseSelect = document.getElementById('house-select');
  const houseManual = document.getElementById('house-manual');
  const addressStatus = document.getElementById('address-status');
  const ekosystemUrlInput = document.getElementById('ekosystem-url');

  const panel = document.getElementById('customization-panel');
  const wasteUnavailableNote = document.getElementById('waste-unavailable-note');
  const outagesUnavailableNote = document.getElementById('outages-unavailable-note');
  const combineEventsCb = document.getElementById('combine-events');
  const outageStreetWideCb = document.getElementById('outage-street-wide');
  const outageEmergenciesCb = document.getElementById('outage-emergencies');
  const emergencyWarning = document.getElementById('emergency-warning');

  const previewBox = document.getElementById('preview-box');
  const btnPreview = document.getElementById('btn-preview');
  const previewResults = document.getElementById('preview-results');

  const calendarSelect = document.getElementById('calendar-type');
  const reminderSettings = document.getElementById('reminder-settings');
  const wasteReminderRow = document.getElementById('waste-reminder-row');
  const outageReminderRow = document.getElementById('outage-reminder-row');
  const wasteReminder = document.getElementById('waste-reminder');
  const outageReminder = document.getElementById('outage-reminder');

  const noSelectionWarning = document.getElementById('no-selection-warning');
  const subscribeActions = document.getElementById('subscribe-actions');
  const instrGoogle = document.getElementById('instr-google');
  const instrApple = document.getElementById('instr-apple');
  const manualDetails = document.getElementById('manual-details');
  const manualSummary = document.getElementById('manual-summary');
  const manualOtherHeading = document.getElementById('manual-other-heading');
  const manualInstrOther = document.getElementById('manual-instr-other');
  const manualInstrApple = document.getElementById('manual-instr-apple');
  const manualInstrGoogle = document.getElementById('manual-instr-google');
  const afterApple = document.getElementById('after-apple');
  const afterGoogle = document.getElementById('after-google');

  const finalUrlBox = document.getElementById('final-url-box');
  const btnApple = document.getElementById('btn-apple');
  const btnGoogle = document.getElementById('btn-google');
  const btnCopy = document.getElementById('btn-copy');

  const wasteCbs = Array.from(document.querySelectorAll('#waste-checkboxes input[type="checkbox"]'));
  const outageCbs = Array.from(document.querySelectorAll('#outage-checkboxes input[type="checkbox"]'));
  const presetBtns = Array.from(document.querySelectorAll('.btn-preset'));

  const VALID_HOUSE_RE = /^[0-9]{1,4}[a-zA-Z]?(?:[/-][0-9]{1,4}[a-zA-Z]?)?$/;

  /** @type {Array<{symUl: string, ekosystemId: string, cecha: string, name: string, label: string, searchKey: string}>} */
  let streets = [];
  let streetsByEkosystemId = new Map();

  let selectedStreet = null;
  let currentIdUlicy = null;
  let currentIdNumeru = null;
  let currentBuildingNr = null;
  let activeSuggestionIdx = -1;
  let currentSuggestions = [];
  let streetNumbersAbort = null;
  let previewAbort = null;

  function fold(str) {
    return String(str || '')
      .replace(/ł/g, 'l')
      .replace(/Ł/g, 'l')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function setStatus(msg) {
    addressStatus.textContent = msg;
  }

  async function loadStreets() {
    try {
      const res = await fetch('/streets.json');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const raw = await res.json();
      streets = raw.map(function (tuple) {
        const symUl = tuple[0];
        const ekosystemId = tuple[1];
        const cecha = tuple[2];
        const name = tuple[3];
        const label = cecha ? cecha + ' ' + name : name;
        const item = {
          symUl: symUl,
          ekosystemId: ekosystemId,
          cecha: cecha,
          name: name,
          label: label,
          searchKey: fold(label) + ' ' + fold(name),
        };
        if (ekosystemId) {
          streetsByEkosystemId.set(ekosystemId, item);
        }
        return item;
      });
    } catch {
      setStatus('Nie udało się załadować listy ulic. Możesz wkleić link z ekosystem.wroc.pl poniżej.');
    }
  }

  function renderSuggestions(query) {
    const q = fold(query.trim());
    streetSuggestions.textContent = '';
    activeSuggestionIdx = -1;
    currentSuggestions = [];

    if (q.length < 2 || streets.length === 0) {
      streetSuggestions.classList.add('hidden');
      return;
    }

    const startsWith = [];
    const contains = [];
    for (let i = 0; i < streets.length; i++) {
      const st = streets[i];
      const nameFold = fold(st.name);
      if (nameFold.startsWith(q) || fold(st.label).startsWith(q)) {
        startsWith.push(st);
      } else if (st.searchKey.includes(q)) {
        contains.push(st);
      }
      if (startsWith.length + contains.length >= 40) break;
    }

    currentSuggestions = startsWith.concat(contains).slice(0, 12);
    if (currentSuggestions.length === 0) {
      streetSuggestions.classList.add('hidden');
      return;
    }

    currentSuggestions.forEach(function (st, idx) {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      const nameSpan = document.createElement('span');
      nameSpan.textContent = st.label;
      li.appendChild(nameSpan);

      if (!st.ekosystemId) {
        const badge = document.createElement('span');
        badge.className = 'badge-small';
        badge.textContent = 'tylko prąd/woda';
        li.appendChild(badge);
      }

      li.addEventListener('mousedown', function (e) {
        e.preventDefault();
        selectStreet(st);
      });
      li.dataset.idx = String(idx);
      streetSuggestions.appendChild(li);
    });

    streetSuggestions.classList.remove('hidden');
  }

  async function selectStreet(st) {
    selectedStreet = st;
    currentIdUlicy = st.ekosystemId || null;
    currentIdNumeru = null;
    currentBuildingNr = null;
    streetInput.value = st.label;
    streetSuggestions.classList.add('hidden');
    ekosystemUrlInput.value = '';

    houseSelect.classList.add('hidden');
    houseSelect.textContent = '';
    houseManual.classList.remove('hidden');
    houseManual.disabled = false;
    houseManual.value = '';

    if (!st.ekosystemId) {
      setStatus('Wpisz numer budynku (np. 12, 58a). Dla tej ulicy dostępny jest kalendarz wyłączeń prądu i wody.');
      houseManual.focus();
      updatePanelVisibility();
      return;
    }

    setStatus('Pobieram listę numerów budynków z ekosystem.wroc.pl (pierwsze wyszukanie trwa ~3 s)...');
    if (streetNumbersAbort) streetNumbersAbort.abort();
    streetNumbersAbort = new AbortController();

    try {
      const res = await fetch('/v1/api/street-numbers?id_ulicy=' + encodeURIComponent(st.ekosystemId), {
        signal: streetNumbersAbort.signal,
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (selectedStreet !== st) return; // user typed/picked a different street while fetch was in flight
      const numbers = Array.isArray(data.numbers) ? data.numbers : [];
      if (numbers.length === 0) throw new Error('empty');

      houseSelect.textContent = '';
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Wybierz numer...';
      houseSelect.appendChild(placeholder);

      numbers.forEach(function (n) {
        const opt = document.createElement('option');
        opt.value = n.idNumeru;
        opt.dataset.buildingNr = n.buildingNr;
        opt.textContent = n.label;
        houseSelect.appendChild(opt);
      });

      const manualOpt = document.createElement('option');
      manualOpt.value = '__manual__';
      manualOpt.textContent = 'Inny numer (tylko prąd i woda)...';
      houseSelect.appendChild(manualOpt);

      houseManual.classList.add('hidden');
      houseSelect.classList.remove('hidden');
      setStatus('Wybierz numer budynku z listy.');
      houseSelect.focus();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (selectedStreet !== st) return;
      houseSelect.classList.add('hidden');
      houseManual.classList.remove('hidden');
      houseManual.disabled = false;
      setStatus('Nie udało się pobrać numerów z Ekosystemu — wpisz numer budynku ręcznie (wyłączenia prądu i wody) lub wklej link z ekosystem.wroc.pl poniżej.');
    }
    updatePanelVisibility();
  }

  streetInput.addEventListener('input', function (e) {
    if (streetNumbersAbort) {
      streetNumbersAbort.abort();
      streetNumbersAbort = null;
    }
    selectedStreet = null;
    currentIdUlicy = null;
    currentIdNumeru = null;
    currentBuildingNr = null;
    houseSelect.classList.add('hidden');
    houseManual.classList.remove('hidden');
    houseManual.disabled = true;
    houseManual.value = '';
    updatePanelVisibility();
    renderSuggestions(e.target.value);
  });

  streetInput.addEventListener('keydown', function (e) {
    if (streetSuggestions.classList.contains('hidden') || currentSuggestions.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeSuggestionIdx = (activeSuggestionIdx + 1) % currentSuggestions.length;
      highlightSuggestion();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeSuggestionIdx = (activeSuggestionIdx - 1 + currentSuggestions.length) % currentSuggestions.length;
      highlightSuggestion();
    } else if (e.key === 'Enter' && activeSuggestionIdx >= 0) {
      e.preventDefault();
      selectStreet(currentSuggestions[activeSuggestionIdx]);
    } else if (e.key === 'Escape') {
      streetSuggestions.classList.add('hidden');
    }
  });

  function highlightSuggestion() {
    const items = streetSuggestions.querySelectorAll('li');
    items.forEach(function (li, idx) {
      li.classList.toggle('active', idx === activeSuggestionIdx);
    });
  }

  document.addEventListener('click', function (e) {
    if (!e.target.closest('.autocomplete-wrap')) {
      streetSuggestions.classList.add('hidden');
    }
  });

  houseSelect.addEventListener('change', function () {
    const val = houseSelect.value;
    if (val === '__manual__') {
      currentIdNumeru = null;
      currentBuildingNr = null;
      houseSelect.classList.add('hidden');
      houseManual.classList.remove('hidden');
      houseManual.disabled = false;
      houseManual.focus();
      setStatus('Wpisz numer budynku (np. 56, 58a) — tylko numer budynku, bez mieszkania.');
      updatePanelVisibility();
      return;
    }
    if (!val) {
      currentIdNumeru = null;
      currentBuildingNr = null;
      updatePanelVisibility();
      return;
    }
    const opt = houseSelect.selectedOptions[0];
    currentIdNumeru = val;
    currentBuildingNr = (opt && opt.dataset.buildingNr) ? opt.dataset.buildingNr : null;
    if (selectedStreet) {
      setStatus('Wybrany adres: ' + selectedStreet.label + ' ' + (opt ? opt.textContent : ''));
    }
    updatePanelVisibility();
    runPreview();
  });

  houseManual.addEventListener('input', function () {
    const val = houseManual.value.trim();
    currentIdNumeru = null;
    currentBuildingNr = VALID_HOUSE_RE.test(val) ? val : null;
    updatePanelVisibility();
  });

  // Legacy paste-URL fallback
  ekosystemUrlInput.addEventListener('input', function (e) {
    const urlString = e.target.value.trim();
    try {
      const parsed = new URL(urlString);
      const lokalizacja = parsed.searchParams.get('lokalizacja');
      const ulica = parsed.searchParams.get('ulica');
      if (lokalizacja && ulica && /^\d{1,12}$/.test(lokalizacja) && /^\d{1,12}$/.test(ulica)) {
        currentIdNumeru = lokalizacja;
        currentIdUlicy = ulica;
        const matchedSt = streetsByEkosystemId.get(ulica) || null;
        selectedStreet = matchedSt;
        currentBuildingNr = null;
        if (matchedSt) {
          streetInput.value = matchedSt.label;
          houseSelect.classList.add('hidden');
          houseManual.classList.remove('hidden');
          houseManual.disabled = false;
          setStatus('Wczytano adres z linku Ekosystemu (' + matchedSt.label + '). Wpisz numer budynku, jeśli chcesz też wyłączenia prądu i wody.');
        } else {
          setStatus('Wczytano lokalizację z linku Ekosystemu.');
        }
        updatePanelVisibility();
      }
    } catch {
      // ignore invalid URL while typing
    }
  });

  function hasWasteAddress() {
    return Boolean(currentIdNumeru && currentIdUlicy);
  }

  function hasOutageAddress() {
    return Boolean(selectedStreet && currentBuildingNr && VALID_HOUSE_RE.test(currentBuildingNr));
  }

  function updatePanelVisibility() {
    const canWaste = hasWasteAddress();
    const canOutages = hasOutageAddress();

    if (!canWaste && !canOutages) {
      panel.classList.add('hidden');
      return;
    }

    panel.classList.remove('hidden');
    wasteUnavailableNote.classList.toggle('hidden', canWaste);
    outagesUnavailableNote.classList.toggle('hidden', canOutages);
    previewBox.classList.toggle('hidden', !canOutages);

    wasteCbs.forEach(function (cb) {
      cb.disabled = !canWaste;
    });
    combineEventsCb.disabled = !canWaste;

    outageCbs.forEach(function (cb) {
      cb.disabled = !canOutages;
    });
    outageStreetWideCb.disabled = !canOutages;
    outageEmergenciesCb.disabled = !canOutages;
    emergencyWarning.classList.toggle('hidden', !canOutages || !outageEmergenciesCb.checked);

    updateLinks();
  }

  presetBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      const mode = btn.dataset.preset;
      presetBtns.forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      if (mode === 'all') {
        wasteCbs.forEach(function (cb) { cb.checked = true; });
        outageCbs.forEach(function (cb) { cb.checked = true; });
      } else if (mode === 'waste') {
        wasteCbs.forEach(function (cb) { cb.checked = true; });
        outageCbs.forEach(function (cb) { cb.checked = false; });
      } else if (mode === 'outages') {
        wasteCbs.forEach(function (cb) { cb.checked = false; });
        outageCbs.forEach(function (cb) { cb.checked = true; });
      }
      updateLinks();
    });
  });

  function syncPresetHighlight() {
    const anyWaste = wasteCbs.some(function (cb) { return !cb.disabled && cb.checked; });
    const anyOut = outageCbs.some(function (cb) { return !cb.disabled && cb.checked; });
    presetBtns.forEach(function (btn) {
      const m = btn.dataset.preset;
      const active =
        (m === 'all' && anyWaste && anyOut) ||
        (m === 'waste' && anyWaste && !anyOut) ||
        (m === 'outages' && !anyWaste && anyOut);
      btn.classList.toggle('active', active);
    });
  }

  function syncCalendarTypeUi() {
    const type = calendarSelect.value;
    const isOther = type === 'other';

    instrGoogle.classList.add('hidden');
    instrApple.classList.add('hidden');
    manualInstrOther.classList.add('hidden');
    manualInstrApple.classList.add('hidden');
    manualInstrGoogle.classList.add('hidden');
    afterApple.classList.add('hidden');
    afterGoogle.classList.add('hidden');

    manualDetails.open = isOther;
    manualDetails.classList.toggle('flattened', isOther);
    manualSummary.classList.toggle('hidden', isOther);
    manualOtherHeading.classList.toggle('hidden', !isOther);

    if (type === 'google') {
      reminderSettings.classList.add('hidden');
      instrGoogle.classList.remove('hidden');
      manualInstrGoogle.classList.remove('hidden');
      afterGoogle.classList.remove('hidden');
    } else if (type === 'apple') {
      reminderSettings.classList.remove('hidden');
      instrApple.classList.remove('hidden');
      manualInstrApple.classList.remove('hidden');
      afterApple.classList.remove('hidden');
    } else {
      reminderSettings.classList.remove('hidden');
      manualInstrOther.classList.remove('hidden');
    }
    updateLinks();
  }

  calendarSelect.addEventListener('change', syncCalendarTypeUi);

  wasteCbs.concat(outageCbs, [combineEventsCb, outageStreetWideCb, outageEmergenciesCb]).forEach(function (cb) {
    cb.addEventListener('change', function () {
      emergencyWarning.classList.toggle('hidden', !hasOutageAddress() || !outageEmergenciesCb.checked);
      syncPresetHighlight();
      updateLinks();
    });
  });

  wasteReminder.addEventListener('change', updateLinks);
  outageReminder.addEventListener('change', updateLinks);

  function updateLinks() {
    syncPresetHighlight();
    const canWaste = hasWasteAddress();
    const canOutages = hasOutageAddress();

    const selectedWaste = canWaste
      ? wasteCbs.filter(function (cb) { return cb.checked; }).map(function (cb) { return cb.value; })
      : [];
    const selectedOutages = canOutages
      ? outageCbs.filter(function (cb) { return cb.checked; }).map(function (cb) { return cb.value; })
      : [];

    const wantWaste = selectedWaste.length > 0;
    const wantOutages = selectedOutages.length > 0;

    wasteReminderRow.classList.toggle('hidden', !wantWaste);
    outageReminderRow.classList.toggle('hidden', !wantOutages);

    if (!wantWaste && !wantOutages) {
      noSelectionWarning.classList.remove('hidden');
      subscribeActions.classList.add('hidden');
      return;
    }

    noSelectionWarning.classList.add('hidden');
    subscribeActions.classList.remove('hidden');

    const workerUrl = new URL(window.location.origin + '/v1/calendar.ics');

    if (wantWaste) {
      workerUrl.searchParams.set('id_numeru', currentIdNumeru);
      workerUrl.searchParams.set('id_ulicy', currentIdUlicy);
      workerUrl.searchParams.set('types', selectedWaste.join('-'));
      if (combineEventsCb.checked) workerUrl.searchParams.set('combine', 'true');
      if (calendarSelect.value !== 'google' && wasteReminder.value !== 'none') {
        workerUrl.searchParams.set('alarm', wasteReminder.value);
      }
    }

    if (wantOutages) {
      workerUrl.searchParams.set('ulic', selectedStreet.symUl);
      workerUrl.searchParams.set('nr', currentBuildingNr);
      workerUrl.searchParams.set('outages', selectedOutages.join('-'));
      if (!outageEmergenciesCb.checked) {
        workerUrl.searchParams.set('okinds', 'p');
      }
      if (!outageStreetWideCb.checked) {
        workerUrl.searchParams.set('sw', '0');
      }
      if (calendarSelect.value !== 'google' && outageReminder.value !== 'none') {
        workerUrl.searchParams.set('oalarm', outageReminder.value);
      }
    }

    const finalUrl = workerUrl.toString();
    finalUrlBox.textContent = finalUrl;

    const webcalUrl = finalUrl.replace(/^https?:\/\//i, 'webcal://');
    btnApple.onclick = function () {
      window.location.href = webcalUrl;
    };

    const gcalUrl = 'https://calendar.google.com/calendar/r?cid=' + encodeURIComponent(webcalUrl);
    btnGoogle.onclick = function () {
      window.open(gcalUrl, '_blank', 'noopener,noreferrer');
    };

    btnCopy.onclick = function () {
      if (!navigator.clipboard || !navigator.clipboard.writeText) return;
      navigator.clipboard.writeText(finalUrl).then(function () {
        const originalText = btnCopy.textContent;
        btnCopy.textContent = '✅ Skopiowano!';
        setTimeout(function () {
          btnCopy.textContent = originalText;
        }, 2000);
      }).catch(function () {});
    };
  }

  function formatWarsawWindow(startIso, endIso) {
    try {
      const s = new Date(startIso);
      const e = new Date(endIso);
      const dateFmt = new Intl.DateTimeFormat('pl-PL', {
        timeZone: 'Europe/Warsaw',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });
      const timeFmt = new Intl.DateTimeFormat('pl-PL', {
        timeZone: 'Europe/Warsaw',
        hour: '2-digit',
        minute: '2-digit',
      });
      const d1 = dateFmt.format(s);
      const d2 = dateFmt.format(e);
      if (d1 === d2) {
        return d1 + ', ' + timeFmt.format(s) + '–' + timeFmt.format(e);
      }
      return d1 + ' ' + timeFmt.format(s) + ' – ' + d2 + ' ' + timeFmt.format(e);
    } catch {
      return startIso + ' – ' + endIso;
    }
  }

  async function runPreview() {
    if (!hasOutageAddress()) return;

    const selectedOutages = outageCbs.filter(function (cb) { return cb.checked; }).map(function (cb) { return cb.value; });
    const sourcesParam = selectedOutages.length > 0 ? selectedOutages.join('-') : 't-m';

    previewResults.textContent = 'Sprawdzam aktualne i planowane wyłączenia...';
    if (previewAbort) previewAbort.abort();
    previewAbort = new AbortController();

    try {
      const pUrl = new URL(window.location.origin + '/v1/api/preview');
      pUrl.searchParams.set('ulic', selectedStreet.symUl);
      pUrl.searchParams.set('nr', currentBuildingNr);
      pUrl.searchParams.set('outages', sourcesParam);
      pUrl.searchParams.set('okinds', outageEmergenciesCb.checked ? 'p-e' : 'p');
      if (!outageStreetWideCb.checked) pUrl.searchParams.set('sw', '0');

      const res = await fetch(pUrl.toString(), { signal: previewAbort.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();

      previewResults.textContent = '';

      const matches = Array.isArray(data.matches) ? data.matches : [];
      const srcInfo = data.sources || {};
      const srcKeys = Object.keys(srcInfo);
      const unreadySources = srcKeys.filter(function (k) { return !srcInfo[k] || !srcInfo[k].ready; });
      const anyReady = srcKeys.some(function (k) { return srcInfo[k] && srcInfo[k].ready; });

      if (!anyReady) {
        const p = document.createElement('div');
        p.textContent = 'Dane o wyłączeniach nie są jeszcze dostępne (pierwsze odświeżanie w toku lub źródło chwilowo niedostępne).';
        previewResults.appendChild(p);
        return;
      }

      if (unreadySources.length > 0) {
        const warn = document.createElement('div');
        warn.className = 'preview-item-meta';
        warn.style.marginBottom = '0.4rem';
        warn.textContent = '⚠️ Źródło chwilowo bez danych: ' + unreadySources.map(function (s) { return s === 'tauron' ? 'Tauron' : 'MPWiK'; }).join(', ') + '.';
        previewResults.appendChild(warn);
      }

      if (matches.length === 0) {
        const ok = document.createElement('div');
        ok.style.fontWeight = '600';
        ok.style.color = 'var(--primary)';
        ok.textContent = outageEmergenciesCb.checked
          ? '✅ Brak bieżących i zaplanowanych wyłączeń dla: ' + (data.address || '')
          : '✅ Brak zaplanowanych wyłączeń dla: ' + (data.address || '');
        previewResults.appendChild(ok);
        return;
      }

      matches.forEach(function (m) {
        const card = document.createElement('div');
        card.className = 'preview-item';

        const title = document.createElement('div');
        title.className = 'preview-item-title';
        const icon = m.source === 'tauron' ? '⚡ ' : '💧 ';
        const label =
          m.source === 'tauron'
            ? m.kind === 'emergency' ? 'Awaria prądu' : 'Planowane wyłączenie prądu'
            : m.kind === 'emergency' ? 'Awaria wody' : 'Planowane wyłączenie wody';
        const suffix =
          m.confidence === 'probable'
            ? ' (prawdopodobne)'
            : m.confidence === 'street_wide' || m.confidence === 'street_partial'
              ? ' (cała ulica)'
              : '';
        title.textContent = icon + label + suffix + ' — ' + formatWarsawWindow(m.startUtc, m.endUtc);
        card.appendChild(title);

        const meta = document.createElement('div');
        meta.className = 'preview-item-meta';
        meta.textContent = 'Zakres: ' + (m.matchedClause || '');
        card.appendChild(meta);

        if (m.extraNote) {
          const note = document.createElement('div');
          note.className = 'preview-item-meta';
          note.style.marginTop = '0.2rem';
          note.textContent = '🚚 ' + m.extraNote;
          card.appendChild(note);
        }

        if (typeof m.sourceUrl === 'string' && /^https:\/\//i.test(m.sourceUrl)) {
          const linkWrap = document.createElement('div');
          linkWrap.style.marginTop = '0.25rem';
          const a = document.createElement('a');
          a.href = m.sourceUrl;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.style.color = 'var(--primary)';
          a.style.fontSize = '0.8rem';
          a.textContent = 'Sprawdź na stronie źródłowej ↗';
          linkWrap.appendChild(a);
          card.appendChild(linkWrap);
        }

        previewResults.appendChild(card);
      });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      previewResults.textContent = 'Nie udało się pobrać podglądu wyłączeń.';
    }
  }

  btnPreview.addEventListener('click', runPreview);

  syncCalendarTypeUi();
  loadStreets();
})();
