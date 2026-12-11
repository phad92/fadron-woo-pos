const state = {
  products: [],
  cart: [],
  pricesIncludeTax: true,
  activeShiftId: null,
  activeCashier: null,
  authRequired: false,
  isIdleLocked: false,
  cashiers: [],
  openingFloatMinor: 0,
  csrfToken: '',
};

const IDLE_LOCK_MS = 5 * 60 * 1000;
let idleTimer = null;

function resetIdleTimer() {
  clearTimeout(idleTimer);
  if (state.authRequired && state.activeCashier && !state.isIdleLocked) {
    idleTimer = setTimeout(() => lockTerminal(), IDLE_LOCK_MS);
  }
}

for (const evName of ['pointerdown', 'keydown', 'touchstart']) {
  document.addEventListener(evName, resetIdleTimer, { passive: true });
}

// Theme toggle (persisted in localStorage)
const themeBtn = document.getElementById('theme-toggle-btn');
const SUN_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line></svg>';
const MOON_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>';

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeBtn.innerHTML = theme === 'light' ? MOON_ICON : SUN_ICON;
  const label = theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode';
  themeBtn.title = label;
  themeBtn.setAttribute('aria-label', label);
  localStorage.setItem('woopos_theme', theme);
}
applyTheme(localStorage.getItem('woopos_theme') || 'dark');
themeBtn.addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
});

const moneyFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const fmt = (minor) => `GHS ${moneyFormatter.format((Number(minor) || 0) / 100)}`;

function formatHumanDate(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd || 'Unknown';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  if (typeof el.showPopover === 'function') {
    if (!el.matches(':popover-open')) el.showPopover();
  } else {
    el.style.display = 'block';
  }
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    if (typeof el.hidePopover === 'function' && el.matches(':popover-open')) {
      el.hidePopover();
    } else {
      el.style.display = 'none';
    }
  }, 3500);
}

async function api(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(state.csrfToken ? { 'X-CSRF-Token': state.csrfToken } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers,
  });
  const data = await res.json();
  if (data && typeof data.csrfToken === 'string') {
    state.csrfToken = data.csrfToken;
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function computeLineTax(unitPriceMinor, qty, discountMinor = 0, taxClass = 'standard') {
  const subtotal = unitPriceMinor * qty;
  const base = Math.max(0, subtotal - discountMinor);
  if (taxClass === 'exempt' || taxClass === 'zero-rate' || base === 0) {
    return { net: base, nhil: 0, getfund: 0, vat: 0, total: base };
  }
  if (state.pricesIncludeTax) {
    const approxNet = Math.round(base / 1.2);
    const nhil = Math.round(approxNet * 0.025);
    const getfund = Math.round(approxNet * 0.025);
    const vat = Math.round(approxNet * 0.15);
    const net = base - nhil - getfund - vat;
    return { net, nhil, getfund, vat, total: base };
  }
  const net = base;
  const nhil = Math.round(net * 0.025);
  const getfund = Math.round(net * 0.025);
  const vat = Math.round(net * 0.15);
  const total = net + nhil + getfund + vat;
  return { net, nhil, getfund, vat, total };
}

let selectedCategory = 'ALL';

function renderCategoryChips() {
  const wrap = document.getElementById('category-chips');
  if (!wrap) return;
  const cats = Array.from(
    new Set(state.products.map((p) => (p.category || '').trim()).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));

  const allCats = ['ALL', ...cats];
  if (selectedCategory !== 'ALL' && !cats.includes(selectedCategory)) {
    selectedCategory = 'ALL';
  }
  wrap.innerHTML = '';
  for (const cat of allCats) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = cat === selectedCategory ? 'cat-chip is-active' : 'cat-chip';
    chip.textContent = cat === 'ALL' ? 'All' : cat;
    chip.addEventListener('click', () => {
      selectedCategory = cat;
      renderCategoryChips();
      renderProducts(document.getElementById('product-search').value);
    });
    wrap.appendChild(chip);
  }
}

function renderProducts(filter = '') {
  const grid = document.getElementById('product-grid');
  const q = filter.trim().toLowerCase();
  const filtered = state.products.filter((p) => {
    if (selectedCategory !== 'ALL' && (p.category || '').trim() !== selectedCategory) {
      return false;
    }
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      p.sku.toLowerCase().includes(q) ||
      p.barcode.toLowerCase().includes(q)
    );
  });

  const regSort = document.getElementById('register-sort')?.value || 'name-asc';
  const list = [...filtered].sort((a, b) => {
    if (regSort === 'name-desc') return b.name.localeCompare(a.name);
    if (regSort === 'price-asc') return a.priceMinor - b.priceMinor;
    if (regSort === 'price-desc') return b.priceMinor - a.priceMinor;
    if (regSort === 'stock-asc') {
      const sa = a.stockQuantity === null ? Number.MAX_SAFE_INTEGER : a.stockQuantity;
      const sb = b.stockQuantity === null ? Number.MAX_SAFE_INTEGER : b.stockQuantity;
      return sa - sb;
    }
    return a.name.localeCompare(b.name);
  });

  if (list.length === 0) {
    grid.innerHTML = '<div class="empty-state">No matching products found.</div>';
    return;
  }

  grid.innerHTML = '';
  for (const p of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'product-card';

    if (p.imageUrl) {
      const img = document.createElement('img');
      img.className = 'product-thumb';
      img.src = p.imageUrl;
      img.alt = p.name;
      img.loading = 'lazy';
      btn.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = 'product-thumb-fallback';
      ph.setAttribute('aria-hidden', 'true');
      ph.textContent = p.name
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() || '')
        .join('');
      btn.appendChild(ph);
    }

    const nameEl = document.createElement('div');
    nameEl.className = 'product-name';
    nameEl.textContent = p.name;

    const skuEl = document.createElement('div');
    skuEl.className = 'product-sku';
    skuEl.textContent = `${p.sku || 'NO-SKU'}${p.stockQuantity !== null ? ` · Stock: ${p.stockQuantity}` : ''}`;

    if (p.manageStock && p.stockQuantity !== null && p.stockQuantity <= 5) {
      const stockBadge = document.createElement('span');
      stockBadge.className = p.stockQuantity <= 0 ? 'badge badge-danger stock-badge' : 'badge badge-warn stock-badge';
      stockBadge.textContent = p.stockQuantity <= 0 ? 'Out of stock' : `Low stock (${p.stockQuantity})`;
      btn.appendChild(stockBadge);
    }

    const priceEl = document.createElement('div');
    priceEl.className = 'product-price mono';
    priceEl.textContent = fmt(p.priceMinor);

    btn.append(nameEl, skuEl, priceEl);
    btn.addEventListener('click', () => addToCart(p));
    grid.appendChild(btn);
  }
}

function addToCart(product) {
  const existing = state.cart.find(
    (c) => c.wcProductId === product.wcProductId && c.variationId === product.variationId,
  );
  if (existing) {
    existing.quantity += 1;
  } else {
    state.cart.push({
      wcProductId: product.wcProductId,
      variationId: product.variationId,
      sku: product.sku,
      name: product.name,
      unitPriceMinor: product.priceMinor,
      taxClass: product.taxClass,
      quantity: 1,
    });
  }
  renderCart();
}

function renderCart() {
  const container = document.getElementById('cart-items');
  let net = 0, nhil = 0, getfund = 0, vat = 0, total = 0;

  if (state.cart.length === 0) {
    container.innerHTML = '<div class="empty-state">Scan a barcode or tap a product to start a sale.</div>';
  } else {
    container.innerHTML = '';
    state.cart.forEach((item, idx) => {
      const line = computeLineTax(item.unitPriceMinor, item.quantity, 0, item.taxClass);
      net += line.net;
      nhil += line.nhil;
      getfund += line.getfund;
      vat += line.vat;
      total += line.total;

      const row = document.createElement('div');
      row.className = 'cart-row';
      row.innerHTML = `
        <div>
          <div class="cart-row-name"></div>
          <div class="cart-row-sub mono"></div>
        </div>
        <div class="qty-controls">
          <button type="button" class="qty-btn" data-op="dec">-</button>
          <span class="mono">${item.quantity}</span>
          <button type="button" class="qty-btn" data-op="inc">+</button>
        </div>
        <div class="cart-row-right">
          <div class="mono">${fmt(line.total)}</div>
          <button type="button" class="cart-remove-btn" data-op="remove" aria-label="Remove item" title="Remove item">×</button>
        </div>
      `;
      row.querySelector('.cart-row-name').textContent = item.name;
      row.querySelector('.cart-row-sub').textContent = `${fmt(item.unitPriceMinor)} each`;
      row.querySelector('[data-op="dec"]').addEventListener('click', () => {
        if (item.quantity > 1) item.quantity -= 1;
        else state.cart.splice(idx, 1);
        renderCart();
      });
      row.querySelector('[data-op="inc"]').addEventListener('click', () => {
        item.quantity += 1;
        renderCart();
      });
      row.querySelector('[data-op="remove"]').addEventListener('click', () => {
        state.cart.splice(idx, 1);
        renderCart();
      });
      container.appendChild(row);
    });
  }

  document.getElementById('sum-net').textContent = fmt(net);
  document.getElementById('sum-nhil').textContent = fmt(nhil);
  document.getElementById('sum-getfund').textContent = fmt(getfund);
  document.getElementById('sum-vat').textContent = fmt(vat);
  document.getElementById('sum-total').textContent = fmt(total);

  const chargeBtn = document.getElementById('charge-btn');
  chargeBtn.textContent = `Charge · ${fmt(total)}`;
  chargeBtn.disabled = state.cart.length === 0 || !state.activeShiftId;
  chargeBtn.dataset.totalMinor = String(total);
}

