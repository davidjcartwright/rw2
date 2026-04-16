/**
 * api/client.js — Report API client
 * Fetches raw data and schema from an external reporting API.
 * Supports real HTTP endpoints and a built-in mock for local testing.
 */

const https = require('https');
const http  = require('http');
const { URL } = require('url');

// ── Mock data ────────────────────────────────────────────────────────────────

const MOCK_SCHEMA = {
  fields: [
    { name: 'date',       type: 'date'   },
    { name: 'region',     type: 'string' },
    { name: 'product',    type: 'string' },
    { name: 'revenue',    type: 'number' },
    { name: 'units_sold', type: 'number' }
  ]
};

const REGIONS  = ['North', 'South', 'East', 'West', 'Central'];
const PRODUCTS = ['Widget A', 'Widget B', 'Gadget X', 'Gadget Y', 'Pro Kit'];

function randomBetween(min, max) {
  return Math.round((Math.random() * (max - min) + min) * 100) / 100;
}

function generateMockRows(count = 50) {
  const rows = [];
  const start = new Date('2024-01-01');
  for (let i = 0; i < count; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + Math.floor(i * (365 / count)));
    rows.push({
      date:       d.toISOString().split('T')[0],
      region:     REGIONS[Math.floor(Math.random() * REGIONS.length)],
      product:    PRODUCTS[Math.floor(Math.random() * PRODUCTS.length)],
      revenue:    randomBetween(200, 5000),
      units_sold: Math.floor(randomBetween(1, 120))
    });
  }
  return rows;
}

// ── API Client class ─────────────────────────────────────────────────────────

class ApiClient {
  /**
   * @param {object} config
   * @param {string} config.baseUrl      - Base URL of the reporting API
   * @param {object} [config.headers]    - Optional auth / custom headers
   * @param {boolean} [config.useMock]   - If true, return mock data instead of calling the API
   */
  constructor({ baseUrl = '', headers = {}, useMock = false } = {}) {
    this.baseUrl  = baseUrl.replace(/\/$/, '');
    this.headers  = headers;
    this.useMock  = useMock;
  }

  /**
   * Fetch report data from the API.
   * @param {string} endpoint   - Path appended to baseUrl (e.g. '/reports/sales')
   * @param {object} [params]   - Query-string parameters
   * @returns {Promise<{ schema: object, rows: object[], summary: string }>}
   */
  async fetchReportData(endpoint = '', params = {}) {
    if (this.useMock) {
      return this._mockResponse();
    }

    const qs = new URLSearchParams(params).toString();
    const full = `${this.baseUrl}${endpoint}${qs ? '?' + qs : ''}`;

    let parsed;
    try {
      parsed = new URL(full);
    } catch {
      throw new Error(`Invalid URL: ${full}`);
    }

    const raw = await this._request(parsed);
    return this._normalise(raw);
  }

  // ── Private ──────────────────────────────────────────────────────────────

  _mockResponse() {
    const rows = generateMockRows(50);
    const result = {
      schema: MOCK_SCHEMA,
      rows,
      summary: this._buildSummary(MOCK_SCHEMA, rows)
    };
    this._printSummary(result.summary, MOCK_SCHEMA, rows);
    return result;
  }

  _request(parsed) {
    return new Promise((resolve, reject) => {
      const lib = parsed.protocol === 'https:' ? https : http;
      const options = {
        hostname: parsed.hostname,
        port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path:     parsed.pathname + parsed.search,
        method:   'GET',
        headers:  Object.assign({ Accept: 'application/json' }, this.headers)
      };

      const req = lib.request(options, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`API returned HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
          }
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error('API response is not valid JSON'));
          }
        });
      });

      req.on('error', err => reject(new Error(`Network error: ${err.message}`)));
      req.end();
    });
  }

  /**
   * Normalise the API payload into a consistent { schema, rows } shape.
   * Accepts two common shapes:
   *   1. { schema: { fields: [...] }, data: [...] }   ← preferred
   *   2. Plain array of row objects                    ← schema inferred
   */
  _normalise(payload) {
    let schema, rows;

    if (Array.isArray(payload)) {
      rows   = payload;
      schema = this._inferSchema(rows);
    } else if (payload && Array.isArray(payload.data)) {
      rows   = payload.data;
      schema = payload.schema || this._inferSchema(rows);
    } else {
      throw new Error('Unrecognised API response shape — expected an array or { schema, data }');
    }

    this._validateSchema(schema);

    const summary = this._buildSummary(schema, rows);
    this._printSummary(summary, schema, rows);

    return { schema, rows, summary };
  }

  /** Infer schema from the first record when the API returns no schema block. */
  _inferSchema(rows) {
    if (!rows.length) return { fields: [] };
    const sample = rows[0];
    const fields = Object.entries(sample).map(([name, value]) => ({
      name,
      type: this._guessType(name, value)
    }));
    return { fields };
  }

  _guessType(name, value) {
    if (typeof value === 'number') return 'number';
    if (value instanceof Date)    return 'date';
    if (typeof value === 'string') {
      const d = new Date(value);
      if (!isNaN(d) && value.length >= 8) return 'date';
      if (!isNaN(parseFloat(value)) && isFinite(value)) return 'number';
    }
    return 'string';
  }

  /** Basic schema validation — throws if schema is malformed. */
  _validateSchema(schema) {
    if (!schema || !Array.isArray(schema.fields)) {
      throw new Error('Schema validation failed: missing or invalid "fields" array');
    }
    const VALID_TYPES = new Set(['date', 'string', 'number', 'boolean']);
    schema.fields.forEach((f, i) => {
      if (!f.name) throw new Error(`Schema field[${i}] is missing a "name"`);
      if (!VALID_TYPES.has(f.type)) throw new Error(`Schema field "${f.name}" has unknown type "${f.type}"`);
    });
  }

  _buildSummary(schema, rows) {
    const types = {};
    (schema.fields || []).forEach(f => { types[f.type] = (types[f.type] || 0) + 1; });
    const parts = [`${rows.length} rows`, `${schema.fields.length} fields`];
    if (types.date)   parts.push(`${types.date} date field(s)`);
    if (types.number) parts.push(`${types.number} numeric field(s)`);
    if (types.string) parts.push(`${types.string} string field(s)`);
    return parts.join(' · ');
  }

  _printSummary(summary, schema, rows) {
    console.log('\n── API Response Summary ────────────────────────────────');
    console.log(` ${summary}`);
    console.log(' Fields:');
    (schema.fields || []).forEach(f => {
      const sample = rows.slice(0, 3).map(r => r[f.name]).join(', ');
      console.log(`   • ${f.name.padEnd(16)} [${f.type}]  e.g. ${sample}`);
    });
    console.log('────────────────────────────────────────────────────────\n');
  }
}

module.exports = { ApiClient, generateMockRows, MOCK_SCHEMA };
