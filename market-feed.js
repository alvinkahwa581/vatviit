'use strict';

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

const COINBASE_URL = 'wss://ws-feed.exchange.coinbase.com';
const TWELVE_DATA_URL = 'wss://ws.twelvedata.com/v1/quotes/price';
const TWELVE_DATA_SYMBOLS = {
  'BTC/USD': 'BTC-USD',
  'EUR/USD': 'EUR-USD',
  'XAU/USD': 'XAU-USD',
};
const MARKET_STALE_MS = 30_000;

function normalizePrice(value) {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,12}(?:\.\d{1,8})?$/.test(text) || Number(text) <= 0) return null;
  const [whole, fraction = ''] = text.split('.');
  return `${whole.replace(/^0+(?=\d)/, '')}.${fraction.padEnd(8, '0')}`;
}

class MarketFeed extends EventEmitter {
  constructor({
    WebSocketImpl = WebSocket,
    now = Date.now,
    random = Math.random,
    intervalMs = 1000,
    twelveDataApiKey = process.env.TWELVE_DATA_API_KEY,
  } = {}) {
    super();
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.random = random;
    this.intervalMs = intervalMs;
    this.twelveDataApiKey = typeof twelveDataApiKey === 'string' ? twelveDataApiKey.trim() : '';
    this.started = false;
    this.stopped = false;
    this.connectionState = 'connecting';
    this.connection = null;
    this.simulationTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    const timestamp = new Date(this.now()).toISOString();
    this.markets = this.twelveDataApiKey
      ? new Map(Object.values(TWELVE_DATA_SYMBOLS).map(symbol => [
        symbol,
        { symbol, price: null, source: 'Twelve Data', updatedAt: null },
      ]))
      : new Map([
        ['BTC-USD', { symbol: 'BTC-USD', price: null, source: 'Coinbase public feed', updatedAt: null }],
        ['EUR-USD', { symbol: 'EUR-USD', price: '1.08000000', source: 'Simulated demo', updatedAt: timestamp }],
        ['XAU-USD', { symbol: 'XAU-USD', price: '2650.00000000', source: 'Simulated demo', updatedAt: timestamp }],
      ]);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    if (!this.twelveDataApiKey) {
      this.simulationTimer = setInterval(() => this.tickSimulatedMarkets(), this.intervalMs);
      this.simulationTimer.unref?.();
    }
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.simulationTimer) clearInterval(this.simulationTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.simulationTimer = null;
    this.reconnectTimer = null;
    if (this.connection) {
      const connection = this.connection;
      this.connection = null;
      connection.close();
    }
  }

  connect() {
    if (this.stopped) return;
    try {
      const url = this.twelveDataApiKey
        ? `${TWELVE_DATA_URL}?apikey=${encodeURIComponent(this.twelveDataApiKey)}`
        : COINBASE_URL;
      const connection = new this.WebSocketImpl(url);
      this.connection = connection;
      connection.on('open', () => {
        this.reconnectAttempts = 0;
        this.connectionState = 'connecting';
        if (this.twelveDataApiKey) {
          connection.send(JSON.stringify({
            action: 'subscribe',
            params: { symbols: Object.keys(TWELVE_DATA_SYMBOLS).join(',') },
          }));
        } else {
          connection.send(JSON.stringify({
            type: 'subscribe',
            product_ids: ['BTC-USD'],
            channels: ['ticker'],
          }));
        }
      });
      connection.on('message', message => {
        if (this.twelveDataApiKey) this.handleTwelveDataMessage(message.toString());
        else this.handleCoinbaseMessage(message.toString());
      });
      connection.on('error', error => {
        console.error(`${this.twelveDataApiKey ? 'Twelve Data' : 'Coinbase'} market feed error:`, error.message);
        this.connectionState = 'offline';
        this.emitConnectionUpdates();
      });
      connection.on('close', () => {
        if (this.connection === connection) this.connection = null;
        this.connectionState = 'offline';
        this.emitConnectionUpdates();
        this.scheduleReconnect();
      });
    } catch (error) {
      console.error(`Unable to start ${this.twelveDataApiKey ? 'Twelve Data' : 'Coinbase'} market feed:`, error.message);
      this.connectionState = 'offline';
      this.emitConnectionUpdates();
      this.scheduleReconnect();
    }
  }

  emitConnectionUpdates() {
    for (const market of this.getSnapshot()) {
      if (market.source !== 'Simulated demo') this.emit('update', market);
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(1000 * (2 ** this.reconnectAttempts), 30_000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectionState = 'connecting';
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  handleTwelveDataMessage(rawMessage) {
    let message;
    try {
      message = JSON.parse(rawMessage);
    } catch {
      return false;
    }
    if (message.event !== 'price' || typeof message.symbol !== 'string') return false;
    const symbol = TWELVE_DATA_SYMBOLS[message.symbol.trim().toUpperCase()];
    if (!symbol) return false;
    return this.publish(symbol, message.price, 'Twelve Data');
  }

  handleCoinbaseMessage(rawMessage) {
    let message;
    try {
      message = JSON.parse(rawMessage);
    } catch {
      return false;
    }
    if (message.type !== 'ticker' || message.product_id !== 'BTC-USD') return false;
    const price = normalizePrice(message.price);
    if (!price) return false;
    this.publish('BTC-USD', price, 'Coinbase public feed');
    return true;
  }

  tickSimulatedMarkets() {
    for (const symbol of ['EUR-USD', 'XAU-USD']) {
      const current = Number(this.markets.get(symbol).price);
      const next = current * (1 + (this.random() - 0.5) * 0.0004);
      this.publish(symbol, next.toFixed(8), 'Simulated demo');
    }
  }

  publish(symbol, rawPrice, source) {
    const price = normalizePrice(rawPrice);
    if (!price || !this.markets.has(symbol)) return false;
    const market = {
      symbol,
      price,
      source,
      updatedAt: new Date(this.now()).toISOString(),
      status: source === 'Simulated demo' ? 'simulated' : 'live',
    };
    this.markets.set(symbol, market);
    this.emit('update', market);
    return true;
  }

  getSnapshot() {
    return [...this.markets.values()].map(market => {
      if (market.source === 'Simulated demo') return { ...market, status: 'simulated' };
      if (!market.price) return { ...market, status: this.connectionState };
      const age = this.now() - Date.parse(market.updatedAt);
      return { ...market, status: age <= MARKET_STALE_MS ? 'live' : 'stale' };
    });
  }

  getPrice(symbol) {
    const market = this.getSnapshot().find(entry => entry.symbol === symbol);
    if (!market || !market.price || !['live', 'simulated'].includes(market.status)) return null;
    return market;
  }
}

module.exports = { MarketFeed, normalizePrice, MARKET_STALE_MS };