async function refreshState() {
  const data = await api('/api/state');
  if (data.csrfToken) state.csrfToken = data.csrfToken;
  state.products = data.products;
  state.lastCatalogueSyncAt = data.lastCatalogueSyncAt || null;
  state.pricesIncludeTax = data.pricesIncludeTax;
  state.activeShiftId = data.activeShiftId;
  state.recoverableShift = data.recoverableShift || null;
  state.shiftIntegrityError = Boolean(data.shiftIntegrityError);
  state.activeCashier = data.activeCashier || null;
  state.authRequired = Boolean(data.authRequired);
  state.cashiers = data.cashiers || [];

  const sbName = document.getElementById('sidebar-cashier-name');
  const sbRole = document.getElementById('sidebar-cashier-role');
  const sbAvatar = document.getElementById('sidebar-avatar');
  const isSupervisor = state.activeCashier?.role === 'supervisor' || state.activeCashier?.role === 'admin';
  for (const el of document.querySelectorAll('[data-supervisor-only]')) {
    el.hidden = !isSupervisor;
  }
  if (isSupervisor) {
    loadBackups().catch(() => {});
  }
  const activeTabBtn = document.querySelector('.tab-btn.is-active');
  if (!isSupervisor && activeTabBtn?.hasAttribute('data-supervisor-only')) {
    document.querySelector('.tab-btn[data-tab="register"]')?.click();
  }
  if (sbName && sbRole && sbAvatar) {
    if (state.activeCashier) {
      sbName.textContent = state.activeCashier.name;
      sbRole.textContent = state.activeCashier.role;
      sbAvatar.textContent = state.activeCashier.name
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() || '')
        .join('');
    } else {
      sbName.textContent = 'Locked';
      sbRole.textContent = '—';
      sbAvatar.textContent = '--';
    }
  }
  document.getElementById('outbox-pill').textContent = `Outbox: ${data.pendingOutbox} pending`;
  const lastSyncEl = document.getElementById('last-sync-pill');
  if (lastSyncEl) {
    lastSyncEl.textContent = data.lastCatalogueSyncAt
      ? `Sync: ${new Date(data.lastCatalogueSyncAt).toLocaleTimeString()}`
      : 'Sync: Never';
  }
  renderSetupChecklist(data);
  if (data.syncSettings) {
    const autoEl = document.getElementById('cfg-auto-sync');
    const outEl = document.getElementById('cfg-outbox-sec');
    const catEl = document.getElementById('cfg-catalogue-min');
    if (autoEl) autoEl.checked = Boolean(data.syncSettings.autoSyncEnabled);
    if (outEl) outEl.value = String(data.syncSettings.outboxIntervalSec ?? 30);
    if (catEl) catEl.value = String(data.syncSettings.catalogueIntervalMin ?? 5);
  }
  if (data.shopSettings) {
    state.cashierPaidOutLimitMinor = Number(data.shopSettings.cashierPaidOutLimitMinor ?? 5000);
    const snEl = document.getElementById('cfg-shop-name');
    const stEl = document.getElementById('cfg-shop-tin');
    const plEl = document.getElementById('cfg-paidout-limit');
    if (snEl && data.shopSettings.shopName) snEl.value = data.shopSettings.shopName;
    if (stEl) stEl.value = data.shopSettings.shopTin ?? '';
    if (plEl) plEl.value = (state.cashierPaidOutLimitMinor / 100).toFixed(2);
  }
  if (data.connectorSettings) {
    const urlEl = document.getElementById('cfg-wp-url');
    const secEl = document.getElementById('cfg-wp-secret');
    if (urlEl && data.connectorSettings.wpUrl) urlEl.value = data.connectorSettings.wpUrl;
    if (secEl) {
      secEl.placeholder = data.connectorSettings.hasHmacSecret
        ? 'Configured (leave blank to keep existing key)'
        : 'Enter terminal HMAC secret';
    }
  }
  if (data.graSettings) {
    const graUrlEl = document.getElementById('cfg-gra-url');
    const graKeyEl = document.getElementById('cfg-gra-key');
    if (graUrlEl && data.graSettings.graUrl) graUrlEl.value = data.graSettings.graUrl;
    if (graKeyEl) {
      graKeyEl.placeholder = data.graSettings.hasGraKey
        ? 'Configured (leave blank to keep existing key)'
        : 'Enter GRA security key';
    }
  }
  document.getElementById('shift-pill').textContent = state.shiftIntegrityError
    ? 'Shift: Integrity Error'
    : data.activeShiftId
      ? 'Shift: Open'
      : data.recoverableShift
        ? 'Shift: Pending Resume'
        : 'Shift: Closed';
  document.getElementById('open-shift-btn').disabled =
    Boolean(data.activeShiftId) || Boolean(data.recoverableShift) || state.shiftIntegrityError;
  const resumeBtn = document.getElementById('resume-shift-btn');
  resumeBtn.hidden = !data.recoverableShift || Boolean(data.activeShiftId) || state.shiftIntegrityError;
  document.getElementById('paid-out-btn').disabled = !data.activeShiftId;
  document.getElementById('close-shift-btn').disabled = !data.activeShiftId;
  document.getElementById('shift-details').textContent = state.shiftIntegrityError
    ? 'Multiple open shifts detected for this terminal. Supervisor reconciliation required.'
    : data.activeShiftId
      ? `Shift ${data.activeShiftId.slice(0, 8)} is currently open.`
      : data.recoverableShift
        ? `Previous shift ${data.recoverableShift.id.slice(0, 8)} is still open (${data.recoverableShift.requiresSupervisorOverride ? 'requires supervisor override' : 'ready to resume'}).`
        : 'No open shift. Open a shift with your starting float to begin selling.';

  renderCategoryChips();
  renderProducts(document.getElementById('product-search').value);
  renderCatalogPage();
  renderCart();

  const loginPage = document.getElementById('login-page');
  const posShell = document.getElementById('pos-shell');
  const authDialog = document.getElementById('auth-dialog');

  const populateCashiers = (sel) => {
    sel.innerHTML = '';
    for (const c of state.cashiers) {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = `${c.name} (${c.role})`;
      sel.appendChild(opt);
    }
  };

  if (state.authRequired && !state.activeCashier) {
    if (state.isIdleLocked) {
      loginPage.hidden = true;
      posShell.hidden = false;
      populateCashiers(document.getElementById('auth-cashier-select'));
      if (!authDialog.open) {
        document.getElementById('auth-pin-input').value = '';
        document.getElementById('auth-error').textContent = '';
        authDialog.showModal();
      }
    } else {
      if (authDialog.open) authDialog.close();
      posShell.hidden = true;
      loginPage.hidden = false;
      populateCashiers(document.getElementById('login-cashier-select'));
      document.getElementById('login-pin-input').value = '';
      document.getElementById('login-page-error').textContent = '';
      document.getElementById('login-pin-input').focus();
    }
  } else {
    if (authDialog.open) authDialog.close();
    loginPage.hidden = true;
    posShell.hidden = false;
    state.isIdleLocked = false;
    resetIdleTimer();
    loadSales().catch(() => {});
  }
}

let currentSalesFilter = 'ALL';
let cachedSales = [];
let salesPageSize = 15;
let salesPage = 1;
let salesSortKey = 'seq';
let salesSortDir = 'desc';

function renderPaginationBar(prefix, totalItems, page, pageSize, onPageChange) {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const pageInfo = document.getElementById(`${prefix}-page-info`);
  const prevBtn = document.getElementById(`${prefix}-prev-btn`);
  const nextBtn = document.getElementById(`${prefix}-next-btn`);
  const pageNumsEl = document.getElementById(`${prefix}-page-numbers`);
  if (pageInfo) pageInfo.textContent = `Page ${safePage} of ${totalPages} (${totalItems} items)`;
  if (prevBtn) prevBtn.disabled = safePage <= 1;
  if (nextBtn) nextBtn.disabled = safePage >= totalPages;

  if (pageNumsEl) {
    pageNumsEl.innerHTML = '';
    for (const token of getVisiblePageNumbers(safePage, totalPages)) {
      if (token === '...') {
        const span = document.createElement('span');
        span.className = 'page-ellipsis muted';
        span.textContent = '…';
        pageNumsEl.appendChild(span);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = token === safePage ? 'btn btn-primary btn-sm page-num-btn' : 'btn btn-ghost btn-sm page-num-btn';
        btn.textContent = String(token);
        btn.addEventListener('click', () => onPageChange(token));
        pageNumsEl.appendChild(btn);
      }
    }
  }
  return safePage;
}

