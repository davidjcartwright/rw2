/**
 * server.js — rw2 HTTP server
 * Serves the UI and provides API endpoints:
 *   GET  /api/data?url=...   proxy-fetch data from an external report API
 *   POST /api/analyse        analyse schema + generate suggestions + sliceOptions
 *   POST /api/interpret      call Claude to interpret a plain-English query
 *   POST /api/render         render a report config → table markdown + chart HTML
 */

const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const { URL } = require('url');

const { ApiClient }     = require('./api/client');
const { analyseSchema } = require('./analyser/schema');
const { render }        = require('./reports/renderer');

const PORT     = process.env.PORT || 3000;
const BASE_DIR = process.pkg ? path.dirname(process.execPath) : __dirname;

// ── Helpers ──────────────────────────────────────────────────────────────────

function serveFile(res, filePath, contentType) {
  try {
    const buf = fs.readFileSync(filePath);
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end',  () => resolve(body));
    req.on('error', reject);
  });
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(data));
}

// ── Request router ───────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
  const { pathname } = reqUrl;

  // Static assets
  if (pathname === '/' || pathname === '/index.html') {
    return serveFile(res, path.join(BASE_DIR, 'ui', 'index.html'), 'text/html');
  }
  if (pathname === '/reports/chart-builders.js') {
    return serveFile(res, path.join(BASE_DIR, 'reports', 'chart-builders.js'), 'application/javascript');
  }

  // ── GET /api/data?url=... ────────────────────────────────────────────────
  if (pathname === '/api/data') {
    const target = reqUrl.searchParams.get('url');
    if (!target) return json(res, 400, { error: 'Missing ?url= parameter' });

    const client = new ApiClient({ baseUrl: target });
    try {
      const result = await client.fetchReportData();
      json(res, 200, result);
    } catch (e) {
      json(res, 502, { error: e.message });
    }
    return;
  }

  // ── POST /api/analyse ────────────────────────────────────────────────────
  if (pathname === '/api/analyse') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    try {
      const body    = await readBody(req);
      const payload = JSON.parse(body);
      if (!Array.isArray(payload.data)) return json(res, 400, { error: '"data" must be an array' });
      const result = analyseSchema(payload.data);
      json(res, 200, result);
    } catch (e) {
      json(res, 400, { error: e.message });
    }
    return;
  }

  // ── POST /api/render ────────────────────────────────────────────────────
  if (pathname === '/api/render') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    try {
      const body    = await readBody(req);
      const payload = JSON.parse(body);
      const { reportConfig, data, filters, groupBy, outputMode, fieldMeta } = payload;

      if (!reportConfig) return json(res, 400, { error: '"reportConfig" is required' });
      if (!Array.isArray(data) || data.length === 0) return json(res, 400, { error: '"data" must be a non-empty array' });

      const result = render({ reportConfig, data, filters, groupBy, outputMode: outputMode || 'both', fieldMeta });
      json(res, 200, {
        rowCount:     result.rowCount,
        tableColumns: result.tableColumns,
        tableRows:    result.tableRows,
        aggregated:   result.aggregated,
        chartConfig:  result.chartConfig,
        markdown:     result.toMarkdown(),
        htmlTable:    result.toHtmlTable(),
        chartHtml:    result.toChartHtml(),
        subtitle:     result.subtitle
      });
    } catch (e) {
      json(res, 500, { error: e.message });
    }
    return;
  }

  // ── POST /api/interpret ──────────────────────────────────────────────────
  if (pathname === '/api/interpret') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    try {
      const body    = await readBody(req);
      const payload = JSON.parse(body);
      const result  = await callClaude({ ...payload, apiKey: process.env.ANTHROPIC_API_KEY });
      json(res, 200, result);
    } catch (e) {
      json(res, 500, { error: e.message });
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// ── Claude API ───────────────────────────────────────────────────────────────

function callClaude({ query, fields, totalRecords, sample, context, apiKey }) {
  return new Promise((resolve, reject) => {
    const today = new Date().toISOString().split('T')[0];

    const fieldLines = fields.map(f => {
      let d = `"${f.name}" (${f.type})`;
      if (f.type === 'date')   d += ` — range: ${f.min} to ${f.max}`;
      if (f.type === 'number') d += ` — min: ${f.min}, max: ${f.max}, avg: ${f.avg}`;
      if (f.type === 'string') d += ` — ${f.distinctCount} distinct values, e.g. ${(f.sample || []).join(', ')}`;
      return '  ' + d;
    }).join('\n');

    const filterDesc = [
      context.timeFilter   ? `Time: ${context.timeFilter.label} (${context.timeFilter.from} to ${context.timeFilter.to})` : null,
      ...(context.valueFilters || []).map(f => `${f.field} = ${f.value}`)
    ].filter(Boolean).join(', ') || 'none';

    const system = `You are a data visualisation assistant. Today is ${today}.
The dataset has ${totalRecords} records with these fields:
${fieldLines}

Sample record: ${JSON.stringify(sample[0] || {})}

Active filters: ${filterDesc}

Respond ONLY with a JSON object — no markdown, no text outside the JSON:
{
  "chartType": "bar"|"horizontalBar"|"line"|"area"|"pie"|"doughnut"|"stackedBar"|"heatmap"|"scatter"|"table",
  "groupField": "exact field name or null",
  "breakField": "for stackedBar/heatmap: second dimension field, or null",
  "xField": "for scatter: x-axis numeric field or null",
  "yField": "for scatter: y-axis numeric field or null",
  "datePeriod": "month"|"year"|"quarter"|"week"|"day"|null,
  "aggType": "count"|"sum"|"avg"|"min"|"max",
  "aggField": "numeric field for sum/avg/min/max or null",
  "timeFilter": {"from":"YYYY-MM-DD","to":"YYYY-MM-DD","label":"human label"} | null,
  "valueFilters": [{"field":"exact name","value":"exact value"}],
  "clearFilters": false,
  "isFollowUp": false,
  "title": "descriptive chart title",
  "explanation": "one sentence describing what this shows"
}

Rules:
- Field names must exactly match the list above (case-sensitive)
- For heatmap: groupField = x-axis, breakField = y-axis; both should have fewer than 25 distinct values
- For scatter: xField and yField must be numeric
- Compute real dates relative to today (${today}) for time filters
- "which X has most/least" → horizontalBar
- Follow-up/drill-down → isFollowUp: true
- Completely new topic → clearFilters: true
- For table/list requests set chartType to "table"`;

    const msgBody = JSON.stringify({
      model:      'claude-haiku-4-5-20251001',
      max_tokens: 600,
      system,
      messages: [{ role: 'user', content: query }]
    });

    const apiReq = https.request({
      hostname: 'api.anthropic.com',
      path:     '/v1/messages',
      method:   'POST',
      headers: {
        'Content-Type':      'application/json',
        'Content-Length':    Buffer.byteLength(msgBody),
        'x-api-key':         apiKey,
        'anthropic-version': '2023-06-01'
      }
    }, apiRes => {
      let data = '';
      apiRes.on('data', c => { data += c; });
      apiRes.on('end', () => {
        try {
          const resp = JSON.parse(data);
          if (resp.error) { reject(new Error(resp.error.message)); return; }
          const text  = resp.content?.[0]?.text || '';
          const match = text.match(/\{[\s\S]*\}/);
          if (!match) { reject(new Error('No JSON in AI response')); return; }
          resolve(JSON.parse(match[0]));
        } catch (e) {
          reject(new Error('Parse error: ' + e.message));
        }
      });
    });

    apiReq.on('error', reject);
    apiReq.write(msgBody);
    apiReq.end();
  });
}

// ── Start ────────────────────────────────────────────────────────────────────

server.listen(PORT, () => {
  console.log(`rw2 Report Viewer → http://localhost:${PORT}`);
});
