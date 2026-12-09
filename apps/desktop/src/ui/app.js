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
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeBtn.textContent = theme === 'light' ? 'Dark Mode' : 'Light Mode';
  localStorage.setItem('woopos_theme', theme);
}
applyTheme(localStorage.getItem('woopos_theme') || 'dark');
themeBtn.addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
});

const fmt = (minor) => `GHS ${(minor / 100).toFixed(2)}`;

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

function computeLineTax(unitPriceMinor, qty, discountMinor = 0) {
  const subtotal = unitPriceMinor * qty;
  const base = Math.max(0, subtotal - discountMinor);
  let net, total;
  if (state.pricesIncludeTax) {
    total = base;
    net = Math.round(base / 1.2);
  } else {
    net = base;
    total = Math.round(base * 1.2);
  }
  const taxTotal = total - net;
  const nhil = Math.round(taxTotal * 0.125);
  const getfund = Math.round(taxTotal * 0.125);
  const vat = taxTotal - nhil - getfund;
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
  const list = state.products.filter((p) => {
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
      const line = computeLineTax(item.unitPriceMinor, item.quantity);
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
  chargeBtn.textContent = `Charge Cash · ${fmt(total)}`;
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

  document.getElementById('cashier-pill').textContent = state.activeCashier
    ? `${state.activeCashier.name} (${state.activeCashier.role})`
    : 'Cashier: Locked';
  const sbName = document.getElementById('sidebar-cashier-name');
  const sbRole = document.getElementById('sidebar-cashier-role');
  const sbAvatar = document.getElementById('sidebar-avatar');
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
  }
}

let currentSalesFilter = 'ALL';
let cachedSales = [];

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

  const filtered = [...cachedSales].reverse().filter((s) => {
    if (currentSalesFilter === 'PENDING' && s.syncStatus !== 'PENDING') return false;
    if (currentSalesFilter === 'SYNCED' && s.syncStatus !== 'SYNCED') return false;
    if (currentSalesFilter === 'QUARANTINED' && s.syncStatus !== 'FAILED' && s.syncStatus !== 'QUARANTINED') {
      return false;
    }
    if (q) {
      const matchRcpt = s.receiptNumber.toLowerCase().includes(q);
      const matchOrder = s.wcOrderId ? String(s.wcOrderId).includes(q) : false;
      if (!matchRcpt && !matchOrder) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-state">No matching sales records.</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const s of filtered) {
    const syncClass = s.syncStatus === 'SYNCED' ? 'badge-ok' : s.syncStatus === 'FAILED' ? 'badge-danger' : 'badge-warn';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="mono">${s.receiptSeq}</td>
      <td class="mono">${s.receiptNumber}</td>
      <td class="mono">${fmt(s.totalMinor)}</td>
      <td><span class="badge ${syncClass}">${s.syncStatus}</span></td>
      <td>${s.fiscalSdcId || s.fiscalStatus}</td>
      <td>${s.wcOrderId ? `#${s.wcOrderId}` : '—'}</td>
      <td>${new Date(s.createdAt).toLocaleTimeString()}</td>
      <td>
        <button type="button" class="btn btn-ghost btn-sm" data-act="preview">Preview</button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="reprint">Reprint</button>
      </td>
    `;
    tr.querySelector('[data-act="preview"]').addEventListener('click', () => openReceiptPreview(s.id, false));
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

async function loadSales() {
  const { sales } = await api('/api/sales');
  cachedSales = sales;
  renderSalesTable();
}

for (const pill of document.querySelectorAll('[data-sales-filter]')) {
  pill.addEventListener('click', () => {
    currentSalesFilter = pill.dataset.salesFilter || 'ALL';
    for (const p of document.querySelectorAll('[data-sales-filter]')) {
      p.classList.toggle('btn-primary', p === pill);
      p.classList.toggle('btn-ghost', p !== pill);
    }
    renderSalesTable();
  });
}
document.getElementById('sales-search')?.addEventListener('input', renderSalesTable);
document.getElementById('sales-sync-btn')?.addEventListener('click', async () => {
  const res = await api('/api/sync', { method: 'POST' });
  showToast(`Sync complete: ${res.synced ?? 0} outbox items synced.`);
  await loadSales();
  await refreshState();
});

let catalogPageSize = 15;
let catalogPage = 1;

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
  const list = q
    ? state.products.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q) ||
          p.barcode.toLowerCase().includes(q) ||
          (p.category || '').toLowerCase().includes(q),
      )
    : state.products;

  const totalPages = Math.max(1, Math.ceil(list.length / catalogPageSize));
  if (catalogPage > totalPages) catalogPage = totalPages;
  if (catalogPage < 1) catalogPage = 1;

  const pageInfo = document.getElementById('catalog-page-info');
  const prevBtn = document.getElementById('catalog-prev-btn');
  const nextBtn = document.getElementById('catalog-next-btn');
  const pageNumsEl = document.getElementById('catalog-page-numbers');
  if (pageInfo) pageInfo.textContent = `Page ${catalogPage} of ${totalPages} (${list.length} items)`;
  if (prevBtn) prevBtn.disabled = catalogPage <= 1;
  if (nextBtn) nextBtn.disabled = catalogPage >= totalPages;

  if (pageNumsEl) {
    pageNumsEl.innerHTML = '';
    for (const token of getVisiblePageNumbers(catalogPage, totalPages)) {
      if (token === '...') {
        const span = document.createElement('span');
        span.className = 'page-ellipsis muted';
        span.textContent = '…';
        pageNumsEl.appendChild(span);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = token === catalogPage ? 'btn btn-primary btn-sm page-num-btn' : 'btn btn-ghost btn-sm page-num-btn';
        btn.textContent = String(token);
        btn.addEventListener('click', () => {
          catalogPage = token;
          renderCatalogPage();
        });
        pageNumsEl.appendChild(btn);
      }
    }
  }

  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No matching products in local catalog.</td></tr>';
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
    tbody.appendChild(tr);
  }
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

async function loadUsers() {
  const { users } = await api('/api/users');
  const tbody = document.getElementById('users-tbody');
  if (users.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No cashiers cached yet.</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const u of users) {
    const isLocked = u.lockedUntil && Date.parse(u.lockedUntil) > Date.now();
    const badgeClass = u.status === 'revoked' ? 'badge-danger' : isLocked ? 'badge-warn' : 'badge-ok';
    const statusLabel = u.status === 'revoked' ? 'REVOKED' : isLocked ? 'LOCKED' : 'ACTIVE';
    const nextStatus = u.status === 'revoked' ? 'active' : 'revoked';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${u.surname || '—'}</td>
      <td>${u.othernames || u.name}</td>
      <td class="mono">${u.phone || '—'}</td>
      <td>${u.role}</td>
      <td><span class="badge ${badgeClass}">${statusLabel}</span></td>
      <td>
        <button type="button" class="btn btn-ghost btn-sm">${u.status === 'revoked' ? 'Activate' : isLocked ? 'Unlock' : 'Revoke'}</button>
      </td>
    `;
    tr.querySelector('button').addEventListener('click', async () => {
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

const receiptDialog = document.getElementById('receipt-dialog');
const receiptPrintBtn = document.getElementById('receipt-print-btn');
let activeReceiptSale = null;

document.getElementById('receipt-close-btn').addEventListener('click', () => receiptDialog.close());
document.getElementById('receipt-cancel-btn').addEventListener('click', () => receiptDialog.close());

async function triggerReceiptPrint() {
  if (!activeReceiptSale) return;
  await api(`/api/sales/${activeReceiptSale.id}/reprint`, { method: 'POST' });
  const receiptNo = activeReceiptSale.receiptNumber;
  receiptDialog.close();
  showToast(`Sent ${receiptNo} to printer.`);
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
  lines.push(padReceipt('Cash Received', fmt(data.receivedMinor), width));
  lines.push(padReceipt('Change', fmt(data.changeMinor), width));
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
    if (btn.dataset.tab === 'sales') loadSales();
    if (btn.dataset.tab === 'users') loadUsers();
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

// Cash Tender Dialog
const tenderDialog = document.getElementById('tender-dialog');
const tenderReceived = document.getElementById('tender-received');

function updateChangeDisplay() {
  const dueMinor = Number(document.getElementById('charge-btn').dataset.totalMinor || 0);
  const recMinor = Math.round(Number(tenderReceived.value || 0) * 100);
  const change = Math.max(0, recMinor - dueMinor);
  document.getElementById('tender-change').textContent = fmt(change);
  document.getElementById('confirm-sale-btn').disabled = recMinor < dueMinor;
}

document.getElementById('charge-btn').addEventListener('click', () => {
  const dueMinor = Number(document.getElementById('charge-btn').dataset.totalMinor || 0);
  document.getElementById('tender-due').textContent = fmt(dueMinor);
  tenderReceived.value = (dueMinor / 100).toFixed(2);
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
  const receivedMinor = Math.round(Number(tenderReceived.value || 0) * 100);
  const buyerName = document.getElementById('buyer-name').value.trim() || undefined;
  const buyerTin = document.getElementById('buyer-tin').value.trim() || undefined;
  const res = await api('/api/sales', {
    method: 'POST',
    body: JSON.stringify({ items: state.cart, receivedMinor, buyerName, buyerTin }),
  });
  tenderDialog.close();
  state.cart = [];
  document.getElementById('buyer-name').value = '';
  document.getElementById('buyer-tin').value = '';
  const statusNote =
    res.printStatus === 'FAILED'
      ? `PRINT FAILED (${res.printError || 'check printer'}) — use Reprint`
      : res.sale.fiscalStatus;
  showToast(`Sale ${res.sale.receiptNumber} saved! Change: ${fmt(res.changeMinor)} (${statusNote})`);
  await refreshState();
  await openReceiptPreview(res.sale.id, false);
});

// Shift controls
const shiftDialog = document.getElementById('shift-dialog');
document.getElementById('open-shift-btn').addEventListener('click', () => shiftDialog.showModal());
document.getElementById('resume-shift-btn').addEventListener('click', async () => {
  try {
    const payload = {};
    if (state.recoverableShift?.requiresSupervisorOverride) {
      if (state.activeCashier?.role === 'supervisor' || state.activeCashier?.role === 'admin') {
        payload.supervisorOverride = true;
      } else {
        const supId = window.prompt('Enter Supervisor ID to override shift ownership:');
        const supPin = supId ? window.prompt('Enter Supervisor PIN:') : null;
        if (!supId || !supPin) return;
        payload.supervisorId = supId.trim();
        payload.supervisorPin = supPin.trim();
      }
    }
    await api('/api/shifts/resume', { method: 'POST', body: JSON.stringify(payload) });
    showToast('Shift resumed.');
    await refreshState();
  } catch (err) {
    showToast(err.message);
  }
});
document.getElementById('shift-dialog-cancel').addEventListener('click', () => shiftDialog.close());
document.getElementById('shift-dialog-confirm').addEventListener('click', async () => {
  const openingFloatMinor = Math.round(Number(document.getElementById('opening-float-input').value || 0) * 100);
  await api('/api/shifts/open', { method: 'POST', body: JSON.stringify({ openingFloatMinor }) });
  shiftDialog.close();
  showToast('Shift opened.');
  await refreshState();
});
document.getElementById('close-shift-btn').addEventListener('click', async () => {
  const z = await api('/api/shifts/close', { method: 'POST', body: JSON.stringify({}) });
  const card = document.getElementById('zreport-card');
  card.hidden = false;
  document.getElementById('zreport-body').innerHTML = `
    <div class="summary-row"><span>Opening Float</span><span class="mono">${fmt(z.openingFloatMinor)}</span></div>
    <div class="summary-row"><span>Cash Sales (${z.saleCount})</span><span class="mono">${fmt(z.cashSalesMinor)}</span></div>
    <div class="summary-row"><span>Cash Paid Out</span><span class="mono">-${fmt(z.cashPaidOutMinor)}</span></div>
    <div class="summary-row summary-total"><span>Expected Cash</span><span class="mono">${fmt(z.expectedCashMinor)}</span></div>
  `;
  showToast('Shift closed. Z-Report generated.');
  await refreshState();
});

// Hardware & Sync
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
document.getElementById('refresh-users-btn').addEventListener('click', loadUsers);
document.getElementById('add-user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const surname = document.getElementById('user-surname').value.trim();
    const othernames = document.getElementById('user-othernames').value.trim();
    const phone = document.getElementById('user-phone').value.trim();
    const role = document.getElementById('user-role').value;
    const pin = document.getElementById('user-pin').value.trim();
    await api('/api/users', { method: 'POST', body: JSON.stringify({ surname, othernames, phone, role, pin }) });
    e.target.reset();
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
document.getElementById('sidebar-lock-btn')?.addEventListener('click', lockTerminal);
document.getElementById('signout-btn').addEventListener('click', signOutToLoginPage);
document.getElementById('auth-signout-btn').addEventListener('click', signOutToLoginPage);

refreshState().catch((err) => showToast(err.message));