function renderSalesTable() {
  const tbody = document.getElementById('sales-tbody');
  const q = (document.getElementById('sales-search')?.value || '').trim().toLowerCase();

  const counts = {
    ALL: cachedSales.length,
    PENDING: cachedSales.filter((s) => s.syncStatus === 'PENDING').length,
    SYNCED: cachedSales.filter((s) => s.syncStatus === 'SYNCED').length,
    QUARANTINED: cachedSales.filter((s) => s.syncStatus === 'FAILED' || s.syncStatus === 'QUARANTINED').length,
  };
  document.getElementById('cnt-sales-all').textContent = String(counts.ALL);
  document.getElementById('cnt-sales-pending').textContent = String(counts.PENDING);
  document.getElementById('cnt-sales-synced').textContent = String(counts.SYNCED);
  document.getElementById('cnt-sales-quarantined').textContent = String(counts.QUARANTINED);
  const retryQuarantinedBtn = document.getElementById('sales-retry-quarantined-btn');
  if (retryQuarantinedBtn) {
    retryQuarantinedBtn.hidden = counts.QUARANTINED === 0;
  }

  const todayStr = new Date().toDateString();
  const todaySales = cachedSales.filter((s) => s.createdAt && new Date(s.createdAt).toDateString() === todayStr);
  const todayTotalMinor = todaySales.reduce((acc, s) => acc + (s.totalMinor || 0), 0);
  const statTodayEl = document.getElementById('stat-sales-today');
  const statTodayCntEl = document.getElementById('stat-sales-today-cnt');
  const statPendingEl = document.getElementById('stat-sales-pending');
  const statSyncedEl = document.getElementById('stat-sales-synced');
  if (statTodayEl) statTodayEl.textContent = fmt(todayTotalMinor);
  if (statTodayCntEl) {
    statTodayCntEl.textContent = `${todaySales.length} completed ${todaySales.length === 1 ? 'sale' : 'sales'}`;
  }
  if (statPendingEl) statPendingEl.textContent = String(counts.PENDING);
  if (statSyncedEl) statSyncedEl.textContent = String(counts.SYNCED);

  const dateFrom = document.getElementById('sales-date-from')?.value || '';
  const dateTo = document.getElementById('sales-date-to')?.value || '';
  const statusSelect = document.getElementById('sales-status-select')?.value || 'ALL';
  const receiptFilter = (document.getElementById('sales-receipt-filter')?.value || '').trim().toLowerCase();
  const orderFilter = (document.getElementById('sales-order-filter')?.value || '').trim().toLowerCase();

  const activeAdvCount =
    (dateFrom ? 1 : 0) +
    (dateTo ? 1 : 0) +
    (statusSelect !== 'ALL' ? 1 : 0) +
    (receiptFilter ? 1 : 0) +
    (orderFilter ? 1 : 0);
  const activeCntBadge = document.getElementById('sales-active-filter-cnt');
  if (activeCntBadge) {
    activeCntBadge.textContent = String(activeAdvCount);
    activeCntBadge.hidden = activeAdvCount === 0;
  }

  const toLocalDateStr = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const filtered = cachedSales.filter((s) => {
    if (currentSalesFilter === 'PENDING' && s.syncStatus !== 'PENDING') return false;
    if (currentSalesFilter === 'SYNCED' && s.syncStatus !== 'SYNCED') return false;
    if (currentSalesFilter === 'QUARANTINED' && s.syncStatus !== 'FAILED' && s.syncStatus !== 'QUARANTINED') {
      return false;
    }
    if (statusSelect !== 'ALL' && s.syncStatus !== statusSelect) {
      return false;
    }
    if (dateFrom || dateTo) {
      const localDate = toLocalDateStr(s.createdAt);
      if (dateFrom && localDate < dateFrom) return false;
      if (dateTo && localDate > dateTo) return false;
    }
    if (receiptFilter && !s.receiptNumber.toLowerCase().includes(receiptFilter)) {
      return false;
    }
    if (orderFilter) {
      const ordStr = s.wcOrderId ? String(s.wcOrderId).toLowerCase() : '';
      if (!ordStr.includes(orderFilter)) return false;
    }
    if (q) {
      const matchRcpt = s.receiptNumber.toLowerCase().includes(q);
      const matchOrder = s.wcOrderId ? String(s.wcOrderId).includes(q) : false;
      if (!matchRcpt && !matchOrder) return false;
    }
    return true;
  });

  const dir = salesSortDir === 'asc' ? 1 : -1;
  const sorted = [...filtered].sort((a, b) => {
    if (salesSortKey === 'receipt') return a.receiptNumber.localeCompare(b.receiptNumber) * dir;
    if (salesSortKey === 'total') return (a.totalMinor - b.totalMinor) * dir;
    if (salesSortKey === 'status') return a.syncStatus.localeCompare(b.syncStatus) * dir;
    if (salesSortKey === 'time') return (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) * dir;
    return (a.receiptSeq - b.receiptSeq) * dir;
  });

  for (const btn of document.querySelectorAll('[data-sales-sort]')) {
    const ind = btn.querySelector('.sort-ind');
    if (!ind) continue;
    ind.textContent = btn.dataset.salesSort === salesSortKey ? (salesSortDir === 'asc' ? '▲' : '▼') : '';
  }

  salesPage = renderPaginationBar('sales', sorted.length, salesPage, salesPageSize, (next) => {
    salesPage = next;
    renderSalesTable();
  });

  if (sorted.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-state">No matching sales records.</td></tr>';
    return;
  }

  const start = (salesPage - 1) * salesPageSize;
  const pageItems = sorted.slice(start, start + salesPageSize);

  tbody.innerHTML = '';
  for (const s of pageItems) {
    const syncClass =
      s.syncStatus === 'SYNCED'
        ? 'badge-ok'
        : s.syncStatus === 'FAILED' || s.syncStatus === 'QUARANTINED'
          ? 'badge-danger'
          : 'badge-warn';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="mono">${s.receiptSeq}</td>
      <td class="mono">${s.receiptNumber}</td>
      <td class="mono">${fmt(s.totalMinor)}</td>
      <td class="sales-sync-cell"><span class="badge ${syncClass}">${s.syncStatus}</span></td>
      <td>${s.fiscalSdcId || s.fiscalStatus}</td>
      <td>${s.wcOrderId ? `#${s.wcOrderId}` : '—'}</td>
      <td>${new Date(s.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</td>
      <td>
        <button type="button" class="btn btn-ghost btn-sm" data-act="preview">Preview</button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="reprint">Reprint</button>
      </td>
    `;
    tr.querySelector('[data-act="preview"]').addEventListener('click', () => openReceiptPreview(s.id, false));
    if (s.quarantineReason) {
      const reasonEl = document.createElement('div');
      reasonEl.className = 'muted';
      reasonEl.style.cssText = 'font-size:11px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
      reasonEl.title = s.quarantineReason;
      reasonEl.textContent = s.quarantineReason;
      tr.querySelector('.sales-sync-cell')?.appendChild(reasonEl);
    }
    tr.querySelector('[data-act="reprint"]').addEventListener('click', async () => {
      await api(`/api/sales/${s.id}/reprint`, { method: 'POST' });
      showToast(`Reprinted ${s.receiptNumber} (no drawer kick)`);
      await openReceiptPreview(s.id, true);
    });
    tbody.appendChild(tr);
  }
}

function renderSetupChecklist(data) {
  const list = document.getElementById('setup-checklist');
  if (!list) return;
  const items = [
    { label: `Terminal ID configured (${data.terminalId || 'unknown'})`, ok: Boolean(data.terminalId) },
    { label: 'Cashier authenticated', ok: Boolean(data.activeCashier) },
    {
      label: data.lastCatalogueSyncAt
        ? `Catalogue synced (${new Date(data.lastCatalogueSyncAt).toLocaleString()})`
        : 'Catalogue synced',
      ok: Boolean(data.lastCatalogueSyncAt),
    },
    { label: `Printer configured (${data.printerName || 'None'})`, ok: Boolean(data.printerName) },
    { label: 'Active shift open for register', ok: Boolean(data.activeShiftId) },
  ];
  list.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');
    li.className = item.ok ? 'checklist-item is-ok' : 'checklist-item';
    li.textContent = `${item.ok ? '✓' : '○'} ${item.label}`;
    list.appendChild(li);
  }
}

function toLocalDateStr(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function renderDashboard() {
  const todayStr = new Date().toDateString();
  const weekCutoff = Date.now() - 7 * 24 * 3600 * 1000;

  const todaySales = cachedSales.filter((s) => s.createdAt && new Date(s.createdAt).toDateString() === todayStr);
  const weekSales = cachedSales.filter((s) => s.createdAt && new Date(s.createdAt).getTime() >= weekCutoff);
  const todayMinor = todaySales.reduce((a, s) => a + (s.totalMinor || 0), 0);
  const weekMinor = weekSales.reduce((a, s) => a + (s.totalMinor || 0), 0);
  const pendingCnt = cachedSales.filter((s) => s.syncStatus === 'PENDING').length;
  const syncedCnt = cachedSales.filter((s) => s.syncStatus === 'SYNCED').length;

  const lowStockItems = state.products.filter(
    (p) => p.manageStock && p.stockQuantity !== null && p.stockQuantity <= 5,
  );
  const outStockCnt = lowStockItems.filter((p) => p.stockQuantity <= 0).length;

  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  setText('dash-today-total', fmt(todayMinor));
  setText('dash-today-cnt', `${todaySales.length} completed ${todaySales.length === 1 ? 'sale' : 'sales'}`);
  setText('dash-week-total', fmt(weekMinor));
  setText('dash-week-cnt', `${weekSales.length} completed ${weekSales.length === 1 ? 'sale' : 'sales'}`);
  setText('dash-pending-cnt', String(pendingCnt));
  setText('dash-synced-cnt', `${syncedCnt} synced to WooCommerce`);
  setText('dash-low-stock', String(lowStockItems.length));
  setText('dash-out-stock', `${outStockCnt} out of stock`);

  const recentTbody = document.getElementById('dash-recent-sales');
  if (recentTbody) {
    const recent = [...cachedSales].reverse().slice(0, 5);
    if (recent.length === 0) {
      recentTbody.innerHTML = '<tr><td colspan="4" class="empty-state">No sales recorded yet.</td></tr>';
    } else {
      recentTbody.innerHTML = '';
      for (const s of recent) {
        const syncClass =
      s.syncStatus === 'SYNCED'
        ? 'badge-ok'
        : s.syncStatus === 'FAILED' || s.syncStatus === 'QUARANTINED'
          ? 'badge-danger'
          : 'badge-warn';
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td class="mono">${s.receiptNumber}</td>
          <td>${new Date(s.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</td>
          <td class="mono">${fmt(s.totalMinor)}</td>
          <td><span class="badge ${syncClass}">${s.syncStatus}</span></td>
        `;
        recentTbody.appendChild(tr);
      }
    }
  }

  const lowTbody = document.getElementById('dash-low-stock-tbody');
  if (lowTbody) {
    if (lowStockItems.length === 0) {
      lowTbody.innerHTML = '<tr><td colspan="3" class="empty-state">All tracked products are well stocked.</td></tr>';
    } else {
      lowTbody.innerHTML = '';
      for (const p of [...lowStockItems].sort((a, b) => a.stockQuantity - b.stockQuantity).slice(0, 8)) {
        const tr = document.createElement('tr');
        const badgeClass = p.stockQuantity <= 0 ? 'badge-danger' : 'badge-warn';
        tr.innerHTML = `
          <td class="dash-prod-name"></td>
          <td class="mono dash-prod-sku"></td>
          <td><span class="badge ${badgeClass}">${p.stockQuantity}</span></td>
        `;
        tr.querySelector('.dash-prod-name').textContent = p.name;
        tr.querySelector('.dash-prod-sku').textContent = p.sku || 'NO-SKU';
        lowTbody.appendChild(tr);
      }
    }
  }
}

