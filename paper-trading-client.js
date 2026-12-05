'use strict';

(() => {
  const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname) ||
    window.location.hostname.endsWith('.onrender.com');
  const apiBase = String(
    window.VATVIT_API_URL || (isLocalHost ? window.location.origin : 'https://vatvit-api-jant.onrender.com')
  ).replace(/\/+$/, '');
  const token = localStorage.getItem('vatvit_token') || sessionStorage.getItem('vatvit_token');
  const markets = new Map();
  const state = { submitting: false, socket: null, reconnectTimer: null, reconnectDelay: 1000 };
  const connectionStatus = document.getElementById('connection-status');
  const feedback = document.getElementById('order-feedback');
  const form = document.getElementById('order-form');
  const symbolInput = document.getElementById('symbol');
  const submitButton = document.getElementById('submit-order');

  function clearSession() {
    for (const storage of [localStorage, sessionStorage]) {
      storage.removeItem('vatvit_token');
      storage.removeItem('vatvit_user');
    }
  }

  if (!token || token.startsWith('demo-')) {
    clearSession();
    window.location.replace('auth.html');
    return;
  }

  function setConnection(message, status) {
    connectionStatus.textContent = message;
    connectionStatus.dataset.state = status;
  }

  function showFeedback(message, status = '') {
    feedback.textContent = message;
    feedback.dataset.state = status;
  }

  async function apiRequest(path, { method = 'GET', body } = {}) {
    let response;
    try {
      response = await fetch(`${apiBase}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
      });
    } catch {
      throw new Error('The paper-trading service is unreachable. Check your connection and try again.');
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('The paper-trading service returned an unexpected response.');
    }
    if (response.status === 401) {
      clearSession();
      window.location.replace('auth.html');
      throw new Error('Your sign-in has expired. Please sign in again.');
    }
    if (!response.ok) throw new Error(data.message || 'The request could not be completed.');
    return data;
  }

  function formatPrice(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 'Unavailable';
    return new Intl.NumberFormat('en-US', { maximumFractionDigits: 8 }).format(number);
  }

  function formatCurrency(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 'Unavailable';
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(number);
  }

  function renderMarket(market) {
    if (!market || typeof market.symbol !== 'string') return;
    markets.set(market.symbol, market);
    const card = document.querySelector(`[data-market="${market.symbol}"]`);
    if (card) {
      card.querySelector('[data-price]').textContent = market.price ? formatPrice(market.price) : 'Waiting for feed';
      card.querySelector('[data-source]').textContent = market.source;
      const status = card.querySelector('[data-market-state]');
      status.textContent = market.status === 'live' ? 'Live' :
        market.status === 'simulated' ? 'Simulated' :
          market.status === 'stale' ? 'Stale data' :
            market.status === 'offline' ? 'Feed offline' : 'Connecting';
      status.dataset.state = market.status;
    }
    updateOrderAvailability();
  }

  function renderMarkets(items) {
    if (!Array.isArray(items)) throw new Error('The market service returned invalid data.');
    items.forEach(renderMarket);
  }

  function renderRows(container, items, columns, emptyMessage) {
    container.replaceChildren();
    if (!Array.isArray(items) || items.length === 0) {
      const row = document.createElement('tr');
      const cell = document.createElement('td');
      cell.className = 'empty';
      cell.colSpan = columns.length;
      cell.textContent = emptyMessage;
      row.append(cell);
      container.append(row);
      return;
    }
    for (const item of items) {
      const row = document.createElement('tr');
      for (const column of columns) {
        const cell = document.createElement('td');
        cell.textContent = column.format ? column.format(item[column.key]) : String(item[column.key] ?? '');
        row.append(cell);
      }
      container.append(row);
    }
  }

  function renderAccount(account) {
    document.getElementById('cash-balance').textContent = formatCurrency(account.cashBalance);
    renderRows(document.getElementById('positions'), account.positions, [
      { key: 'symbol' },
      { key: 'quantity', format: formatPrice },
      { key: 'averageEntryPrice', format: formatCurrency },
    ], 'No open positions yet.');
    renderRows(document.getElementById('orders'), account.orders, [
      { key: 'symbol' },
      { key: 'side' },
      { key: 'quantity', format: formatPrice },
      { key: 'fillPrice', format: formatCurrency },
    ], 'No paper orders yet.');
  }

  function updateOrderAvailability() {
    const market = markets.get(symbolInput.value);
    const available = market && market.price && ['live', 'simulated'].includes(market.status);
    submitButton.disabled = state.submitting || !available;
  }

  function connectSocket() {
    if (state.socket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(state.socket.readyState)) return;
    const socketUrl = new URL('/api/paper/ws', apiBase);
    socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(socketUrl);
    state.socket = socket;
    setConnection('Connecting to the market stream…', 'connecting');

    socket.addEventListener('open', () => {
      state.reconnectDelay = 1000;
      socket.send(JSON.stringify({ type: 'authenticate', token }));
    });
    socket.addEventListener('message', event => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        setConnection('The market stream sent an invalid update.', 'error');
        return;
      }
      if (message.type === 'auth_required') return;
      if (message.type === 'market_snapshot') {
        renderMarkets(message.markets);
        setConnection('Connected to the paper market stream.', 'connected');
      } else if (message.type === 'market_update') {
        renderMarket(message.market);
        if (message.market?.status === 'offline' || message.market?.status === 'stale') {
          setConnection('A market feed is unavailable or stale.', 'error');
        } else {
          setConnection('Connected to the paper market stream.', 'connected');
        }
      }
    });
    socket.addEventListener('close', event => {
      if (event.code === 4401) {
        clearSession();
        window.location.replace('auth.html');
        return;
      }
      setConnection('Market stream disconnected. Reconnecting…', 'error');
      state.socket = null;
      if (!state.reconnectTimer) {
        state.reconnectTimer = window.setTimeout(() => {
          state.reconnectTimer = null;
          connectSocket();
        }, state.reconnectDelay);
        state.reconnectDelay = Math.min(state.reconnectDelay * 2, 30_000);
      }
    });
    socket.addEventListener('error', () => {
      setConnection('Unable to connect to the market stream.', 'error');
    });
  }

  symbolInput.addEventListener('change', updateOrderAvailability);
  document.getElementById('logout').addEventListener('click', () => {
    clearSession();
    window.location.assign('auth.html');
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.submitting) return;
    state.submitting = true;
    updateOrderAvailability();
    showFeedback('');
    try {
      const response = await apiRequest('/api/paper/orders', {
        method: 'POST',
        body: {
          symbol: symbolInput.value,
          side: document.getElementById('side').value,
          quantity: document.getElementById('quantity').value,
        },
      });
      renderAccount(response.account);
      showFeedback(`${response.order.side} filled at ${formatCurrency(response.order.fillPrice)} using ${response.order.priceSource}.`, 'success');
    } catch (error) {
      showFeedback(error.message, 'error');
    } finally {
      state.submitting = false;
      updateOrderAvailability();
    }
  });

  async function initialize() {
    try {
      const [marketData, account] = await Promise.all([
        apiRequest('/api/paper/markets'),
        apiRequest('/api/paper/account'),
      ]);
      renderMarkets(marketData.markets);
      renderAccount(account);
      connectSocket();
    } catch (error) {
      setConnection(error.message, 'error');
      showFeedback(error.message, 'error');
    }
  }

  initialize();
})();
