'use strict';

(function () {
  const CATEGORY_META = [
    { id: 'road', icon: '🛣️' },
    { id: 'water', icon: '💧' },
    { id: 'power', icon: '⚡' },
    { id: 'drainage', icon: '🚰' },
    { id: 'ration', icon: '🌾' },
    { id: 'health', icon: '🏥' },
    { id: 'agriculture', icon: '🚜' }
  ];

  const ROLE_PROFILES = {
    villager1: { role: 'villager', label: 'Villager #1 (Ramesh)', token: 'demo-device-villager-1', name: 'Ramesh K. (Ward 3)' },
    villager2: { role: 'villager', label: 'Villager #2 (Sita)', token: 'demo-device-villager-2', name: 'Sita Devi (Ward 5)' },
    villager3: { role: 'villager', label: 'Villager #3 (Kiran)', token: 'demo-device-villager-3', name: 'Kiran Rao (Ward 2)' },
    volunteer: { role: 'volunteer', label: 'Sahayak Volunteer', token: 'demo-device-volunteer-1', name: 'Youth Sahayak Desk' },
    official: { role: 'official', label: 'Govt Official (Append-Only)', token: 'demo-official-officer-9', name: 'Mandal Field Officer' },
    auditor: { role: 'auditor', label: 'Public Auditor / Media', token: 'demo-auditor-watch-1', name: 'Independent Civic Auditor' }
  };

  const state = {
    lang: localStorage.getItem('gs_lang') || 'en',
    roleKey: localStorage.getItem('gs_role') || 'villager1',
    tab: 'feed',
    statusFilter: 'ALL',
    catFilter: 'all',
    search: '',
    showMap: false,
    simulatedOffline: false,
    serverData: null,
    rawBlocks: [],
    merkleData: null,
    clientAudit: null,
    baMode: 'slider',
    selectedCategory: 'water',
    gps: { lat: 17.1415, lng: 79.6235, accuracyM: 10, mapX: 50, mapY: 38 },
    photoDataUrl: null,
    photoHash: null,
    photoInfo: '',
    openIssueId: null,
    recognition: null,
    isListening: false,
    deferredInstallPrompt: null,
    offlineQueue: []
  };

  const $ = id => document.getElementById(id);
  const t = key => {
    const pack = window.GRAMSATYA_I18N[state.lang] || window.GRAMSATYA_I18N.en;
    return pack[key] || window.GRAMSATYA_I18N.en[key] || key;
  };
  const tCat = id => (window.GRAMSATYA_I18N[state.lang]?.categories?.[id]) || window.GRAMSATYA_I18N.en.categories[id] || id;
  const tStatus = id => (window.GRAMSATYA_I18N[state.lang]?.statuses?.[id]) || window.GRAMSATYA_I18N.en.statuses[id] || id;

  function activeProfile() {
    return ROLE_PROFILES[state.roleKey] || ROLE_PROFILES.villager1;
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg, duration = 3200) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.remove('show'), duration);
  }

  function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    const keys = Object.keys(value).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
  }

  async function sha256Hex(input) {
    const buf = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  // Offline Queue using IndexedDB (with localStorage fallback)
  function openQueueDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('No IDB'));
      const req = indexedDB.open('gramsatya_offline', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('queue')) {
          req.result.createObjectStore('queue', { keyPath: 'clientOfflineId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadOfflineQueue() {
    try {
      const db = await openQueueDb();
      state.offlineQueue = await new Promise((resolve, reject) => {
        const tx = db.transaction('queue', 'readonly');
        const req = tx.objectStore('queue').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    } catch {
      try {
        state.offlineQueue = JSON.parse(localStorage.getItem('gs_offline_queue') || '[]');
      } catch {
        state.offlineQueue = [];
      }
    }
    renderOfflineBanner();
  }

  async function saveToOfflineQueue(item) {
    try {
      const db = await openQueueDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('queue', 'readwrite');
        tx.objectStore('queue').put(item);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      const list = JSON.parse(localStorage.getItem('gs_offline_queue') || '[]');
      list.push(item);
      localStorage.setItem('gs_offline_queue', JSON.stringify(list));
    }
    await loadOfflineQueue();
  }

  async function removeFromOfflineQueue(clientOfflineId) {
    try {
      const db = await openQueueDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('queue', 'readwrite');
        tx.objectStore('queue').delete(clientOfflineId);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      const list = JSON.parse(localStorage.getItem('gs_offline_queue') || '[]').filter(x => x.clientOfflineId !== clientOfflineId);
      localStorage.setItem('gs_offline_queue', JSON.stringify(list));
    }
    await loadOfflineQueue();
  }

  function isEffectivelyOffline() {
    return state.simulatedOffline || !navigator.onLine;
  }

  function renderNetworkStatus() {
    const offline = isEffectivelyOffline();
    const btn = $('netToggleBtn');
    btn.classList.toggle('offline', offline);
    $('netStatusText').textContent = offline ? 'Offline Mode' : 'Online';
    renderOfflineBanner();
  }

  function renderOfflineBanner() {
    const banner = $('offlineQueueBanner');
    const count = state.offlineQueue.length;
    if (count === 0) {
      banner.style.display = 'none';
      return;
    }
    banner.style.display = 'flex';
    $('offlineQueueText').textContent = `${count} report(s) queued safely offline on this device. They will seal into the ledger when online.`;
    $('syncQueueBtn').disabled = isEffectivelyOffline();
  }

  async function syncOfflineQueue() {
    if (isEffectivelyOffline() || state.offlineQueue.length === 0) return;
    let synced = 0;
    for (const item of [...state.offlineQueue]) {
      try {
        const res = await fetch('/api/issues', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item)
        });
        if (res.ok) {
          await removeFromOfflineQueue(item.clientOfflineId);
          synced++;
        }
      } catch {
        break;
      }
    }
    if (synced > 0) {
      showToast(`Synced ${synced} offline report(s) into the hash-chained ledger.`);
      await refreshAll();
    }
  }

  // Independent Browser-Side Cryptographic Verification (does NOT trust server verdict!)
  async function runClientVerification(blocks) {
    const problems = [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.type === 'CORRUPTED_LINE') {
        problems.push({ blockIndex: i, reason: 'Unparseable JSON block in ledger' });
        continue;
      }
      const expectedPrev = i === 0 ? '0'.repeat(64) : blocks[i - 1].hash;
      if (b.prevHash !== expectedPrev) {
        problems.push({ blockIndex: i, issueId: b.issueId, reason: 'Chain link broken (prevHash mismatch)' });
      }
      const copy = { ...b };
      const claimedHash = copy.hash;
      delete copy.hash;
      const computed = await sha256Hex(stableStringify(copy));
      if (computed !== claimedHash) {
        problems.push({
          blockIndex: i,
          issueId: b.issueId,
          reason: 'Browser SHA-256 mismatch — block content was altered!',
          expected: computed.slice(0, 16) + '…',
          actual: String(claimedHash || '').slice(0, 16) + '…'
        });
      }
    }
    return {
      valid: problems.length === 0,
      totalBlocks: blocks.length,
      problems,
      checkedAt: new Date().toISOString()
    };
  }

  async function refreshAll() {
    try {
      const [stateRes, ledgerRes, merkleRes] = await Promise.all([
        fetch('/api/state'),
        fetch('/api/ledger'),
        fetch('/api/merkle')
      ]);
      state.serverData = await stateRes.json();
      const ledgerJson = await ledgerRes.json();
      state.merkleData = await merkleRes.json();
      state.rawBlocks = ledgerJson.blocks || [];
      state.clientAudit = await runClientVerification(state.rawBlocks);
    } catch (err) {
      if (!state.serverData) {
        showToast('Offline — showing cached view when available.');
        return;
      }
    }
    renderAll();
    if (state.openIssueId) {
      renderIssueDetail(state.openIssueId, false);
    }
  }

  function applyTranslations() {
    document.querySelectorAll('[data-i18n]').forEach(el => {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
      el.placeholder = t(el.getAttribute('data-i18n-placeholder'));
    });
    // Populate category filter select
    const catFilter = $('catFilter');
    const prev = catFilter.value || 'all';
    catFilter.innerHTML = `<option value="all">${esc(t('allCategories'))}</option>` +
      CATEGORY_META.map(c => `<option value="${c.id}">${c.icon} ${esc(tCat(c.id))}</option>`).join('');
    catFilter.value = prev;
    renderCategoryPicker();
    renderStatusPills();
    updateRoleDisplay();
    if (state.serverData) renderAll();
  }

  function updateRoleDisplay() {
    const p = activeProfile();
    $('roleSelect').value = state.roleKey;
    $('activeRoleDesc').textContent = p.label;
    if (state.roleKey === 'volunteer') {
      $('volunteerToggle').checked = true;
    }
    if (!$('reporterNameInput').value && state.roleKey !== 'official') {
      $('reporterNameInput').placeholder = p.name;
    }
  }

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    const target = $(`view-${tab}`);
    if (target) target.classList.add('active');
    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === tab);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderIntegrityIndicators() {
    if (!state.serverData) return;
    const srv = state.serverData.integrity;
    const cli = state.clientAudit;
    const anc = state.serverData.anchorCheck;
    const anchorOk = !anc || !anc.hasAnchor || anc.valid;
    const allGood = srv.valid && (!cli || cli.valid) && anchorOk;

    const pill = $('integrityPill');
    pill.classList.toggle('bad', !allGood);
    $('integrityPillText').textContent = allGood
      ? `Chain Verified (${srv.totalBlocks} blocks)`
      : `TAMPER DETECTED (${srv.issues.length || 1})`;

    const banner = $('tamperBanner');
    banner.style.display = allGood ? 'none' : 'flex';
    $('tamperBannerText').textContent = `⚠️ Integrity Alert: Unauthorized edit detected in public ledger (${srv.issues.length} fault(s)).`;
    $('bannerRestoreBtn').style.display = srv.hasTamperBackup ? 'inline-block' : 'none';
    $('restoreTamperBtn').style.display = srv.hasTamperBackup ? 'inline-flex' : 'none';
  }

  function renderKpis() {
    const s = state.serverData?.summary;
    if (!s) return;
    const cards = [
      { label: 'Total Sealed', val: s.total, cls: '' },
      { label: 'Disputed Closures', val: s.disputed, cls: 'danger' },
      { label: 'Overdue / SLA Breach', val: s.overdue, cls: 'warn' },
      { label: 'Pending Fix Check', val: s.pendingVerification, cls: 'amber' },
      { label: 'Verified Fixed', val: s.verifiedClosed, cls: 'good' }
    ];
    $('kpiGrid').innerHTML = cards.map(c => `
      <div class="kpi-card ${c.cls}">
        <div class="label">${esc(c.label)}</div>
        <div class="value">${c.val}</div>
      </div>
    `).join('');
  }

  function renderStatusPills() {
    const keys = ['ALL', 'DISPUTED', 'ESCALATED', 'PENDING_VERIFICATION', 'OPEN', 'VERIFIED_CLOSED'];
    $('statusPills').innerHTML = keys.map(k => `
      <button type="button" class="filter-pill ${state.statusFilter === k ? 'active' : ''}" data-status="${k}">
        ${esc(tStatus(k))}
      </button>
    `).join('');
    $('statusPills').querySelectorAll('button').forEach(btn => {
      btn.addEventListener('click', () => {
        state.statusFilter = btn.getAttribute('data-status');
        renderStatusPills();
        renderIssues();
      });
    });
  }

  function filteredIssues() {
    const list = state.serverData?.issues || [];
    const q = state.search.trim().toLowerCase();
    return list.filter(item => {
      if (state.statusFilter === 'OPEN') {
        if (!['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'].includes(item.status)) return false;
      } else if (state.statusFilter !== 'ALL' && item.status !== state.statusFilter) {
        return false;
      }
      if (state.catFilter !== 'all' && item.category !== state.catFilter) return false;
      if (q) {
        const hay = `${item.id} ${item.title} ${item.description} ${item.village} ${item.mandal} ${item.department}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function statusPinColor(status) {
    if (status === 'DISPUTED') return '#b91c1c';
    if (status === 'ESCALATED') return '#d97706';
    if (status === 'PENDING_VERIFICATION') return '#c2410c';
    if (status === 'VERIFIED_CLOSED') return '#16a34a';
    return '#1d4ed8';
  }

  function villageMapBaseMarkup() {
    return `
      <rect width="100" height="62" fill="#e6eddd"/>
      <!-- Fields -->
      <rect x="3" y="4" width="28" height="20" rx="2" fill="#d3e4bf"/>
      <rect x="70" y="34" width="27" height="24" rx="2" fill="#d8e5c5"/>
      <rect x="4" y="40" width="22" height="19" rx="2" fill="#cfe0bc"/>
      <!-- Canal / Lake -->
      <path d="M58 0 Q64 16 74 25 T98 30" fill="none" stroke="#93c5fd" stroke-width="3.2" opacity="0.8"/>
      <ellipse cx="78" cy="14" rx="9" ry="6" fill="#93c5fd" opacity="0.72"/>
      <!-- Roads -->
      <path d="M0 32 Q32 28 52 34 T100 31" fill="none" stroke="#9ca3af" stroke-width="2.4"/>
      <path d="M48 0 L48 62" fill="none" stroke="#cbd5e1" stroke-width="2"/>
      <path d="M22 31 L30 62" fill="none" stroke="#cbd5e1" stroke-width="1.3"/>
      <!-- Village Cluster Labels -->
      <text x="11" y="13" font-size="2.6" fill="#3f6212" font-weight="700">North Fields</text>
      <text x="48" y="29" text-anchor="middle" font-size="2.8" fill="#1e293b" font-weight="800">Rampur Gram</text>
      <text x="48" y="54" text-anchor="middle" font-size="2.4" fill="#334155" font-weight="700">Lakshmapur</text>
      <text x="82" y="49" text-anchor="middle" font-size="2.4" fill="#334155" font-weight="700">Kondapur</text>
      <text x="78" y="15" text-anchor="middle" font-size="2.1" fill="#1e3a8a" font-weight="700">Lake</text>
    `;
  }

  function renderVillageMap(issues) {
    const svg = $('villageMapSvg');
    $('mapPinCount').textContent = `${issues.length} pinned issue(s)`;
    const pins = issues.map(i => {
      const cx = Math.max(5, Math.min(95, Number(i.gps.mapX || 50)));
      const cy = Math.max(6, Math.min(56, (Number(i.gps.mapY || 50) * 0.62)));
      const col = statusPinColor(i.status);
      return `
        <g class="map-pin" data-id="${esc(i.id)}" style="cursor:pointer;">
          <circle cx="${cx}" cy="${cy}" r="3.6" fill="${col}" opacity="0.24"/>
          <circle cx="${cx}" cy="${cy}" r="2.2" fill="${col}" stroke="#ffffff" stroke-width="0.6"/>
          <text x="${cx}" y="${cy - 3.3}" text-anchor="middle" font-size="2.2" fill="#0f172a" font-weight="800">${esc(i.id.replace('GS-', '#'))}</text>
        </g>
      `;
    }).join('');
    svg.innerHTML = villageMapBaseMarkup() + pins;
    svg.querySelectorAll('.map-pin').forEach(pin => {
      pin.addEventListener('click', () => openIssueDetail(pin.getAttribute('data-id')));
    });
  }

  function renderPickerMap() {
    const svg = $('pickerMapSvg');
    const cx = Math.max(4, Math.min(96, state.gps.mapX));
    const cy = Math.max(5, Math.min(57, state.gps.mapY * 0.62));
    svg.innerHTML = villageMapBaseMarkup() + `
      <g>
        <circle cx="${cx}" cy="${cy}" r="4.5" fill="#dc2626" opacity="0.22"/>
        <circle cx="${cx}" cy="${cy}" r="2.4" fill="#dc2626" stroke="#fff" stroke-width="0.7"/>
        <text x="${cx}" y="${cy - 4}" text-anchor="middle" font-size="2.5" fill="#991b1b" font-weight="800">PIN</text>
      </g>
    `;
  }

  function renderIssues() {
    const list = filteredIssues();
    if (state.showMap) renderVillageMap(list);

    if (list.length === 0) {
      $('issueGrid').innerHTML = `<div class="empty-state" style="grid-column:1/-1;">No complaints match this filter. Try another category or tap <strong>Report Problem</strong>.</div>`;
      return;
    }

    $('issueGrid').innerHTML = list.map(i => {
      const catIcon = CATEGORY_META.find(c => c.id === i.category)?.icon || '📌';
      const imgUrl = i.beforePhoto ? `/uploads/${encodeURIComponent(i.beforePhoto.filename)}` : '';
      const slaClass = i.isOverdue ? 'danger' : (i.slaProgressPct >= 75 ? 'warn' : '');
      const slaText = i.status === 'VERIFIED_CLOSED'
        ? `Resolved & Verified (${i.verificationCount}/${i.requiredVerifications})`
        : (i.isOverdue ? `OVERDUE by ${i.overdueDays}d (SLA ${i.slaDays}d)` : `Day ${i.ageDays} / ${i.slaDays}d SLA`);

      return `
        <article class="issue-card" data-id="${esc(i.id)}">
          <div class="issue-media">
            ${imgUrl ? `<img src="${imgUrl}" alt="${esc(i.title)}" loading="lazy" />` : `<div style="height:100%;display:flex;align-items:center;justify-content:center;font-size:2.4rem;background:#e6ede0;">${catIcon}</div>`}
            <div class="issue-media-badges">
              <span class="badge badge-${esc(i.status)}">${esc(tStatus(i.status))}</span>
              <span class="badge ${i.anonymous ? 'badge-anon' : 'badge-dark'}">
                ${i.viaChannel === 'SMS' ? '📩 SMS' : (i.anonymous ? '🕵️ Anonymous' : esc(i.id))}
              </span>
            </div>
          </div>
          <div class="issue-body">
            <div class="issue-meta">
              <span>${catIcon} ${esc(tCat(i.category))} · ${esc(i.village)}</span>
              <span>Lvl ${i.escalationLevel}: ${esc(i.escalationLabel.split(' ')[0])}</span>
            </div>
            <h3 class="issue-title">${esc(i.title)}</h3>
            <p class="issue-desc">${esc(i.description)}</p>
            <div class="sla-bar-wrap">
              <div class="sla-label ${i.isOverdue ? 'overdue' : ''}">
                <span>${esc(slaText)}</span>
                <span>▲ ${i.upvoteCount} · ${i.status === 'PENDING_VERIFICATION' ? `✓ ${i.verificationCount}/${i.requiredVerifications}` : (i.disputeCount ? `⚠ ${i.disputeCount} dispute` : `${i.history.length} blocks`)}</span>
              </div>
              <div class="progress ${slaClass}"><span style="width:${i.slaProgressPct}%"></span></div>
            </div>
          </div>
          <div class="issue-footer">
            <span>${esc(i.id)} · ${esc(i.department)}</span>
            <span class="hash-tag">SHA256: ${esc(i.latestHash.slice(0, 8))}…</span>
          </div>
        </article>
      `;
    }).join('');

    $('issueGrid').querySelectorAll('.issue-card').forEach(card => {
      card.addEventListener('click', () => openIssueDetail(card.getAttribute('data-id')));
    });
  }

  function renderScorecard() {
    if (!state.serverData) return;
    const { summary, departmentStats } = state.serverData;
    $('funnelGrid').innerHTML = summary.escalationFunnel.map(f => `
      <div class="funnel-step">
        <div class="step-num">Level ${f.level}</div>
        <div class="step-name">${esc(f.label)}</div>
        <div class="step-count">${f.count}</div>
        <div style="font-size:0.74rem;color:var(--text-soft);">active grievance(s)</div>
      </div>
    `).join('');

    $('deptTableBody').innerHTML = departmentStats.map(d => {
      const cls = d.trustScore >= 75 ? 'score-good' : (d.trustScore >= 50 ? 'score-mid' : 'score-bad');
      return `
        <tr>
          <td><strong>${esc(d.department)}</strong></td>
          <td>${d.total}</td>
          <td style="color:var(--brand-mid);font-weight:700;">${d.verifiedClosed}</td>
          <td style="color:var(--danger);font-weight:700;">${d.disputed}</td>
          <td style="color:var(--saffron);font-weight:700;">${d.overdue}</td>
          <td><span class="score-pill ${cls}">${d.trustScore}/100</span></td>
        </tr>
      `;
    }).join('');
  }

  function renderAudit() {
    if (!state.serverData) return;
    const srv = state.serverData.integrity;
    const cli = state.clientAudit || { valid: true, totalBlocks: 0, problems: [] };
    const tamperedIndices = new Set([
      ...srv.issues.map(x => x.blockIndex),
      ...cli.problems.map(x => x.blockIndex)
    ]);

    $('verifySummaryGrid').innerHTML = `
      <div class="verify-box ${srv.valid ? '' : 'invalid'}">
        <h3>${srv.valid ? '✅ Server Hash & Photo Check: INTACT' : '❌ Server Check: TAMPERING DETECTED'}</h3>
        <p>${srv.totalBlocks} blocks &amp; all evidence files checked on disk. ${srv.valid ? 'No edits, deletions, or photo swaps found.' : `${srv.issues.length} integrity violation(s) found.`}</p>
        <div style="font-family:var(--mono);font-size:0.72rem;margin-top:6px;">HEAD: ${esc((srv.headHash || '').slice(0, 24))}…</div>
      </div>
      <div class="verify-box ${cli.valid ? '' : 'invalid'}">
        <h3>${cli.valid ? '✅ Independent Browser Check: INTACT' : '❌ Browser Check: TAMPERING DETECTED'}</h3>
        <p>Your own browser independently recomputed SHA-256 across all ${cli.totalBlocks} blocks using Web Crypto API (zero trust in server).</p>
        <div style="font-family:var(--mono);font-size:0.72rem;margin-top:6px;">${cli.valid ? 'Every prevHash link & digest matches.' : `${cli.problems.length} block hash mismatch(es)!`}</div>
      </div>
    `;

    const allViolations = [...srv.issues];
    if (allViolations.length > 0) {
      $('tamperDetails').innerHTML = `
        <div style="background:#fef2f2;border:1px solid #fca5a5;border-radius:12px;padding:12px;font-size:0.83rem;color:#7f1d1d;">
          <strong>🚨 Forensic Tamper Report:</strong>
          <ul style="margin:6px 0 0;padding-left:18px;">
            ${allViolations.map(v => `<li><strong>Block #${v.blockIndex}</strong> (${esc(v.issueId || 'SYSTEM')}): ${esc(v.reason)} — Expected <code>${esc(v.expected)}</code>, Found <code>${esc(v.actual)}</code></li>`).join('')}
          </ul>
        </div>
      `;
    } else {
      $('tamperDetails').innerHTML = '';
    }

    // External Merkle Root Anchor Panel
    const mk = state.merkleData;
    const ac = mk?.anchorCheck || state.serverData.anchorCheck;
    const shareRootText = encodeURIComponent(
      `[GramSatya Daily Anchor]\nBlocks: ${mk?.blockCount || srv.totalBlocks}\nMerkle Root: ${mk?.merkleRoot || state.serverData.merkleRoot}\nHead Hash: ${srv.headHash}\nPublish this root publicly so no server admin can rewrite village history.`
    );
    $('merkleAnchorBox').innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">
        <div>
          <h3>⚓ External Merkle Root Anchoring</h3>
          <div style="font-size:0.8rem;color:#dcfce7;">
            ${ac?.hasAnchor ? (ac.valid ? `✅ ${esc(ac.message)}` : `❌ ${esc(ac.message)}`) : 'Publish a daily snapshot root externally (WhatsApp group / newspaper / GitHub) to block full-database replacement.'}
          </div>
        </div>
        <a class="btn btn-sm" style="background:#dcfce7;color:#14532d;" target="_blank" rel="noopener" href="https://wa.me/?text=${shareRootText}">📲 Publish Root</a>
      </div>
      <div class="anchor-root">MERKLE ROOT: ${esc(mk?.merkleRoot || state.serverData.merkleRoot || '')}</div>
      <div style="font-size:0.74rem;color:#bbf7d0;">Published Snapshots: ${(mk?.anchors || []).length} · Current Leaves: ${mk?.blockCount || srv.totalBlocks}</div>
    `;

    $('anchorList').innerHTML = (mk?.anchors || []).slice(0, 5).map(a => `
      <div class="anchor-item">
        <div>
          <strong>Snapshot #${a.anchorIndex}</strong> · ${a.blockCount} blocks · <span style="color:var(--text-soft);">${esc(a.channel)}</span>
          <div style="font-family:var(--mono);font-size:0.71rem;color:var(--brand);">${esc(a.merkleRoot.slice(0, 26))}…</div>
        </div>
        <span style="font-size:0.73rem;color:var(--text-soft);">${esc(a.timestamp.slice(0, 16).replace('T', ' '))}</span>
      </div>
    `).join('');

    const blocksReversed = [...state.rawBlocks].reverse();
    $('blockList').innerHTML = blocksReversed.map(b => {
      const isBad = tamperedIndices.has(b.index);
      const summary = b.payload?.title || b.payload?.reason || b.payload?.note || b.payload?.network || '';
      return `
        <div class="block-card ${isBad ? 'tampered' : ''}">
          <div class="block-head">
            <div>
              <strong>Block #${b.index}</strong> · <span class="hash-tag">${esc(b.type)}</span>
              ${b.issueId && b.issueId !== 'SYSTEM' ? `<span style="margin-left:6px;font-weight:700;color:var(--brand);">${esc(b.issueId)}</span>` : ''}
              ${isBad ? `<span class="badge badge-DISPUTED" style="margin-left:6px;">TAMPERED</span>` : ''}
            </div>
            <span style="font-size:0.74rem;color:var(--text-soft);">${esc(b.actorRole)} · ${esc((b.timestamp || '').slice(0, 16).replace('T', ' '))}</span>
          </div>
          ${summary ? `<div style="color:var(--text);">${esc(summary)}</div>` : ''}
          <div class="block-hashes">
            <div>prev: ${esc(b.prevHash || '')}</div>
            <div>hash: <strong>${esc(b.hash || '')}</strong></div>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderCategoryPicker() {
    $('catPicker').innerHTML = CATEGORY_META.map(c => `
      <button type="button" class="cat-btn ${state.selectedCategory === c.id ? 'active' : ''}" data-cat="${c.id}">
        <span class="cat-icon">${c.icon}</span>
        <span>${esc(tCat(c.id))}</span>
      </button>
    `).join('');
    $('catPicker').querySelectorAll('button').forEach(btn => {
      btn.addEventListener('click', () => {
        state.selectedCategory = btn.getAttribute('data-cat');
        renderCategoryPicker();
        updateLiveHashPreview();
      });
    });
  }

  function renderAll() {
    renderIntegrityIndicators();
    renderKpis();
    renderIssues();
    renderScorecard();
    renderAudit();
  }

  async function updateLiveHashPreview() {
    const draft = {
      category: state.selectedCategory,
      title: $('issueTitle').value.trim(),
      description: $('issueDesc').value.trim(),
      village: $('villageInput').value.trim(),
      gps: state.gps,
      anonymous: $('anonToggle').checked,
      photoHash: state.photoHash
    };
    const digest = await sha256Hex(stableStringify(draft));
    $('liveHashPreview').textContent = `SHA-256: ${digest}`;
  }

  // Client-side image compression for weak 2G/3G village networks
  async function compressImageFile(file) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = dataUrl;
    });
    const maxDim = 960;
    let { width, height } = img;
    if (width > maxDim || height > maxDim) {
      if (width > height) {
        height = Math.round((height * maxDim) / width);
        width = maxDim;
      } else {
        width = Math.round((width * maxDim) / height);
        height = maxDim;
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, width, height);
    const compressedUrl = canvas.toDataURL('image/jpeg', 0.74);
    const base64 = compressedUrl.split(',')[1] || '';
    const binaryStr = atob(base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
    const digest = await sha256Hex(bytes);
    return {
      dataUrl: compressedUrl,
      hash: digest,
      origKB: Math.round(file.size / 1024),
      compKB: Math.round(bytes.length / 1024)
    };
  }

  // Voice-to-Text (Web Speech API)
  function toggleVoiceInput() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      $('voiceHint').textContent = 'Voice API not supported in this browser — use Chrome/Edge or keyboard mic.';
      showToast('Use your phone keyboard mic or Chrome/Edge for voice input.');
      return;
    }
    if (state.isListening && state.recognition) {
      state.recognition.stop();
      return;
    }
    const rec = new SpeechRec();
    rec.lang = window.GRAMSATYA_I18N[state.lang]?.speechLocale || 'en-IN';
    rec.continuous = false;
    rec.interimResults = true;
    state.recognition = rec;
    const baseText = $('issueDesc').value ? $('issueDesc').value.trim() + ' ' : '';

    rec.onstart = () => {
      state.isListening = true;
      $('voiceBtn').classList.add('listening');
      $('voiceBtnText').textContent = t('listeningBtn');
      $('voiceHint').textContent = `Locale: ${rec.lang}`;
    };
    rec.onresult = ev => {
      let transcript = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        transcript += ev.results[i][0].transcript;
      }
      $('issueDesc').value = baseText + transcript;
      if (!$('issueTitle').value.trim() && transcript.length > 5) {
        $('issueTitle').value = transcript.slice(0, 62);
      }
      updateLiveHashPreview();
    };
    rec.onerror = ev => {
      $('voiceHint').textContent = `Mic note: ${ev.error}`;
    };
    rec.onend = () => {
      state.isListening = false;
      $('voiceBtn').classList.remove('listening');
      $('voiceBtnText').textContent = t('speakBtn');
    };
    rec.start();
  }

  // Issue Detail Modal
  function openIssueDetail(issueId) {
    state.openIssueId = issueId;
    renderIssueDetail(issueId, true);
    $('detailModal').classList.add('open');
  }

  function closeIssueDetail() {
    state.openIssueId = null;
    $('detailModal').classList.remove('open');
  }

  function renderIssueDetail(issueId, scrollTop) {
    const issue = (state.serverData?.issues || []).find(i => i.id === issueId);
    if (!issue) return closeIssueDetail();
    const prof = activeProfile();
    const isOfficial = prof.role === 'official';
    const levels = state.serverData?.escalationLevels || ['Gram Panchayat', 'Mandal', 'District', 'State'];

    $('detailTitle').textContent = `${issue.id} · ${issue.title}`;

    const beforeUrl = issue.beforePhoto ? `/uploads/${encodeURIComponent(issue.beforePhoto.filename)}` : null;
    const afterUrl = issue.afterPhoto ? `/uploads/${encodeURIComponent(issue.afterPhoto.filename)}` : null;

    const evidenceHtml = (beforeUrl && afterUrl) ? (
      state.baMode === 'slider' ? `
        <div class="ba-wrap">
          <div class="ba-stage" id="baStage">
            <img src="${beforeUrl}" alt="Before evidence" />
            <div class="ba-after-clip" id="baClip">
              <img src="${afterUrl}" alt="After evidence" />
            </div>
            <div class="ba-divider" id="baDivider"><div class="ba-knob">↔</div></div>
            <span class="ba-tag left">BEFORE</span>
            <span class="ba-tag right">AFTER (Claimed)</span>
            <input id="baRange" class="ba-range" type="range" min="0" max="100" value="50" aria-label="Slide to compare before and after photos" />
          </div>
          <div class="ba-bar">
            <span>Drag slider to spot fake repairs · <span class="hash-tag">before:${esc(issue.beforePhoto.photoHash.slice(0, 8))}</span> <span class="hash-tag">after:${esc(issue.afterPhoto.photoHash.slice(0, 8))}</span></span>
            <button id="baToggleBtn" type="button" class="btn btn-secondary btn-sm" style="min-height:28px;padding:3px 9px;font-size:0.74rem;">Side-by-Side</button>
          </div>
        </div>
      ` : `
        <div>
          <div class="evidence-grid two">
            <div class="evidence-card">
              <img src="${beforeUrl}" alt="Before evidence" />
              <div class="cap"><strong>BEFORE</strong> · <span class="hash-tag">${esc(issue.beforePhoto.photoHash.slice(0, 12))}…</span></div>
            </div>
            <div class="evidence-card">
              <img src="${afterUrl}" alt="After evidence" />
              <div class="cap"><strong>AFTER (Claimed)</strong> · <span class="hash-tag">${esc(issue.afterPhoto.photoHash.slice(0, 12))}…</span></div>
            </div>
          </div>
          <div style="text-align:right;margin-top:6px;">
            <button id="baToggleBtn" type="button" class="btn btn-secondary btn-sm" style="min-height:28px;padding:3px 9px;font-size:0.74rem;">Switch to Slider</button>
          </div>
        </div>
      `
    ) : `
      <div class="evidence-grid">
        ${beforeUrl ? `
          <div class="evidence-card">
            <img src="${beforeUrl}" alt="Before evidence" />
            <div class="cap">
              <strong>BEFORE (Reported Evidence)</strong><br/>
              <span class="hash-tag">img: ${esc(issue.beforePhoto.photoHash.slice(0, 14))}…</span>
            </div>
          </div>` : ''}
      </div>
    `;

    const ladderHtml = `
      <div>
        <div style="font-size:0.78rem;font-weight:700;color:var(--text-soft);margin-bottom:6px;">ESCALATION LADDER (AUTO-ESCALATES ON SLA BREACH / DISPUTE)</div>
        <div class="ladder">
          ${levels.map((lbl, idx) => {
            const cls = idx < issue.escalationLevel ? 'done' : (idx === issue.escalationLevel ? 'current' : '');
            return `<div class="ladder-step ${cls}">L${idx}<br/>${esc(lbl.split(' ')[0])}</div>`;
          }).join('')}
        </div>
      </div>
    `;

    const whatsappText = encodeURIComponent(
      `[GramSatya Alert] ${issue.id}: ${issue.title}\nVillage: ${issue.village}, ${issue.district}\nStatus: ${issue.status} (Level ${issue.escalationLevel}: ${issue.escalationLabel})\nGPS: ${issue.gps.lat.toFixed(5)}, ${issue.gps.lng.toFixed(5)}\nHash Proof: ${issue.latestHash.slice(0, 16)}…\nNo official can delete this record.`
    );

    const actionsHtml = isOfficial ? `
      <div class="action-box">
        <strong>🏛️ Official View (Append-Only — Edit/Delete Disabled)</strong>
        <div style="font-size:0.8rem;color:var(--text-muted);">You cannot edit, delete, or directly close this complaint. To request closure, attach an "After" proof photo — 3 independent villagers must verify it.</div>
        <form id="officialForm" style="display:flex;flex-direction:column;gap:8px;">
          <select id="offStatus" style="padding:9px;border-radius:8px;border:1px solid var(--border-strong);background:#fff;">
            <option value="ACKNOWLEDGED">Acknowledge Receipt</option>
            <option value="IN_PROGRESS">Mark Work In Progress</option>
            <option value="PENDING_VERIFICATION">Submit Fix Proof (Requires 3 Villager Checks)</option>
          </select>
          <textarea id="offNote" required placeholder="Official action note / contractor / work order ref..." style="min-height:66px;padding:9px;border-radius:8px;border:1px solid var(--border-strong);"></textarea>
          <div style="font-size:0.78rem;color:var(--text-soft);">Optional/Required for closure — attach "After" proof photo:</div>
          <input id="offPhoto" type="file" accept="image/*" />
          <button type="submit" class="btn btn-primary btn-sm">Append Official Update Block</button>
        </form>
      </div>
    ` : `
      <div class="action-box">
        <strong>👥 Citizen &amp; Community Verification Actions</strong>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="btnUpvote" type="button" class="btn btn-secondary btn-sm">▲ I Face This Too (${issue.upvoteCount})</button>
          ${(issue.status === 'PENDING_VERIFICATION' || issue.status === 'DISPUTED') ? `
            <button id="btnVerify" type="button" class="btn btn-primary btn-sm">✅ Verify Fixed (${issue.verificationCount}/${issue.requiredVerifications})</button>
          ` : ''}
          ${issue.status !== 'VERIFIED_CLOSED' ? `
            <button id="btnEscalate" type="button" class="btn btn-warn btn-sm">⬆️ Escalate Office</button>
          ` : ''}
          <button id="btnRti" type="button" class="btn btn-ghost btn-sm">📄 Generate RTI / Notice</button>
          <button id="btnReceipt" type="button" class="btn btn-ghost btn-sm">🧾 Proof Receipt</button>
          <a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="https://wa.me/?text=${whatsappText}">📲 Share WhatsApp</a>
        </div>
        ${issue.status !== 'VERIFIED_CLOSED' ? `
          <form id="disputeForm" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
            <input id="disputeReason" type="text" placeholder="Fake closure or incomplete work? Explain why to dispute..." style="flex:1;min-width:200px;padding:8px 10px;border-radius:8px;border:1px solid #fca5a5;" />
            <button type="submit" class="btn btn-danger btn-sm">🚩 Dispute / Flag</button>
          </form>
        ` : `<div style="font-size:0.82rem;color:var(--brand);font-weight:700;">✅ Independently verified fixed by ${issue.verificationCount} villagers!</div>`}
      </div>
    `;

    const timelineHtml = `
      <div>
        <div style="font-size:0.78rem;font-weight:700;color:var(--text-soft);margin-bottom:8px;">IMMUTABLE AUDIT TIMELINE (${issue.history.length} SEALED BLOCKS)</div>
        <div class="timeline">
          ${[...issue.history].reverse().map(b => {
            const p = b.payload || {};
            const msg = p.reason || p.note || p.description || '';
            return `
              <div class="tl-item type-${esc(b.type)}">
                <div><strong>${esc(b.type)}</strong> · <span style="color:var(--text-soft);">${esc(b.actorRole)} · ${esc((b.timestamp || '').slice(0, 16).replace('T', ' '))}</span></div>
                ${msg ? `<div style="color:var(--text-muted);margin-top:2px;">${esc(msg)}</div>` : ''}
                <div class="hash-tag" style="display:inline-block;margin-top:3px;">Block #${b.index} · ${esc(b.hash.slice(0, 14))}…</div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;

    $('detailBody').innerHTML = `
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <span class="badge badge-${esc(issue.status)}">${esc(tStatus(issue.status))}</span>
        <span class="badge badge-dark">${esc(issue.department)}</span>
        ${issue.anonymous ? `<span class="badge badge-anon">🕵️ Anonymous Whistleblower</span>` : `<span style="font-size:0.8rem;color:var(--text-soft);">Reported by ${esc(issue.reporterLabel)}</span>`}
        ${issue.viaVolunteer ? `<span class="badge" style="background:#e0f2fe;color:#0369a1;">Via ${esc(issue.volunteerLabel || 'Volunteer')}</span>` : ''}
      </div>

      <p style="margin:0;font-size:0.92rem;color:var(--text);">${esc(issue.description)}</p>

      <div style="font-size:0.8rem;color:var(--text-muted);display:flex;flex-wrap:wrap;gap:12px;">
        <span>📍 ${esc(issue.village)}, ${esc(issue.mandal)}, ${esc(issue.district)}, ${esc(issue.state)}</span>
        <span style="font-family:var(--mono);">${issue.gps.lat.toFixed(5)}° N, ${issue.gps.lng.toFixed(5)}° E</span>
      </div>

      ${evidenceHtml}
      ${ladderHtml}
      ${actionsHtml}
      ${timelineHtml}
    `;

    if (scrollTop) $('detailBody').parentElement.scrollTop = 0;

    // Before / After Slider interaction
    const baRange = $('baRange');
    if (baRange) {
      baRange.addEventListener('input', e => {
        const pct = Number(e.target.value);
        $('baClip').style.clipPath = `inset(0 0 0 ${pct}%)`;
        $('baDivider').style.left = `${pct}%`;
      });
    }
    const baToggleBtn = $('baToggleBtn');
    if (baToggleBtn) {
      baToggleBtn.addEventListener('click', () => {
        state.baMode = state.baMode === 'slider' ? 'grid' : 'slider';
        renderIssueDetail(issue.id, false);
      });
    }

    // Bind actions
    const receiptBtn = $('btnReceipt');
    if (receiptBtn) {
      receiptBtn.addEventListener('click', () => openReceiptModal(issue.id));
    }
    const upvoteBtn = $('btnUpvote');
    if (upvoteBtn) {
      upvoteBtn.addEventListener('click', async () => {
        const res = await fetch(`/api/issues/${issue.id}/upvote`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ actorToken: prof.token })
        });
        const data = await res.json();
        if (!res.ok) return showToast(data.error || 'Could not upvote.');
        showToast('Confirmed! Your support block is sealed on the ledger.');
        await refreshAll();
      });
    }

    const verifyBtn = $('btnVerify');
    if (verifyBtn) {
      verifyBtn.addEventListener('click', async () => {
        const res = await fetch(`/api/issues/${issue.id}/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ actorToken: prof.token, actorRole: prof.role, note: `Verified on ground by ${prof.label}.` })
        });
        const data = await res.json();
        if (!res.ok) return showToast(data.error || 'Verification failed.');
        showToast('Verification block sealed! Switch villager roles to reach 3/3 closure.');
        await refreshAll();
      });
    }

    const escBtn = $('btnEscalate');
    if (escBtn) {
      escBtn.addEventListener('click', async () => {
        const res = await fetch(`/api/issues/${issue.id}/escalate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ actorToken: prof.token, actorRole: prof.role, reason: `Escalated by ${prof.label} due to delay.` })
        });
        const data = await res.json();
        if (!res.ok) return showToast(data.error || 'Escalation failed.');
        showToast('Escalated to next government level!');
        await refreshAll();
      });
    }

    const rtiBtn = $('btnRti');
    if (rtiBtn) {
      rtiBtn.addEventListener('click', () => openRtiModal(issue.id));
    }

    const disputeForm = $('disputeForm');
    if (disputeForm) {
      disputeForm.addEventListener('submit', async ev => {
        ev.preventDefault();
        const reason = $('disputeReason').value.trim();
        if (reason.length < 5) return showToast('Please briefly explain why the work is incomplete.');
        const res = await fetch(`/api/issues/${issue.id}/dispute`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ actorToken: prof.token, actorRole: prof.role, reason })
        });
        const data = await res.json();
        if (!res.ok) return showToast(data.error || 'Dispute failed.');
        showToast('Dispute sealed! Issue flagged and auto-escalated.');
        await refreshAll();
      });
    }

    const officialForm = $('officialForm');
    if (officialForm) {
      officialForm.addEventListener('submit', async ev => {
        ev.preventDefault();
        const status = $('offStatus').value;
        const note = $('offNote').value.trim();
        const file = $('offPhoto').files[0];
        let photoDataUrl = null;
        if (file) {
          const comp = await compressImageFile(file);
          photoDataUrl = comp.dataUrl;
        }
        const res = await fetch(`/api/issues/${issue.id}/official-update`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status,
            note,
            officialId: prof.token,
            officialName: prof.name,
            photoDataUrl
          })
        });
        const data = await res.json();
        if (!res.ok) return showToast(data.error || 'Could not append update.');
        showToast('Official update block appended (old history untouched).');
        await refreshAll();
      });
    }
  }

  async function openRtiModal(issueId) {
    const res = await fetch(`/api/issues/${issueId}/rti`);
    const data = await res.json();
    $('rtiPre').textContent = data.text || 'Could not generate RTI draft.';
    $('rtiPre').dataset.issueId = issueId;
    $('rtiModal').classList.add('open');
  }

  async function openReceiptModal(issueId) {
    const issue = (state.serverData?.issues || []).find(i => i.id === issueId);
    const res = await fetch(`/api/merkle/proof/${issueId}`);
    const proof = await res.json();
    if (!issue || !res.ok) return showToast('Could not fetch Merkle proof receipt.');
    const waReceipt = encodeURIComponent(
      `[GramSatya Receipt] ${issue.id}\nIssue: ${issue.title}\nBlock: #${proof.blockIndex}\nLeaf SHA-256: ${proof.leafHash}\nMerkle Root: ${proof.merkleRoot}\nKeep this receipt to verify the complaint was never edited or deleted.`
    );
    $('receiptBody').innerHTML = `
      <div class="receipt-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <div>
            <strong style="font-size:1.05rem;color:var(--brand);">✅ Sealed Grievance Receipt</strong><br/>
            <span style="font-size:0.78rem;color:var(--text-soft);">${esc(issue.village)}, ${esc(issue.mandal)}, ${esc(issue.district)} · ${esc(issue.createdAt.slice(0, 10))}</span>
          </div>
          <span class="badge badge-${esc(issue.status)}">${esc(issue.id)}</span>
        </div>
        <p style="margin:10px 0 0;"><strong>${esc(issue.title)}</strong></p>
        <div class="receipt-grid">
          <div><strong>BLOCK INDEX :</strong> #${proof.blockIndex} (of ${proof.totalBlocks})</div>
          <div><strong>LEAF HASH   :</strong> ${esc(proof.leafHash)}</div>
          <div><strong>MERKLE ROOT :</strong> ${esc(proof.merkleRoot)}</div>
          <div><strong>PROOF STEPS :</strong> ${proof.proof.length} sibling hash(es)</div>
          <div><strong>PHOTO HASH  :</strong> ${esc(issue.beforePhoto ? issue.beforePhoto.photoHash : 'No photo attached')}</div>
        </div>
        <div style="margin-top:10px;font-size:0.78rem;color:var(--text-muted);">
          Save or print this receipt. Even if an entire database server is replaced later, this Merkle Root proves your exact complaint existed unchanged.
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;" class="no-print">
        <button id="printReceiptBtn" type="button" class="btn btn-primary btn-sm">🖨️ Print / Save PDF</button>
        <a class="btn btn-secondary btn-sm" target="_blank" rel="noopener" href="https://wa.me/?text=${waReceipt}">📲 Share Receipt on WhatsApp</a>
      </div>
    `;
    $('receiptModal').classList.add('open');
    $('printReceiptBtn').addEventListener('click', () => window.print());
  }

  // Event Wiring
  function bindEvents() {
    $('brandHome').addEventListener('click', () => switchTab('feed'));
    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
    });
    $('heroReportBtn').addEventListener('click', () => switchTab('report'));
    $('integrityPill').addEventListener('click', () => switchTab('audit'));
    $('bannerInspectBtn').addEventListener('click', () => switchTab('audit'));

    $('langSelect').value = state.lang;
    $('langSelect').addEventListener('change', e => {
      state.lang = e.target.value;
      localStorage.setItem('gs_lang', state.lang);
      applyTranslations();
    });

    $('roleSelect').addEventListener('change', e => {
      state.roleKey = e.target.value;
      localStorage.setItem('gs_role', state.roleKey);
      updateRoleDisplay();
      if (state.openIssueId) renderIssueDetail(state.openIssueId, false);
      showToast(`Switched view to ${activeProfile().label}`);
    });

    $('netToggleBtn').addEventListener('click', async () => {
      state.simulatedOffline = !state.simulatedOffline;
      renderNetworkStatus();
      if (!isEffectivelyOffline()) {
        await syncOfflineQueue();
      } else {
        showToast('Offline simulation ON — new reports will queue safely on device.');
      }
    });
    window.addEventListener('online', () => { renderNetworkStatus(); syncOfflineQueue(); });
    window.addEventListener('offline', renderNetworkStatus);
    $('syncQueueBtn').addEventListener('click', syncOfflineQueue);

    // PWA One-Tap Install Button
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      $('installAppBtn').style.display = 'inline-flex';
    });
    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      $('installAppBtn').style.display = 'none';
      showToast('GramSatya installed on your device!');
    });
    $('installAppBtn').addEventListener('click', async () => {
      if (!state.deferredInstallPrompt) {
        return showToast('Use browser menu (⋮) → Install app / Add to Home screen.');
      }
      state.deferredInstallPrompt.prompt();
      const choice = await state.deferredInstallPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        $('installAppBtn').style.display = 'none';
      }
      state.deferredInstallPrompt = null;
    });

    $('searchInput').addEventListener('input', e => {
      state.search = e.target.value;
      renderIssues();
    });
    $('catFilter').addEventListener('change', e => {
      state.catFilter = e.target.value;
      renderIssues();
    });
    $('toggleMapBtn').addEventListener('click', () => {
      state.showMap = !state.showMap;
      $('mapPanel').style.display = state.showMap ? 'block' : 'none';
      if (state.showMap) renderVillageMap(filteredIssues());
    });

    // Picker Map click
    $('pickerMapSvg').addEventListener('click', ev => {
      const rect = ev.currentTarget.getBoundingClientRect();
      const xPct = Math.max(5, Math.min(95, ((ev.clientX - rect.left) / rect.width) * 100));
      const yPct = Math.max(6, Math.min(94, ((ev.clientY - rect.top) / rect.height) * 100));
      state.gps = {
        lat: Number((17.136 + (100 - yPct) * 0.00012).toFixed(5)),
        lng: Number((79.618 + xPct * 0.00012).toFixed(5)),
        accuracyM: 8,
        mapX: Number(xPct.toFixed(1)),
        mapY: Number(yPct.toFixed(1))
      };
      $('gpsDisplay').textContent = `${state.gps.lat.toFixed(5)}° N, ${state.gps.lng.toFixed(5)}° E (pinned on map)`;
      renderPickerMap();
      updateLiveHashPreview();
    });

    $('captureGpsBtn').addEventListener('click', () => {
      if (!navigator.geolocation) return showToast('GPS unavailable — tap the village map to drop a pin.');
      navigator.geolocation.getCurrentPosition(
        pos => {
          state.gps = {
            lat: Number(pos.coords.latitude.toFixed(5)),
            lng: Number(pos.coords.longitude.toFixed(5)),
            accuracyM: Math.round(pos.coords.accuracy || 10),
            mapX: 48,
            mapY: 42
          };
          $('gpsDisplay').textContent = `${state.gps.lat}° N, ${state.gps.lng}° E (±${state.gps.accuracyM}m)`;
          renderPickerMap();
          updateLiveHashPreview();
          showToast('Live GPS captured!');
        },
        () => showToast('GPS permission denied — tap the map instead to place your pin.')
      );
    });

    $('voiceBtn').addEventListener('click', toggleVoiceInput);

    ['issueTitle', 'issueDesc', 'villageInput', 'anonToggle'].forEach(id => {
      $(id).addEventListener('input', updateLiveHashPreview);
      $(id).addEventListener('change', updateLiveHashPreview);
    });

    $('anonToggle').addEventListener('change', () => {
      $('reporterNameWrap').style.display = $('anonToggle').checked ? 'none' : 'block';
    });

    $('photoInput').addEventListener('change', async ev => {
      const file = ev.target.files[0];
      if (!file) return;
      try {
        const comp = await compressImageFile(file);
        state.photoDataUrl = comp.dataUrl;
        state.photoHash = comp.hash;
        $('photoPreview').src = comp.dataUrl;
        $('photoPreview').style.display = 'inline-block';
        $('photoMeta').textContent = `Compressed ${comp.origKB} KB → ${comp.compKB} KB (2G/3G ready) · SHA-256: ${comp.hash.slice(0, 16)}…`;
        updateLiveHashPreview();
      } catch {
        showToast('Could not process image file.');
      }
    });

    $('reportForm').addEventListener('submit', async ev => {
      ev.preventDefault();
      const prof = activeProfile();
      const payload = {
        category: state.selectedCategory,
        title: $('issueTitle').value.trim(),
        description: $('issueDesc').value.trim(),
        village: $('villageInput').value.trim(),
        mandal: $('mandalInput').value.trim(),
        district: $('districtInput').value.trim(),
        state: $('stateInput').value,
        gps: state.gps,
        language: state.lang,
        anonymous: $('anonToggle').checked,
        viaVolunteer: $('volunteerToggle').checked,
        reporterLabel: $('reporterNameInput').value.trim() || prof.name,
        volunteerLabel: $('volunteerToggle').checked ? prof.name : null,
        actorToken: prof.token,
        photoDataUrl: state.photoDataUrl,
        clientOfflineId: `off-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      };

      if (isEffectivelyOffline()) {
        await saveToOfflineQueue(payload);
        showToast('Saved offline safely! Will auto-seal when internet returns.');
        $('reportForm').reset();
        state.photoDataUrl = null;
        state.photoHash = null;
        $('photoPreview').style.display = 'none';
        switchTab('feed');
        return;
      }

      const res = await fetch('/api/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) return showToast(data.error || 'Failed to submit report.');

      showToast(`Sealed as ${data.issueId} in Block #${data.block.index}!`);
      $('reportForm').reset();
      $('villageInput').value = payload.village;
      $('mandalInput').value = payload.mandal;
      $('districtInput').value = payload.district;
      $('stateInput').value = payload.state;
      $('photoPreview').style.display = 'none';
      $('photoMeta').textContent = t('photoHint');
      state.photoDataUrl = null;
      state.photoHash = null;
      await refreshAll();
      switchTab('feed');
      openIssueDetail(data.issueId);
    });

    // Audit controls
    $('runVerifyBtn').addEventListener('click', async () => {
      await refreshAll();
      showToast(state.serverData?.integrity?.valid && state.clientAudit?.valid
        ? 'All blocks & evidence hashes verified intact!'
        : 'TAMPERING DETECTED! Check forensic report below.');
    });

    $('publishAnchorBtn').addEventListener('click', async () => {
      const res = await fetch('/api/merkle/anchor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'Public Village Board / WhatsApp', note: `Snapshot published by ${activeProfile().label}` })
      });
      const data = await res.json();
      if (!res.ok) return showToast(data.error || 'Cannot anchor.');
      showToast(`Anchored Snapshot #${data.anchor.anchorIndex} (${data.anchor.blockCount} blocks)!`);
      await refreshAll();
    });

    $('runAutoEscBtn').addEventListener('click', async () => {
      const res = await fetch('/api/system/auto-escalate', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) return showToast('Could not run escalation sweep.');
      showToast(data.escalatedCount > 0
        ? `Auto-escalated ${data.escalatedCount} overdue complaint(s)!`
        : 'SLA Watchdog checked all issues — escalation levels are up to date.');
      await refreshAll();
    });

    $('smsForm').addEventListener('submit', async ev => {
      ev.preventDefault();
      const message = $('smsText').value.trim();
      const senderPhone = $('smsPhone').value.trim();
      const res = await fetch('/api/ingest/sms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, senderPhone })
      });
      const data = await res.json();
      if (!res.ok) return showToast(data.error || 'Invalid SMS format.');
      showToast(`SMS sealed as ${data.issueId} (${data.parsed.category} · ${data.parsed.village})!`);
      await refreshAll();
      switchTab('feed');
      openIssueDetail(data.issueId);
    });

    $('simulateTamperBtn').addEventListener('click', async () => {
      const res = await fetch('/api/demo/tamper', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) return showToast(data.error || 'Failed.');
      showToast(`Simulated edit on Block #${data.tamperedBlockIndex} — watch hash check catch it!`);
      await refreshAll();
    });

    const doRestore = async () => {
      const res = await fetch('/api/demo/restore', { method: 'POST' });
      if (res.ok) {
        showToast('Verified backup restored — chain is intact again!');
        await refreshAll();
      }
    };
    $('restoreTamperBtn').addEventListener('click', doRestore);
    $('bannerRestoreBtn').addEventListener('click', doRestore);

    $('resetDemoBtn').addEventListener('click', async () => {
      const res = await fetch('/api/demo/reset', { method: 'POST' });
      if (res.ok) {
        showToast('Reset to fresh village demo ledger.');
        await refreshAll();
      }
    });

    $('exportJsonBtn').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state.rawBlocks, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'gramsatya-raw-ledger.json';
      a.click();
      URL.revokeObjectURL(url);
    });

    // Modals
    $('closeDetailBtn').addEventListener('click', closeIssueDetail);
    $('detailModal').addEventListener('click', e => { if (e.target === $('detailModal')) closeIssueDetail(); });
    $('closeRtiBtn').addEventListener('click', () => $('rtiModal').classList.remove('open'));
    $('rtiModal').addEventListener('click', e => { if (e.target === $('rtiModal')) $('rtiModal').classList.remove('open'); });
    $('closeReceiptBtn').addEventListener('click', () => $('receiptModal').classList.remove('open'));
    $('receiptModal').addEventListener('click', e => { if (e.target === $('receiptModal')) $('receiptModal').classList.remove('open'); });
    $('printRtiBtn').addEventListener('click', () => window.print());
    $('copyRtiBtn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('rtiPre').textContent);
        showToast('RTI letter copied to clipboard!');
      } catch {
        showToast('Select text to copy.');
      }
    });
    $('downloadRtiBtn').addEventListener('click', () => {
      const id = $('rtiPre').dataset.issueId || 'issue';
      const blob = new Blob([$('rtiPre').textContent], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `RTI-${id}.txt`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  async function init() {
    bindEvents();
    applyTranslations();
    renderPickerMap();
    renderNetworkStatus();
    await loadOfflineQueue();
    await refreshAll();
    updateLiveHashPreview();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  init();
})();