async function loadDashboardAnalytics() {
  if (!state.activeCashier) return;
  const data = await api('/api/dashboard/analytics');
  const avgEl = document.getElementById('dash-avg-basket');
  const unitsEl = document.getElementById('dash-units-sold');
  if (avgEl) avgEl.textContent = fmt(data.summary?.avgBasketMinor || 0);
  if (unitsEl) unitsEl.textContent = `${data.summary?.totalUnitsSold || 0} units sold (${data.summary?.totalOrders || 0} orders)`;

  const topTbody = document.getElementById('dash-top-products-tbody');
  if (topTbody) {
    const items = data.topProducts || [];
    if (items.length === 0) {
      topTbody.innerHTML = '<tr><td colspan="4" class="empty-state">No product sales recorded yet.</td></tr>';
    } else {
      const maxUnits = Math.max(1, ...items.map((x) => x.unitsSold || 0));
      topTbody.innerHTML = '';
      items.forEach((p, idx) => {
        const pct = Math.round(((p.unitsSold || 0) / maxUnits) * 100);
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td class="mono">#${idx + 1}</td>
          <td>
            <div class="top-prod-name"></div>
            <div class="analytics-bar-track"><div class="analytics-bar-fill"></div></div>
          </td>
          <td class="mono">${p.unitsSold}</td>
          <td class="mono">${fmt(p.revenueMinor)}</td>
        `;
        tr.querySelector('.top-prod-name').textContent = p.name;
        tr.querySelector('.analytics-bar-fill').style.width = `${pct}%`;
        topTbody.appendChild(tr);
      });
    }
  }

  const mixEl = document.getElementById('dash-payment-mix');
  if (mixEl) {
    const mix = data.paymentMix || [];
    const totalMinor = mix.reduce((a, m) => a + (m.totalMinor || 0), 0);
    if (mix.length === 0 || totalMinor === 0) {
      mixEl.innerHTML = '<div class="muted">No payment data yet.</div>';
    } else {
      mixEl.innerHTML = '';
      for (const m of mix) {
        const pct = Math.round(((m.totalMinor || 0) / totalMinor) * 100);
        const row = document.createElement('div');
        row.className = 'analytics-row';
        row.innerHTML = `
          <div class="analytics-row-head">
            <span>${m.method === 'MOMO' ? 'Mobile Money' : 'Cash'} (${m.orders})</span>
            <span class="mono">${fmt(m.totalMinor)} (${pct}%)</span>
          </div>
          <div class="analytics-bar-track"><div class="analytics-bar-fill ${m.method === 'MOMO' ? 'is-momo' : ''}"></div></div>
        `;
        row.querySelector('.analytics-bar-fill').style.width = `${pct}%`;
        mixEl.appendChild(row);
      }
    }
  }

  const trendEl = document.getElementById('dash-daily-trend');
  if (trendEl) {
    const days = data.dailyTrend || [];
    if (days.length === 0) {
      trendEl.innerHTML = '<div class="muted">No sales in the last 7 days.</div>';
    } else {
      const maxDay = Math.max(1, ...days.map((d) => d.totalMinor || 0));
      trendEl.innerHTML = '<div class="muted"><strong>Last 7 Days</strong></div>';
      for (const d of days) {
        const pct = Math.round(((d.totalMinor || 0) / maxDay) * 100);
        const row = document.createElement('div');
        row.className = 'analytics-row';
        row.innerHTML = `
          <div class="analytics-row-head">
            <span>${formatHumanDate(d.day)} (${d.orders})</span>
            <span class="mono">${fmt(d.totalMinor)}</span>
          </div>
          <div class="analytics-bar-track"><div class="analytics-bar-fill"></div></div>
        `;
        row.querySelector('.analytics-bar-fill').style.width = `${pct}%`;
        trendEl.appendChild(row);
      }
    }
  }
}

function getFilteredReportSales() {
  const from = document.getElementById('report-date-from')?.value || '';
  const to = document.getElementById('report-date-to')?.value || '';
  return cachedSales.filter((s) => {
    if (!from && !to) return true;
    const d = toLocalDateStr(s.createdAt);
    if (from && d < from) return false;
    if (to && d > to) return false;
    return true;
  });
}

function renderReports() {
  const list = getFilteredReportSales();
  let gross = 0, net = 0, nhil = 0, getfund = 0, vat = 0, signed = 0, pendingGra = 0;
  const byDay = new Map();

  for (const s of list) {
    gross += s.totalMinor || 0;
    net += s.netMinor || 0;
    nhil += s.nhilMinor || 0;
    getfund += s.getfundMinor || 0;
    vat += s.vatMinor || 0;
    if (s.fiscalStatus === 'SIGNED') signed++;
    else pendingGra++;

    const dayKey = toLocalDateStr(s.createdAt) || 'Unknown';
    const cur = byDay.get(dayKey) || { count: 0, net: 0, nhil: 0, getfund: 0, vat: 0, gross: 0 };
    cur.count += 1;
    cur.net += s.netMinor || 0;
    cur.nhil += s.nhilMinor || 0;
    cur.getfund += s.getfundMinor || 0;
    cur.vat += s.vatMinor || 0;
    cur.gross += s.totalMinor || 0;
    byDay.set(dayKey, cur);
  }

  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  setText('report-tx-summary', `${list.length} ${list.length === 1 ? 'transaction' : 'transactions'}`);
  setText('rep-gross', fmt(gross));
  setText('rep-net', fmt(net));
  setText('rep-nhil', fmt(nhil));
  setText('rep-getfund', fmt(getfund));
  setText('rep-vat', fmt(vat));
  setText('rep-gra-ratio', `${signed} / ${pendingGra}`);

  const tbody = document.getElementById('report-daily-tbody');
  if (!tbody) return;
  const days = Array.from(byDay.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  if (days.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No sales in selected date range.</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const [day, agg] of days) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${formatHumanDate(day)}</td>
      <td class="mono">${agg.count}</td>
      <td class="mono">${fmt(agg.net)}</td>
      <td class="mono">${fmt(agg.nhil)}</td>
      <td class="mono">${fmt(agg.getfund)}</td>
      <td class="mono">${fmt(agg.vat)}</td>
      <td class="mono">${fmt(agg.gross)}</td>
    `;
    tbody.appendChild(tr);
  }
}

async function loadSales() {
  const { sales } = await api('/api/sales');
  cachedSales = sales;
  renderSalesTable();
  renderDashboard();
  renderReports();
  loadDashboardAnalytics().catch(() => {});
}

for (const pill of document.querySelectorAll('[data-sales-filter]')) {
  pill.addEventListener('click', () => {
    currentSalesFilter = pill.dataset.salesFilter || 'ALL';
    for (const p of document.querySelectorAll('[data-sales-filter]')) {
      p.classList.toggle('btn-primary', p === pill);
      p.classList.toggle('btn-ghost', p !== pill);
    }
    salesPage = 1;
    renderSalesTable();
  });
}
for (const btn of document.querySelectorAll('[data-sales-sort]')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.salesSort || 'seq';
    if (salesSortKey === key) {
      salesSortDir = salesSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      salesSortKey = key;
      salesSortDir = key === 'seq' || key === 'time' ? 'desc' : 'asc';
    }
    salesPage = 1;
    renderSalesTable();
  });
}
document.getElementById('sales-search')?.addEventListener('input', () => {
  salesPage = 1;
  renderSalesTable();
});
const salesFilterDialog = document.getElementById('sales-filter-dialog');
document.getElementById('open-sales-filters-btn')?.addEventListener('click', () => {
  salesFilterDialog?.showModal();
});
document.getElementById('sales-filter-close-btn')?.addEventListener('click', () => {
  salesFilterDialog?.close();
});
document.getElementById('sales-apply-filters')?.addEventListener('click', () => {
  salesPage = 1;
  renderSalesTable();
  salesFilterDialog?.close();
});
for (const id of ['sales-date-from', 'sales-date-to', 'sales-status-select', 'sales-receipt-filter', 'sales-order-filter']) {
  document.getElementById(id)?.addEventListener('input', () => {
    salesPage = 1;
    renderSalesTable();
  });
  document.getElementById(id)?.addEventListener('change', () => {
    salesPage = 1;
    renderSalesTable();
  });
}
document.getElementById('sales-clear-filters')?.addEventListener('click', () => {
  currentSalesFilter = 'ALL';
  for (const p of document.querySelectorAll('[data-sales-filter]')) {
    p.classList.toggle('btn-primary', p.dataset.salesFilter === 'ALL');
    p.classList.toggle('btn-ghost', p.dataset.salesFilter !== 'ALL');
  }
  for (const id of ['sales-search', 'sales-date-from', 'sales-date-to', 'sales-receipt-filter', 'sales-order-filter']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  const stEl = document.getElementById('sales-status-select');
  if (stEl) stEl.value = 'ALL';
  salesPage = 1;
  renderSalesTable();
  salesFilterDialog?.close();
});
document.getElementById('sales-page-size')?.addEventListener('change', (e) => {
  const val = Number(e.target.value);
  if (Number.isInteger(val) && val > 0) {
    salesPageSize = val;
    salesPage = 1;
    renderSalesTable();
  }
});
document.getElementById('sales-prev-btn')?.addEventListener('click', () => {
  if (salesPage > 1) {
    salesPage -= 1;
    renderSalesTable();
  }
});
document.getElementById('sales-next-btn')?.addEventListener('click', () => {
  salesPage += 1;
  renderSalesTable();
});
document.getElementById('sales-sync-btn')?.addEventListener('click', async () => {
  const res = await api('/api/sync', { method: 'POST' });
  showToast(`Sync complete: ${res.synced ?? 0} outbox items synced.`);
  await loadSales();
  await refreshState();
});

let catalogPageSize = 15;
let catalogPage = 1;
let catalogSortKey = 'name';
let catalogSortDir = 'asc';

function getVisiblePageNumbers(current, total) {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push('...');
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < total - 1) pages.push('...');
  pages.push(total);
  return pages;
}

function renderCatalogPage() {
  const tbody = document.getElementById('catalog-tbody');
  if (!tbody) return;

  const lowStockCount = state.products.filter(
    (p) => p.manageStock && p.stockQuantity !== null && p.stockQuantity > 0 && p.stockQuantity <= 5,
  ).length;
  const outOfStockCount = state.products.filter(
    (p) => p.manageStock && p.stockQuantity !== null && p.stockQuantity <= 0,
  ).length;

  document.getElementById('stat-active-products').textContent = String(state.products.length);
  document.getElementById('stat-low-stock').textContent = String(lowStockCount);
  document.getElementById('stat-out-of-stock').textContent = String(outOfStockCount);

  const syncEl = document.getElementById('catalog-sync-status');
  if (syncEl) {
    if (state.lastCatalogueSyncAt) {
      const parsed = new Date(state.lastCatalogueSyncAt);
      syncEl.textContent = Number.isNaN(parsed.getTime())
        ? `Synced (cursor: ${state.lastCatalogueSyncAt})`
        : `Last synced: ${parsed.toLocaleString()}`;
    } else if (state.products.length > 0) {
      syncEl.textContent = 'Local catalog loaded (click Sync Products to refresh)';
    } else {
      syncEl.textContent = 'Not synced with WooCommerce';
    }
  }

  const q = (document.getElementById('catalog-search')?.value || '').trim().toLowerCase();
  const filtered = q
    ? state.products.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q) ||
          p.barcode.toLowerCase().includes(q) ||
          (p.category || '').toLowerCase().includes(q),
      )
    : [...state.products];

  const dir = catalogSortDir === 'asc' ? 1 : -1;
  const list = [...filtered].sort((a, b) => {
    if (catalogSortKey === 'price') return (a.priceMinor - b.priceMinor) * dir;
    if (catalogSortKey === 'stock') {
      const sa = a.stockQuantity === null ? Number.MAX_SAFE_INTEGER : a.stockQuantity;
      const sb = b.stockQuantity === null ? Number.MAX_SAFE_INTEGER : b.stockQuantity;
      return (sa - sb) * dir;
    }
    if (catalogSortKey === 'sku') return (a.sku || '').localeCompare(b.sku || '') * dir;
    if (catalogSortKey === 'category') return (a.category || '').localeCompare(b.category || '') * dir;
    return a.name.localeCompare(b.name) * dir;
  });

  for (const btn of document.querySelectorAll('[data-catalog-sort]')) {
    const ind = btn.querySelector('.sort-ind');
    if (!ind) continue;
    ind.textContent = btn.dataset.catalogSort === catalogSortKey ? (catalogSortDir === 'asc' ? '▲' : '▼') : '';
  }

  catalogPage = renderPaginationBar('catalog', list.length, catalogPage, catalogPageSize, (next) => {
    catalogPage = next;
    renderCatalogPage();
  });

  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No matching products in local catalog.</td></tr>';
    return;
  }

  const start = (catalogPage - 1) * catalogPageSize;
  const pageItems = list.slice(start, start + catalogPageSize);

  tbody.innerHTML = '';
  for (const p of pageItems) {
    const tr = document.createElement('tr');
    const stockText =
      p.stockQuantity === null
        ? 'Untracked'
        : p.manageStock && p.stockQuantity <= 0
          ? 'Out of stock (0)'
          : p.manageStock && p.stockQuantity <= 5
            ? `Low (${p.stockQuantity})`
            : String(p.stockQuantity);
    const stockClass =
      p.manageStock && p.stockQuantity !== null && p.stockQuantity <= 0
        ? 'badge-danger'
        : p.manageStock && p.stockQuantity !== null && p.stockQuantity <= 5
          ? 'badge-warn'
          : 'badge-ok';

    tr.innerHTML = `
      <td>
        <div class="catalog-prod-cell">
          <span class="catalog-avatar"></span>
          <span class="catalog-prod-name"></span>
        </div>
      </td>
      <td class="mono">
        <div class="catalog-sku"></div>
        <div class="catalog-barcode muted"></div>
      </td>
      <td class="catalog-cat"></td>
      <td class="mono">${fmt(p.priceMinor)}</td>
      <td><span class="badge ${stockClass}">${stockText}</span></td>
      <td class="supervisor-only">
        ${p.manageStock && p.stockQuantity !== null ? '<button type="button" class="btn btn-ghost btn-sm adjust-stock-btn">Adjust</button>' : '<span class="muted">—</span>'}
      </td>
    `;
    const initials = p.name
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() || '')
      .join('');
    tr.querySelector('.catalog-avatar').textContent = initials || 'P';
    tr.querySelector('.catalog-prod-name').textContent = p.name;
    tr.querySelector('.catalog-sku').textContent = p.sku || 'NO-SKU';
    tr.querySelector('.catalog-barcode').textContent = p.barcode || '—';
    tr.querySelector('.catalog-cat').textContent = p.category || 'Uncategorized';
    const adjBtn = tr.querySelector('.adjust-stock-btn');
    if (adjBtn) {
      adjBtn.addEventListener('click', () => openStockAdjustDialog(p));
    }
    tbody.appendChild(tr);
  }
}

for (const btn of document.querySelectorAll('[data-catalog-sort]')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.catalogSort || 'name';
    if (catalogSortKey === key) {
      catalogSortDir = catalogSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      catalogSortKey = key;
      catalogSortDir = 'asc';
    }
    catalogPage = 1;
    renderCatalogPage();
  });
}

document.getElementById('catalog-search')?.addEventListener('input', () => {
  catalogPage = 1;
  renderCatalogPage();
});
document.getElementById('catalog-page-size')?.addEventListener('change', (e) => {
  const val = Number(e.target.value);
  if (Number.isInteger(val) && val > 0) {
    catalogPageSize = val;
    catalogPage = 1;
    renderCatalogPage();
  }
});
document.getElementById('catalog-prev-btn')?.addEventListener('click', () => {
  if (catalogPage > 1) {
    catalogPage -= 1;
    renderCatalogPage();
  }
});
document.getElementById('catalog-next-btn')?.addEventListener('click', () => {
  catalogPage += 1;
  renderCatalogPage();
});
document.getElementById('products-sync-btn')?.addEventListener('click', async () => {
  const res = await api('/api/sync', { method: 'POST' });
  showToast(`Sync complete: ${res.synced ?? 0} outbox items synced.`);
  await refreshState();
});

let cachedUsers = [];
let usersSortKey = 'surname';
let usersSortDir = 'asc';

function renderUsersTable() {
  const tbody = document.getElementById('users-tbody');
  if (cachedUsers.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No cashiers cached yet.</td></tr>';
    return;
  }

  const dir = usersSortDir === 'asc' ? 1 : -1;
  const sorted = [...cachedUsers].sort((a, b) => {
    if (usersSortKey === 'id') return a.id.localeCompare(b.id) * dir;
    if (usersSortKey === 'othernames') return (a.othernames || a.name).localeCompare(b.othernames || b.name) * dir;
    if (usersSortKey === 'phone') return (a.phone || '').localeCompare(b.phone || '') * dir;
    if (usersSortKey === 'role') return a.role.localeCompare(b.role) * dir;
    if (usersSortKey === 'status') return a.status.localeCompare(b.status) * dir;
    return (a.surname || '').localeCompare(b.surname || '') * dir;
  });

  for (const btn of document.querySelectorAll('[data-users-sort]')) {
    const ind = btn.querySelector('.sort-ind');
    if (!ind) continue;
    ind.textContent = btn.dataset.usersSort === usersSortKey ? (usersSortDir === 'asc' ? '▲' : '▼') : '';
  }

  tbody.innerHTML = '';
  for (const u of sorted) {
    const isLocked = u.lockedUntil && Date.parse(u.lockedUntil) > Date.now();
    const badgeClass = u.status === 'revoked' ? 'badge-danger' : isLocked ? 'badge-warn' : 'badge-ok';
    const statusLabel = u.status === 'revoked' ? 'REVOKED' : isLocked ? 'LOCKED' : 'ACTIVE';
    const nextStatus = u.status === 'revoked' ? 'active' : 'revoked';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="mono">${u.id}</td>
      <td>${u.surname || '—'}</td>
      <td>${u.othernames || u.name}</td>
      <td class="mono">${u.phone || '—'}</td>
      <td>${u.role}</td>
      <td><span class="badge ${badgeClass}">${statusLabel}</span></td>
      <td>
        <button type="button" class="btn btn-ghost btn-sm" data-act="edit">Edit</button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="toggle">${u.status === 'revoked' ? 'Activate' : isLocked ? 'Unlock' : 'Revoke'}</button>
      </td>
    `;
    tr.querySelector('[data-act="edit"]').addEventListener('click', () => {
      document.getElementById('edit-user-id').value = u.id;
      document.getElementById('user-surname').value = u.surname || '';
      document.getElementById('user-othernames').value = u.othernames || u.name || '';
      document.getElementById('user-phone').value = u.phone || '';
      document.getElementById('user-role').value = u.role === 'supervisor' ? 'supervisor' : 'cashier';
      const pinInput = document.getElementById('user-pin');
      pinInput.value = '';
      pinInput.required = false;
      pinInput.placeholder = 'Leave blank to keep PIN';
      document.getElementById('user-form-title').textContent = `Edit ${u.name}`;
      document.getElementById('user-dialog').showModal();
      document.getElementById('user-surname').focus();
    });
    tr.querySelector('[data-act="toggle"]').addEventListener('click', async () => {
      try {
        await api(`/api/users/${u.id}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: isLocked ? 'active' : nextStatus }),
        });
        showToast(`Updated ${u.name}.`);
        await loadUsers();
        await refreshState();
      } catch (err) {
        showToast(err.message);
      }
    });
    tbody.appendChild(tr);
  }
}

async function loadUsers() {
  const { users } = await api('/api/users');
  cachedUsers = users;
  renderUsersTable();
}

for (const btn of document.querySelectorAll('[data-users-sort]')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.usersSort || 'surname';
    if (usersSortKey === key) {
      usersSortDir = usersSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      usersSortKey = key;
      usersSortDir = 'asc';
    }
    renderUsersTable();
  });
}

document.getElementById('register-sort')?.addEventListener('change', () => {
  renderProducts(document.getElementById('product-search').value);
});

const receiptDialog = document.getElementById('receipt-dialog');
const receiptPrintBtn = document.getElementById('receipt-print-btn');
let activeReceiptSale = null;

document.getElementById('receipt-close-btn').addEventListener('click', () => receiptDialog.close());
document.getElementById('receipt-cancel-btn').addEventListener('click', () => receiptDialog.close());

async function triggerReceiptPrint() {
  if (!activeReceiptSale) return;
  try {
    const res = await api(`/api/sales/${activeReceiptSale.id}/reprint`, { method: 'POST' });
    if (res.printStatus === 'FAILED') {
      showToast(`Print failed: ${res.printError || 'Check printer in Hardware settings'}`);
      return;
    }
    const receiptNo = activeReceiptSale.receiptNumber;
    receiptDialog.close();
    showToast(`Sent ${receiptNo} to printer.`);
  } catch (err) {
    showToast(err.message || 'Failed to print receipt.');
  }
}

receiptPrintBtn.addEventListener('click', triggerReceiptPrint);
receiptDialog.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && document.activeElement?.id !== 'receipt-cancel-btn' && document.activeElement?.id !== 'receipt-close-btn') {
    e.preventDefault();
    triggerReceiptPrint();
  }
});

function padReceipt(left, right, width) {
  const maxL = Math.max(1, width - right.length - 1);
  const l = left.length > maxL ? left.slice(0, maxL) : left;
  const sp = Math.max(1, width - l.length - right.length);
  return `${l}${' '.repeat(sp)}${right}`;
}

function centerReceipt(text, width) {
  if (text.length >= width) return text.slice(0, width);
  return `${' '.repeat(Math.floor((width - text.length) / 2))}${text}`;
}

function showReceiptModal(data, isReprint = false) {
  activeReceiptSale = data.sale;
  const width = data.printerSettings?.paperWidth === '58mm' ? 32 : 48;
  const div = '-'.repeat(width);
  const s = data.sale;
  const lines = [];
  if (isReprint) lines.push(centerReceipt('*** REPRINT ***', width));
  lines.push(centerReceipt(data.printerSettings?.shopName || 'WooPOS Ghana', width));
  if (data.printerSettings?.shopTin) lines.push(centerReceipt(`TIN: ${data.printerSettings.shopTin}`, width));
  lines.push(div);
  lines.push(`Receipt: ${s.receiptNumber}`);
  lines.push(`Date:    ${new Date(s.createdAt).toLocaleString()}`);
  lines.push(`Cashier: ${s.cashierId}`);
  lines.push(div);
  for (const item of data.items) {
    lines.push(item.name.slice(0, width));
    lines.push(padReceipt(`  ${item.quantity} x ${fmt(item.unitPriceMinor)}`, fmt(item.lineTotalMinor), width));
  }
  lines.push(div);
  lines.push(padReceipt('Net Subtotal', fmt(s.netMinor), width));
  lines.push(padReceipt('NHIL (2.5%)', fmt(s.nhilMinor), width));
  lines.push(padReceipt('GETFund (2.5%)', fmt(s.getfundMinor), width));
  lines.push(padReceipt('VAT (15%)', fmt(s.vatMinor), width));
  lines.push(div);
  lines.push(padReceipt('TOTAL', fmt(s.totalMinor), width));
  if (data.paymentMethod === 'MOMO') {
    lines.push(
      padReceipt(
        data.paymentProvider ? `MoMo (${data.paymentProvider})` : 'Mobile Money',
        fmt(s.totalMinor),
        width,
      ),
    );
    if (data.paymentReference) {
      lines.push(padReceipt('MoMo Ref', data.paymentReference, width));
    }
  } else {
    lines.push(padReceipt('Cash Received', fmt(data.receivedMinor), width));
    lines.push(padReceipt('Change', fmt(data.changeMinor), width));
  }
  lines.push(div);
  lines.push(s.fiscalSdcId ? `GRA SDC ID: ${s.fiscalSdcId}` : 'GRA E-VAT: PENDING OFFLINE QUEUE');

  const paper = document.getElementById('receipt-paper');
  paper.textContent = lines.join('\n');
  if (s.fiscalQr) {
    const qrBox = document.createElement('div');
    qrBox.className = 'receipt-qr-box';
    qrBox.textContent = `[GRA E-VAT QR] ${s.fiscalQr}`;
    paper.appendChild(qrBox);
  }
  receiptDialog.showModal();
  receiptPrintBtn.focus();
}

async function openReceiptPreview(saleId, isReprint = false) {
  const data = await api(`/api/sales/${saleId}`);
  showReceiptModal(data, isReprint);
}

// Tab switching
for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('is-active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('is-active'));
    btn.classList.add('is-active');
    document.getElementById(`view-${btn.dataset.tab}`).classList.add('is-active');
    if (btn.dataset.tab === 'dashboard') {
      renderDashboard();
      loadSales().catch(() => {});
    }
    if (btn.dataset.tab === 'sales') loadSales();
    if (btn.dataset.tab === 'products') loadStockMovements().catch(() => {});
    if (btn.dataset.tab === 'reports') {
      renderReports();
      loadSales().catch(() => {});
    }
    if (btn.dataset.tab === 'shift') loadPaidOuts().catch(() => {});
    if (btn.dataset.tab === 'users') loadUsers();
    if (btn.dataset.tab === 'settings') loadBackups().catch(() => {});
  });
}

for (const sBtn of document.querySelectorAll('.settings-nav-btn')) {
  sBtn.addEventListener('click', () => {
    const target = sBtn.dataset.settingsTab;
    document.querySelectorAll('.settings-nav-btn').forEach((b) => b.classList.remove('is-active'));
    document.querySelectorAll('.settings-panel').forEach((p) => p.classList.remove('is-active'));
    sBtn.classList.add('is-active');
    document.querySelector(`.settings-panel[data-settings-panel="${target}"]`)?.classList.add('is-active');
    if (target === 'backups') loadBackups().catch(() => {});
  });
}

// Search & barcode Enter
const searchInput = document.getElementById('product-search');
searchInput.addEventListener('input', () => renderProducts(searchInput.value));
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && searchInput.value.trim()) {
    const code = searchInput.value.trim();
    const match = state.products.find((p) => p.barcode === code || p.sku === code);
    if (match) {
      addToCart(match);
      searchInput.value = '';
      renderProducts('');
    }
  }
});
document.getElementById('clear-search-btn').addEventListener('click', () => {
  searchInput.value = '';
  renderProducts('');
  searchInput.focus();
});
document.getElementById('clear-cart-btn').addEventListener('click', () => {
  state.cart = [];
  renderCart();
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== searchInput && !document.querySelector('dialog[open]')) {
    e.preventDefault();
    searchInput.focus();
  }
});

// Payment Tender Dialog (Cash & Mobile Money)
const tenderDialog = document.getElementById('tender-dialog');
const tenderReceived = document.getElementById('tender-received');
const momoReference = document.getElementById('momo-reference');
const momoProvider = document.getElementById('momo-provider');
const momoConfirmed = document.getElementById('momo-confirmed');
let activePayMethod = 'CASH';

function setPayMethod(method) {
  activePayMethod = method === 'MOMO' ? 'MOMO' : 'CASH';
  document.getElementById('pay-method-cash').classList.toggle('is-active', activePayMethod === 'CASH');
  document.getElementById('pay-method-momo').classList.toggle('is-active', activePayMethod === 'MOMO');
  document.getElementById('cash-tender-section').hidden = activePayMethod !== 'CASH';
  document.getElementById('momo-tender-section').hidden = activePayMethod !== 'MOMO';
  updateChangeDisplay();
}

document.getElementById('pay-method-cash').addEventListener('click', () => setPayMethod('CASH'));
document.getElementById('pay-method-momo').addEventListener('click', () => {
  setPayMethod('MOMO');
  momoReference.focus();
});

function updateChangeDisplay() {
  const dueMinor = Number(document.getElementById('charge-btn').dataset.totalMinor || 0);
  if (activePayMethod === 'MOMO') {
    const validRef = momoReference.value.trim().length > 0;
    document.getElementById('confirm-sale-btn').disabled = !(validRef && momoConfirmed.checked);
    return;
  }
  const recMinor = Math.round(Number(tenderReceived.value || 0) * 100);
  const change = Math.max(0, recMinor - dueMinor);
  document.getElementById('tender-change').textContent = fmt(change);
  document.getElementById('confirm-sale-btn').disabled = recMinor < dueMinor;
}

momoReference.addEventListener('input', updateChangeDisplay);
momoConfirmed.addEventListener('change', updateChangeDisplay);

document.getElementById('charge-btn').addEventListener('click', () => {
  const dueMinor = Number(document.getElementById('charge-btn').dataset.totalMinor || 0);
  document.getElementById('tender-due').textContent = fmt(dueMinor);
  tenderReceived.value = (dueMinor / 100).toFixed(2);
  momoReference.value = '';
  momoConfirmed.checked = false;
  setPayMethod('CASH');
  const quick = document.getElementById('quick-cash');
  quick.innerHTML = '';
  for (const val of [dueMinor, 1000, 2000, 5000, 10000, 20000]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-ghost btn-sm mono';
    b.textContent = val === dueMinor ? 'Exact' : fmt(val);
    b.addEventListener('click', () => {
      tenderReceived.value = (val / 100).toFixed(2);
      updateChangeDisplay();
    });
    quick.appendChild(b);
  }
  updateChangeDisplay();
  tenderDialog.showModal();
});
for (const keyBtn of document.querySelectorAll('#tender-keypad [data-key]')) {
  keyBtn.addEventListener('click', () => {
    const k = keyBtn.dataset.key;
    let cur = String(tenderReceived.value || '');
    if (k === 'CLEAR') {
      cur = '';
    } else if (k === 'BACK') {
      cur = cur.slice(0, -1);
    } else if (k === '.') {
      if (!cur.includes('.')) cur = (cur || '0') + '.';
    } else {
      cur += k;
    }
    tenderReceived.value = cur;
    updateChangeDisplay();
  });
}
tenderReceived.addEventListener('input', updateChangeDisplay);
document.getElementById('tender-cancel-btn').addEventListener('click', () => tenderDialog.close());

document.getElementById('confirm-sale-btn').addEventListener('click', async () => {
  const btn = document.getElementById('confirm-sale-btn');
  btn.disabled = true;
  try {
    const receivedMinor = activePayMethod === 'MOMO' ? 0 : Math.round(Number(tenderReceived.value || 0) * 100);
    const buyerName = document.getElementById('buyer-name').value.trim() || undefined;
    const buyerTin = document.getElementById('buyer-tin').value.trim() || undefined;
    const payload = {
      items: state.cart,
      receivedMinor,
      buyerName,
      buyerTin,
      paymentMethod: activePayMethod,
      ...(activePayMethod === 'MOMO'
        ? { paymentProvider: momoProvider.value, paymentReference: momoReference.value.trim() }
        : {}),
    };
    const res = await api('/api/sales', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    tenderDialog.close();
    state.cart = [];
    document.getElementById('buyer-name').value = '';
    document.getElementById('buyer-tin').value = '';
    const statusNote =
      res.printStatus === 'FAILED'
        ? `PRINT FAILED (${res.printError || 'check printer'}) — use Reprint`
        : res.sale.fiscalStatus;
    const payNote = res.paymentMethod === 'MOMO' ? `MoMo Ref: ${res.paymentReference}` : `Change: ${fmt(res.changeMinor)}`;
    showToast(`Sale ${res.sale.receiptNumber} saved! ${payNote} (${statusNote})`);
    await refreshState();
    await openReceiptPreview(res.sale.id, false);
  } catch (err) {
    showToast(err.message || 'Failed to complete sale');
  } finally {
    updateChangeDisplay();
  }
});

const stockAdjustDialog = document.getElementById('stock-adjust-dialog');
let activeStockAdjustProduct = null;

function openStockAdjustDialog(product) {
  activeStockAdjustProduct = product;
  document.getElementById('stock-adjust-product-label').textContent = `${product.name} (Current stock: ${product.stockQuantity})`;
  document.getElementById('stock-adjust-type').value = 'RESTOCK';
  document.getElementById('stock-adjust-qty').value = '1';
  document.getElementById('stock-adjust-reason').value = '';
  stockAdjustDialog.showModal();
}

document.getElementById('stock-adjust-cancel')?.addEventListener('click', () => stockAdjustDialog.close());
document.getElementById('stock-adjust-close')?.addEventListener('click', () => stockAdjustDialog.close());
document.getElementById('stock-adjust-save')?.addEventListener('click', async () => {
  if (!activeStockAdjustProduct) return;
  try {
    const movementType = document.getElementById('stock-adjust-type').value;
    const deltaQty = Number(document.getElementById('stock-adjust-qty').value);
    const reason = document.getElementById('stock-adjust-reason').value.trim();
    const res = await api('/api/products/stock-adjust', {
      method: 'POST',
      body: JSON.stringify({
        wcProductId: activeStockAdjustProduct.wcProductId,
        variationId: activeStockAdjustProduct.variationId,
        movementType,
        deltaQty,
        reason,
      }),
    });
    stockAdjustDialog.close();
    showToast(`Stock updated: ${res.movement.previousQty} -> ${res.movement.newQty}`);
    await refreshState();
    await loadStockMovements().catch(() => {});
  } catch (err) {
    showToast(err.message || 'Failed to adjust stock');
  }
});

async function loadStockMovements() {
  const tbody = document.getElementById('stock-movements-tbody');
  if (!tbody || !state.activeCashier || !['supervisor', 'admin'].includes(state.activeCashier.role)) return;
  const { movements } = await api('/api/products/stock-movements');
  if (!movements || movements.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-state">No stock adjustments recorded yet.</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const m of movements) {
    const tr = document.createElement('tr');
    const syncCls = m.syncStatus === 'SYNCED' ? 'badge-ok' : 'badge-warn';
    const deltaSign = m.deltaQty > 0 ? `+${m.deltaQty}` : String(m.deltaQty);
    tr.innerHTML = `
      <td>${new Date(m.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</td>
      <td class="sm-prod"></td>
      <td><span class="badge badge-muted">${m.movementType}</span></td>
      <td class="mono">${deltaSign}</td>
      <td class="mono">${m.previousQty} → ${m.newQty}</td>
      <td class="sm-reason"></td>
      <td class="sm-actor"></td>
      <td><span class="badge ${syncCls}">${m.syncStatus}</span></td>
    `;
    tr.querySelector('.sm-prod').textContent = m.productName || `#${m.wcProductId}`;
    tr.querySelector('.sm-reason').textContent = m.reason;
    tr.querySelector('.sm-actor').textContent = m.actorId;
    tbody.appendChild(tr);
  }
}

document.getElementById('refresh-stock-movements-btn')?.addEventListener('click', () => {
  loadStockMovements().catch((err) => showToast(err.message));
});

async function loadBackups() {
  const badge = document.getElementById('backup-integrity-badge');
  if (!badge || !state.activeCashier || !['supervisor', 'admin'].includes(state.activeCashier.role)) return;
  const data = await api('/api/backups');
  badge.className = `badge ${data.integrityOk ? 'badge-ok' : 'badge-danger'}`;
  badge.textContent = data.integrityOk ? 'OK (PRAGMA integrity_check)' : 'FAILED';
  if (data.periodicSettings) {
    const p = data.periodicSettings;
    const freqEl = document.getElementById('cfg-backup-freq');
    const retEl = document.getElementById('cfg-backup-retain');
    const dirEl = document.getElementById('cfg-backup-dir');
    const passEl = document.getElementById('cfg-backup-passphrase');
    const lastEl = document.getElementById('backup-schedule-last');
    if (freqEl) freqEl.value = p.frequency || 'off';
    if (retEl) retEl.value = String(p.retainCount ?? 7);
    if (dirEl && p.targetDir) dirEl.value = p.targetDir;
    if (passEl) {
      passEl.placeholder = p.hasPassphrase
        ? 'Configured (leave blank to keep existing passphrase)'
        : 'Enter passphrase for scheduled backups';
    }
    if (lastEl) {
      lastEl.textContent = p.lastBackupAt
        ? `Last backup: ${new Date(p.lastBackupAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
        : 'Last backup: Never';
    }
  }
}

document.getElementById('cfg-backup-browse-btn')?.addEventListener('click', async () => {
  try {
    const dirEl = document.getElementById('cfg-backup-dir');
    const res = await api('/api/backups/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ currentPath: dirEl?.value?.trim() || '' }),
    });
    if (!res.canceled && res.path && dirEl) {
      dirEl.value = res.path;
    }
  } catch (err) {
    showToast(err.message || 'Could not open folder picker');
  }
});

document.getElementById('backup-schedule-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const frequency = document.getElementById('cfg-backup-freq').value;
    const retainCount = Number(document.getElementById('cfg-backup-retain').value || 7);
    const targetDir = document.getElementById('cfg-backup-dir').value.trim();
    const passphrase = document.getElementById('cfg-backup-passphrase').value;
    await api('/api/backups/schedule', {
      method: 'POST',
      body: JSON.stringify({ frequency, retainCount, targetDir, ...(passphrase ? { passphrase } : {}) }),
    });
    document.getElementById('cfg-backup-passphrase').value = '';
    showToast('Scheduled Desktop backup settings saved.');
    await loadBackups();
  } catch (err) {
    showToast(err.message || 'Failed to save backup schedule');
  }
});

document.getElementById('refresh-backups-btn')?.addEventListener('click', () => {
  loadBackups().catch((err) => showToast(err.message));
});

document.getElementById('backup-now-btn')?.addEventListener('click', async () => {
  const passEl = document.getElementById('backup-export-passphrase');
  const passphrase = passEl?.value || '';
  if (passphrase.length < 8) {
    showToast('Enter an encryption passphrase of at least 8 characters.');
    return;
  }
  try {
    const res = await fetch('/api/backups/export', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(state.csrfToken ? { 'X-CSRF-Token': state.csrfToken } : {}),
      },
      body: JSON.stringify({ passphrase }),
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error || `Export failed (${res.status})`);
    }
    const blob = await res.blob();
    const fileName = res.headers.get('X-Backup-Filename') || `woopos-backup-${Date.now()}.wooposbak`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    if (passEl) passEl.value = '';
    showToast(`Encrypted backup downloaded: ${fileName}`);
  } catch (err) {
    showToast(err.message || 'Backup export failed');
  }
});

document.getElementById('backup-restore-upload-btn')?.addEventListener('click', async () => {
  const fileEl = document.getElementById('backup-restore-file');
  const passEl = document.getElementById('backup-restore-passphrase');
  const file = fileEl?.files?.[0];
  const passphrase = passEl?.value || '';
  if (!file) {
    showToast('Select an encrypted .wooposbak file to restore.');
    return;
  }
  if (!passphrase) {
    showToast('Enter the passphrase for this encrypted backup.');
    return;
  }
  if (!confirm(`Restore database from ${file.name}? Current local data will be replaced after you restart WooPOS.`)) {
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const dataBase64 = btoa(binary);
    await api('/api/backups/restore-upload', {
      method: 'POST',
      body: JSON.stringify({ fileName: file.name, dataBase64, passphrase }),
    });
    if (fileEl) fileEl.value = '';
    if (passEl) passEl.value = '';
    showToast(`Encrypted backup staged from ${file.name}. Restart WooPOS now to apply it.`);
  } catch (err) {
    showToast(err.message || 'Restore failed');
  }
});

document.getElementById('sales-reconcile-btn')?.addEventListener('click', async () => {
  if (!confirm('Pull completed POS orders from WooCommerce into your local ledger and advance receipt numbering?')) {
    return;
  }
  try {
    const res = await api('/api/sales/reconcile', { method: 'POST', body: JSON.stringify({}) });
    showToast(`Reconciled ${res.imported} order(s) from WooCommerce (${res.skipped} already present).`);
    await refreshState();
    await loadSales();
  } catch (err) {
    showToast(err.message || 'Reconciliation failed');
  }
});

document.getElementById('sales-retry-quarantined-btn')?.addEventListener('click', async () => {
  try {
    const res = await api('/api/sync/retry-quarantined', { method: 'POST', body: JSON.stringify({}) });
    showToast(`Re-queued ${res.requeued} quarantined item(s); synced ${res.synced ?? 0}.`);
    await refreshState();
    await loadSales();
  } catch (err) {
    showToast(err.message || 'Failed to retry quarantined items');
  }
});

// Shift controls (each action presents a confirmation modal)
const shiftDialog = document.getElementById('shift-dialog');
const resumeShiftDialog = document.getElementById('resume-shift-dialog');
const paidoutDialog = document.getElementById('paidout-dialog');
const closeShiftDialog = document.getElementById('close-shift-dialog');

document.getElementById('open-shift-btn').addEventListener('click', () => shiftDialog.showModal());
document.getElementById('shift-dialog-cancel').addEventListener('click', () => shiftDialog.close());
document.getElementById('shift-dialog-confirm').addEventListener('click', async () => {
  try {
    const openingFloatMinor = Math.round(Number(document.getElementById('opening-float-input').value || 0) * 100);
    await api('/api/shifts/open', { method: 'POST', body: JSON.stringify({ openingFloatMinor }) });
    shiftDialog.close();
    showToast('Shift opened.');
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('resume-shift-btn').addEventListener('click', () => {
  const needsOverride =
    Boolean(state.recoverableShift?.requiresSupervisorOverride) &&
    state.activeCashier?.role !== 'supervisor' &&
    state.activeCashier?.role !== 'admin';
  const descEl = document.getElementById('resume-shift-desc');
  const overrideBox = document.getElementById('resume-override-fields');
  if (descEl) {
    descEl.textContent = state.recoverableShift?.requiresSupervisorOverride
      ? 'This shift belongs to another cashier. Supervisor override is required to resume it.'
      : `Confirm resuming open shift ${state.recoverableShift?.id.slice(0, 8) || ''}.`;
  }
  if (overrideBox) overrideBox.hidden = !needsOverride;
  document.getElementById('resume-sup-id').value = '';
  document.getElementById('resume-sup-pin').value = '';
  resumeShiftDialog.showModal();
});
document.getElementById('resume-dialog-cancel')?.addEventListener('click', () => resumeShiftDialog.close());
document.getElementById('resume-dialog-confirm')?.addEventListener('click', async () => {
  try {
    const payload = {};
    if (state.recoverableShift?.requiresSupervisorOverride) {
      if (state.activeCashier?.role === 'supervisor' || state.activeCashier?.role === 'admin') {
        payload.supervisorOverride = true;
      } else {
        const supId = document.getElementById('resume-sup-id').value.trim();
        const supPin = document.getElementById('resume-sup-pin').value.trim();
        if (!supId || !supPin) {
          showToast('Supervisor ID and PIN are required.');
          return;
        }
        payload.supervisorId = supId;
        payload.supervisorPin = supPin;
      }
    }
    await api('/api/shifts/resume', { method: 'POST', body: JSON.stringify(payload) });
    resumeShiftDialog.close();
    showToast('Shift resumed.');
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});

let cachedPaidOuts = [];
let paidOutsPage = 1;
let paidOutsPageSize = 15;

function getFilteredPaidOuts() {
  const q = (document.getElementById('paidouts-search')?.value || '').trim().toLowerCase();
  const from = document.getElementById('paidouts-date-from')?.value || '';
  const to = document.getElementById('paidouts-date-to')?.value || '';
  const cashierFilter = (document.getElementById('paidouts-cashier-filter')?.value || '').trim().toLowerCase();
  const refFilter = (document.getElementById('paidouts-ref-filter')?.value || '').trim().toLowerCase();

  const activeAdv = (from ? 1 : 0) + (to ? 1 : 0) + (cashierFilter ? 1 : 0) + (refFilter ? 1 : 0);
  const badge = document.getElementById('paidouts-active-filter-cnt');
  if (badge) {
    badge.textContent = String(activeAdv);
    badge.hidden = activeAdv === 0;
  }

  return cachedPaidOuts.filter((r) => {
    if (from || to) {
      const d = toLocalDateStr(r.createdAt);
      if (from && d < from) return false;
      if (to && d > to) return false;
    }
    if (cashierFilter && !r.actorName.toLowerCase().includes(cashierFilter)) return false;
    if (refFilter && !`${r.reference} ${r.shiftId}`.toLowerCase().includes(refFilter)) return false;
    if (q) {
      const hay = `${r.reference} ${r.actorName} ${r.shiftId}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderPaidOutsTable() {
  const tbody = document.getElementById('paidouts-tbody');
  if (!tbody) return;

  const filtered = getFilteredPaidOuts();

  paidOutsPage = renderPaginationBar('paidouts', filtered.length, paidOutsPage, paidOutsPageSize, (next) => {
    paidOutsPage = next;
    renderPaidOutsTable();
  });

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No matching cash paid out records.</td></tr>';
    return;
  }

  const start = (paidOutsPage - 1) * paidOutsPageSize;
  const pageItems = filtered.slice(start, start + paidOutsPageSize);

  tbody.innerHTML = '';
  for (const r of pageItems) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${new Date(r.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</td>
      <td class="mono">${r.shiftId ? r.shiftId.slice(0, 8) : '—'}</td>
      <td class="po-actor"></td>
      <td class="po-ref"></td>
      <td class="mono">-${fmt(r.amountMinor)}</td>
    `;
    tr.querySelector('.po-actor').textContent = r.actorName;
    tr.querySelector('.po-ref').textContent = r.reference || '—';
    tbody.appendChild(tr);
  }
}

async function loadPaidOuts() {
  const { records } = await api('/api/shifts/paid-outs');
  cachedPaidOuts = records || [];
  renderPaidOutsTable();
}

const paidoutsFilterDialog = document.getElementById('paidouts-filter-dialog');
document.getElementById('open-paidouts-filters-btn')?.addEventListener('click', () => {
  paidoutsFilterDialog?.showModal();
});
document.getElementById('paidouts-filter-close-btn')?.addEventListener('click', () => {
  paidoutsFilterDialog?.close();
});
document.getElementById('paidouts-apply-filters')?.addEventListener('click', () => {
  paidOutsPage = 1;
  renderPaidOutsTable();
  paidoutsFilterDialog?.close();
});

for (const id of ['paidouts-search', 'paidouts-date-from', 'paidouts-date-to', 'paidouts-cashier-filter', 'paidouts-ref-filter']) {
  document.getElementById(id)?.addEventListener('input', () => {
    paidOutsPage = 1;
    renderPaidOutsTable();
  });
  document.getElementById(id)?.addEventListener('change', () => {
    paidOutsPage = 1;
    renderPaidOutsTable();
  });
}
document.getElementById('paidouts-clear-filters')?.addEventListener('click', () => {
  for (const id of ['paidouts-search', 'paidouts-date-from', 'paidouts-date-to', 'paidouts-cashier-filter', 'paidouts-ref-filter']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  paidOutsPage = 1;
  renderPaidOutsTable();
  paidoutsFilterDialog?.close();
});
document.getElementById('export-paidouts-csv')?.addEventListener('click', () => {
  const rows = getFilteredPaidOuts();
  const header = ['Date', 'ShiftId', 'CashierId', 'CashierName', 'Reference', 'AmountGHS'];
  const csvLines = [
    header.join(','),
    ...rows.map((r) =>
      [
        `"${r.createdAt}"`,
        `"${r.shiftId}"`,
        `"${r.actorId}"`,
        `"${r.actorName.replace(/"/g, '""')}"`,
        `"${(r.reference || '').replace(/"/g, '""')}"`,
        (r.amountMinor / 100).toFixed(2),
      ].join(','),
    ),
  ];
  const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `woopos-cashouts-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});
document.getElementById('paidouts-page-size')?.addEventListener('change', (e) => {
  const val = Number(e.target.value);
  if (Number.isInteger(val) && val > 0) {
    paidOutsPageSize = val;
    paidOutsPage = 1;
    renderPaidOutsTable();
  }
});
document.getElementById('paidouts-prev-btn')?.addEventListener('click', () => {
  if (paidOutsPage > 1) {
    paidOutsPage -= 1;
    renderPaidOutsTable();
  }
});
document.getElementById('paidouts-next-btn')?.addEventListener('click', () => {
  paidOutsPage += 1;
  renderPaidOutsTable();
});

document.getElementById('refresh-paidouts-btn')?.addEventListener('click', () => {
  loadPaidOuts().catch((err) => showToast(err.message));
});

function updatePaidOutSupervisorVisibility() {
  const supBox = document.getElementById('paidout-sup-fields');
  if (!supBox) return;
  const amountMinor = Math.round(Number(document.getElementById('paidout-amount-input')?.value || 0) * 100);
  const limitMinor = Number(state.cashierPaidOutLimitMinor ?? 5000);
  const isSup = state.activeCashier?.role === 'supervisor' || state.activeCashier?.role === 'admin';
  supBox.hidden = isSup || amountMinor <= limitMinor;
}

document.getElementById('paidout-amount-input')?.addEventListener('input', updatePaidOutSupervisorVisibility);

document.getElementById('paid-out-btn').addEventListener('click', () => {
  document.getElementById('paidout-amount-input').value = '';
  document.getElementById('paidout-ref-input').value = '';
  const supIdEl = document.getElementById('paidout-sup-id');
  const supPinEl = document.getElementById('paidout-sup-pin');
  if (supIdEl) supIdEl.value = '';
  if (supPinEl) supPinEl.value = '';
  updatePaidOutSupervisorVisibility();
  paidoutDialog.showModal();
});
document.getElementById('paidout-dialog-cancel')?.addEventListener('click', () => paidoutDialog.close());
document.getElementById('paidout-dialog-confirm')?.addEventListener('click', async () => {
  try {
    const amountMinor = Math.round(Number(document.getElementById('paidout-amount-input').value || 0) * 100);
    const reference = document.getElementById('paidout-ref-input').value.trim();
    const limitMinor = Number(state.cashierPaidOutLimitMinor ?? 5000);
    const isSup = state.activeCashier?.role === 'supervisor' || state.activeCashier?.role === 'admin';
    const payload = { amountMinor, reference };
    if (!isSup && amountMinor > limitMinor) {
      payload.supervisorId = document.getElementById('paidout-sup-id')?.value.trim() || '';
      payload.supervisorPin = document.getElementById('paidout-sup-pin')?.value.trim() || '';
    }
    await api('/api/shifts/paid-out', { method: 'POST', body: JSON.stringify(payload) });
    paidoutDialog.close();
    showToast(`Recorded cash paid out: ${fmt(amountMinor)}`);
    await loadPaidOuts();
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('close-shift-btn').addEventListener('click', () => {
  document.getElementById('closing-cash-input').value = '0.00';
  closeShiftDialog.showModal();
});
document.getElementById('close-shift-cancel')?.addEventListener('click', () => closeShiftDialog.close());
document.getElementById('close-shift-confirm')?.addEventListener('click', async () => {
  try {
    const closingCashMinor = Math.round(Number(document.getElementById('closing-cash-input').value || 0) * 100);
    const z = await api('/api/shifts/close', { method: 'POST', body: JSON.stringify({ closingCashMinor }) });
    closeShiftDialog.close();
    const card = document.getElementById('zreport-card');
    card.hidden = false;
    document.getElementById('zreport-body').innerHTML = `
      <div class="summary-row"><span>Opening Float</span><span class="mono">${fmt(z.openingFloatMinor)}</span></div>
      <div class="summary-row"><span>Cash Sales (${z.saleCount})</span><span class="mono">${fmt(z.cashSalesMinor)}</span></div>
      <div class="summary-row"><span>Cash Paid Out</span><span class="mono">-${fmt(z.cashPaidOutMinor)}</span></div>
      <div class="summary-row"><span>Expected Cash</span><span class="mono">${fmt(z.expectedCashMinor)}</span></div>
      <div class="summary-row"><span>Counted Cash</span><span class="mono">${fmt(z.closingCashMinor)}</span></div>
      <div class="summary-row summary-total"><span>Variance</span><span class="mono">${fmt(z.varianceMinor)}</span></div>
    `;
    showToast('Shift closed. Z-Report generated.');
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});

// Hardware & Sync
document.getElementById('sync-settings-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/sync/settings', {
      method: 'POST',
      body: JSON.stringify({
        shopName: document.getElementById('cfg-shop-name').value.trim(),
        shopTin: document.getElementById('cfg-shop-tin').value.trim(),
        cashierPaidOutLimitMinor: Math.round(Number(document.getElementById('cfg-paidout-limit')?.value || 0) * 100),
        autoSyncEnabled: document.getElementById('cfg-auto-sync').checked,
        outboxIntervalSec: Number(document.getElementById('cfg-outbox-sec').value || 30),
        catalogueIntervalMin: Number(document.getElementById('cfg-catalogue-min').value || 5),
      }),
    });
    showToast('Shop & auto-sync settings saved.');
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('gra-settings-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const graUrl = document.getElementById('cfg-gra-url').value.trim();
    const graKey = document.getElementById('cfg-gra-key').value.trim();
    await api('/api/gra/settings', {
      method: 'POST',
      body: JSON.stringify({ graUrl, ...(graKey ? { graKey } : {}) }),
    });
    document.getElementById('cfg-gra-key').value = '';
    showToast('GRA E-VAT settings saved.');
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('connector-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const wpUrl = document.getElementById('cfg-wp-url').value.trim();
    const hmacSecret = document.getElementById('cfg-wp-secret').value.trim();
    await api('/api/sync/connection', {
      method: 'POST',
      body: JSON.stringify({ wpUrl, ...(hmacSecret ? { hmacSecret } : {}) }),
    });
    document.getElementById('cfg-wp-secret').value = '';
    showToast('WooCommerce connection settings saved.');
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('test-connection-btn')?.addEventListener('click', async () => {
  try {
    const wpUrl = document.getElementById('cfg-wp-url')?.value.trim() || '';
    const hmacSecret = document.getElementById('cfg-wp-secret')?.value.trim() || '';
    const res = await api('/api/sync/test', {
      method: 'POST',
      body: JSON.stringify({
        ...(wpUrl ? { wpUrl } : {}),
        ...(hmacSecret ? { hmacSecret } : {}),
      }),
    });
    showToast(`Connection OK (Store time: ${new Date(res.serverTime).toLocaleTimeString()})`);
  } catch (err) {
    showToast(`Connection failed: ${err.message}`);
  }
});

document.getElementById('printer-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/api/hardware/settings', {
    method: 'POST',
    body: JSON.stringify({
      printerName: document.getElementById('cfg-printer-name').value,
      paperWidth: document.getElementById('cfg-paper-width').value,
      drawerPin: document.getElementById('cfg-drawer-pin').value,
      qrMode: document.getElementById('cfg-qr-mode').value,
      autoCut: document.getElementById('cfg-auto-cut').checked,
    }),
  });
  showToast('Hardware settings saved.');
});

for (const btn of document.querySelectorAll('[data-hw-test]')) {
  btn.addEventListener('click', async () => {
    await api('/api/hardware/test', {
      method: 'POST',
      body: JSON.stringify({ action: btn.dataset.hwTest }),
    });
    showToast(`Executed ${btn.dataset.hwTest}`);
  });
}

document.getElementById('sync-now-btn').addEventListener('click', async () => {
  const res = await api('/api/sync', { method: 'POST' });
  showToast(`Sync complete: ${res.synced ?? 0} outbox items synced.`);
  await refreshState();
});
document.getElementById('refresh-sales-btn').addEventListener('click', loadSales);
document.getElementById('refresh-dashboard-btn')?.addEventListener('click', () => {
  loadSales();
  refreshState();
});
document.getElementById('report-date-from')?.addEventListener('change', renderReports);
document.getElementById('report-date-to')?.addEventListener('change', renderReports);
document.getElementById('report-reset-dates')?.addEventListener('click', () => {
  const f = document.getElementById('report-date-from');
  const t = document.getElementById('report-date-to');
  if (f) f.value = '';
  if (t) t.value = '';
  renderReports();
});
document.getElementById('export-report-csv')?.addEventListener('click', () => {
  const rows = getFilteredReportSales();
  const header = ['ReceiptSeq', 'ReceiptNumber', 'Date', 'NetGHS', 'NHIL_GHS', 'GETFund_GHS', 'VAT_GHS', 'TotalGHS', 'SyncStatus', 'FiscalStatus'];
  const csvLines = [
    header.join(','),
    ...rows.map((s) =>
      [
        s.receiptSeq,
        `"${s.receiptNumber}"`,
        `"${s.createdAt}"`,
        (s.netMinor / 100).toFixed(2),
        (s.nhilMinor / 100).toFixed(2),
        (s.getfundMinor / 100).toFixed(2),
        (s.vatMinor / 100).toFixed(2),
        (s.totalMinor / 100).toFixed(2),
        s.syncStatus,
        s.fiscalStatus,
      ].join(','),
    ),
  ];
  const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `woopos-report-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});
const userDialog = document.getElementById('user-dialog');

function resetUserFormMode() {
  document.getElementById('add-user-form').reset();
  document.getElementById('edit-user-id').value = '';
  const pinInput = document.getElementById('user-pin');
  pinInput.required = true;
  pinInput.placeholder = 'e.g. 4321';
  document.getElementById('user-form-title').textContent = 'Add Cashier / Supervisor';
}

document.getElementById('open-add-user-btn')?.addEventListener('click', () => {
  resetUserFormMode();
  userDialog.showModal();
  document.getElementById('user-surname').focus();
});

document.getElementById('user-dialog-close')?.addEventListener('click', () => userDialog.close());
document.getElementById('cancel-edit-user-btn')?.addEventListener('click', () => userDialog.close());

document.getElementById('refresh-users-btn').addEventListener('click', loadUsers);
document.getElementById('add-user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const editId = document.getElementById('edit-user-id').value.trim();
    const surname = document.getElementById('user-surname').value.trim();
    const othernames = document.getElementById('user-othernames').value.trim();
    const phone = document.getElementById('user-phone').value.trim();
    const role = document.getElementById('user-role').value;
    const pin = document.getElementById('user-pin').value.trim();
    if (editId) {
      await api(`/api/users/${encodeURIComponent(editId)}`, {
        method: 'PUT',
        body: JSON.stringify({ surname, othernames, phone, role, ...(pin ? { pin } : {}) }),
      });
    } else {
      await api('/api/users', { method: 'POST', body: JSON.stringify({ surname, othernames, phone, role, pin }) });
    }
    resetUserFormMode();
    userDialog.close();
    showToast(`Saved cashier ${othernames} ${surname}.`);
    await loadUsers();
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});

// Dedicated Login Page + Idle Lock Popup
const authDialog = document.getElementById('auth-dialog');
const authPinInput = document.getElementById('auth-pin-input');
const authError = document.getElementById('auth-error');

async function performPinLogin(cashierId, pin, errorEl, pinInput) {
  errorEl.textContent = '';
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(state.csrfToken ? { 'X-CSRF-Token': state.csrfToken } : {}),
    },
    body: JSON.stringify({ cashierId, pin }),
  });
  const data = await res.json();
  if (data && typeof data.csrfToken === 'string') {
    state.csrfToken = data.csrfToken;
  }
  if (!res.ok || !data.ok) {
    if (data.reason === 'LOCKED_OUT') {
      errorEl.textContent = `Account locked until ${new Date(data.lockedUntil).toLocaleTimeString()}`;
    } else if (data.reason === 'INVALID_PIN') {
      errorEl.textContent = `Invalid PIN (${data.remainingAttempts} attempts left)`;
    } else {
      errorEl.textContent = data.reason || data.error || 'Authentication failed';
    }
    pinInput.select();
    return false;
  }
  state.isIdleLocked = false;
  showToast(`Signed in as ${data.cashier.name}`);
  await refreshState();
  return true;
}

document.getElementById('login-page-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const cashierId = document.getElementById('login-cashier-select').value;
  const pinInput = document.getElementById('login-pin-input');
  await performPinLogin(cashierId, pinInput.value, document.getElementById('login-page-error'), pinInput);
});

async function lockTerminal() {
  if (!state.authRequired || !state.activeCashier) return;
  state.isIdleLocked = true;
  clearTimeout(idleTimer);
  await api('/api/auth/logout', { method: 'POST' });
  await refreshState();
}

async function signOutToLoginPage() {
  state.isIdleLocked = false;
  clearTimeout(idleTimer);
  await api('/api/auth/logout', { method: 'POST' });
  await refreshState();
}

document.getElementById('auth-login-btn').addEventListener('click', async () => {
  const cashierId = document.getElementById('auth-cashier-select').value;
  await performPinLogin(cashierId, authPinInput.value, authError, authPinInput);
});
authPinInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const cashierId = document.getElementById('auth-cashier-select').value;
    performPinLogin(cashierId, authPinInput.value, authError, authPinInput);
  }
});
authDialog.addEventListener('cancel', (e) => e.preventDefault());
document.getElementById('lock-btn').addEventListener('click', lockTerminal);
document.getElementById('sidebar-signout-btn')?.addEventListener('click', signOutToLoginPage);
document.getElementById('auth-signout-btn').addEventListener('click', signOutToLoginPage);

refreshState().catch((err) => showToast(err.message));
