/**
 * reports/renderer.js — Report rendering module
 *
 * Accepts a report config, raw data, and user-selected options.
 * Produces table and/or chart output suitable for the terminal or a browser.
 *
 * Usage (Node.js):
 *   const { render } = require('./reports/renderer');
 *   const result = render({ reportConfig, data, filters, groupBy, outputMode, fieldMeta });
 *   result.printTable();            // writes ASCII table to stdout
 *   result.saveChart('out.html');   // writes self-contained HTML file
 *
 * Accepted reportConfig shape (AI-style or hand-built):
 *   { chartType, groupField, breakField, xField, yField,
 *     datePeriod, aggType, aggField, title, explanation }
 *
 * Accepted filters shape:
 *   { region: 'North', product: ['Widget A', 'Widget B'],
 *     date_from: '2024-01-01', date_to: '2024-06-30' }
 *   — value filters support a single string or array of strings.
 *   — date_from / date_to apply to the first detected date field.
 */

'use strict';

const fs   = require('fs');
const path = require('path');

// ── Palette (mirrors chart-builders.js for consistent HTML export) ────────────
const PALETTE = [
  '#4C9BE8', '#E8734C', '#6DBF7E', '#E8C84C', '#9B6DBF',
  '#4CC4E8', '#E84C7A', '#82BF4C', '#E84CBF', '#4CBFB5'
];

function hex2rgba(hex, a) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${a})`;
}

// ── Field-type helpers ────────────────────────────────────────────────────────

/**
 * Return the name of the first date field, detected either from fieldMeta
 * or by inspecting the first record's values.
 */
function findDateField(fieldMeta, sample) {
  if (fieldMeta && fieldMeta.length) {
    const f = fieldMeta.find(f => f.type === 'date');
    if (f) return f.name;
  }
  if (sample) {
    for (const [k, v] of Object.entries(sample)) {
      if (typeof v === 'string' && v.length >= 8 && !isNaN(new Date(v).getTime())) return k;
    }
  }
  return null;
}

function isDateField(name, fieldMeta, sample) {
  if (fieldMeta) return fieldMeta.some(f => f.name === name && f.type === 'date');
  const v = sample?.[name];
  return typeof v === 'string' && v.length >= 8 && !isNaN(new Date(v).getTime());
}

// ── Data pipeline ─────────────────────────────────────────────────────────────

/**
 * Apply filters to rows.
 * filters keys:
 *   date_from / date_to  — ISO date strings, applied to the first date field
 *   <fieldName>          — exact string match, or array for multi-value
 */
function applyFilters(rows, filters = {}, fieldMeta = null) {
  if (!filters || !Object.keys(filters).length) return rows;

  const dateField = findDateField(fieldMeta, rows[0]);
  const dateFrom  = filters.date_from ? new Date(filters.date_from) : null;
  const dateTo    = filters.date_to   ? new Date(filters.date_to)   : null;

  // Build value-filter map (exclude the date_from/date_to sentinels)
  const valueFilters = Object.entries(filters).reduce((acc, [k, v]) => {
    if (k !== 'date_from' && k !== 'date_to') {
      acc[k] = Array.isArray(v) ? v.map(String) : [String(v)];
    }
    return acc;
  }, {});

  return rows.filter(row => {
    // Date range
    if (dateField && (dateFrom || dateTo)) {
      const d = new Date(row[dateField]);
      if (isNaN(d)) return false;
      if (dateFrom && d < dateFrom) return false;
      if (dateTo   && d > dateTo)   return false;
    }
    // Value filters
    for (const [field, allowed] of Object.entries(valueFilters)) {
      if (!allowed.includes(String(row[field] ?? ''))) return false;
    }
    return true;
  });
}

/**
 * Format a value for use as a grouping key, applying date period bucketing.
 * @param {*}      value
 * @param {string} period  — 'day'|'week'|'month'|'quarter'|'year'|null
 * @returns {string}
 */
function formatGroupKey(value, period) {
  const d = new Date(value);
  if (isNaN(d.getTime()) || !period) return String(value ?? '(blank)');

  if (period === 'year')    return String(d.getFullYear());
  if (period === 'quarter') return `${d.getFullYear()} Q${Math.floor(d.getMonth() / 3) + 1}`;
  if (period === 'month')   return d.toLocaleDateString('en-GB', { year: 'numeric', month: 'short' });
  if (period === 'week') {
    // ISO week number
    const tmp = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    tmp.setUTCDate(tmp.getUTCDate() + 4 - (tmp.getUTCDay() || 7));
    const jan1 = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
    const wk   = Math.ceil((((tmp - jan1) / 86400000) + 1) / 7);
    return `${tmp.getUTCFullYear()} W${String(wk).padStart(2, '0')}`;
  }
  if (period === 'day') return d.toISOString().split('T')[0];
  return d.toLocaleDateString('en-GB', { year: 'numeric', month: 'short' });
}

/**
 * Aggregate rows into { labels, values } for bar/line/pie/area/horizontalBar.
 */
function aggregate(rows, groupField, aggType, aggField, datePeriod, fieldMeta) {
  const isDate = isDateField(groupField, fieldMeta, rows[0]);
  const bucket = {};

  rows.forEach(row => {
    const key = isDate
      ? formatGroupKey(row[groupField], datePeriod || 'month')
      : String(row[groupField] ?? '(blank)');

    if (!bucket[key]) bucket[key] = { count: 0, sum: 0, vals: [], min: Infinity, max: -Infinity };
    bucket[key].count++;
    const v = parseFloat(row[aggField]);
    if (!isNaN(v)) {
      bucket[key].sum += v;
      bucket[key].vals.push(v);
      bucket[key].min = Math.min(bucket[key].min, v);
      bucket[key].max = Math.max(bucket[key].max, v);
    }
  });

  const labels = Object.keys(bucket);
  const values = labels.map(k => {
    const m = bucket[k];
    switch (aggType) {
      case 'sum':   return m.sum;
      case 'avg':   return m.count ? Math.round((m.sum / m.count) * 100) / 100 : 0;
      case 'min':   return m.min === Infinity  ? 0 : m.min;
      case 'max':   return m.max === -Infinity ? 0 : m.max;
      default:      return m.count;   // 'count'
    }
  });

  return { labels, values };
}

/**
 * Pivot rows into { labels, series } for stackedBar.
 * series: [{ name: string, values: number[] }]
 */
function pivotAggregate(rows, groupField, breakField, aggType, aggField, datePeriod, fieldMeta) {
  const isDate  = isDateField(groupField, fieldMeta, rows[0]);
  const groupFn = r => isDate
    ? formatGroupKey(r[groupField], datePeriod || 'month')
    : String(r[groupField] ?? '');
  const breakFn = r => String(r[breakField] ?? '');

  const allGroups = [...new Set(rows.map(groupFn))];
  const allBreaks = [...new Set(rows.map(breakFn))];
  const cube      = {};

  rows.forEach(row => {
    const gk = groupFn(row), bk = breakFn(row);
    if (!cube[gk])      cube[gk] = {};
    if (!cube[gk][bk])  cube[gk][bk] = { count: 0, sum: 0, min: Infinity, max: -Infinity };
    const m = cube[gk][bk];
    m.count++;
    const v = parseFloat(row[aggField]);
    if (!isNaN(v)) { m.sum += v; m.min = Math.min(m.min, v); m.max = Math.max(m.max, v); }
  });

  const pick = (m, type) => {
    if (!m) return 0;
    switch (type) {
      case 'sum': return m.sum;
      case 'avg': return m.count ? Math.round((m.sum / m.count) * 100) / 100 : 0;
      case 'min': return m.min === Infinity  ? 0 : m.min;
      case 'max': return m.max === -Infinity ? 0 : m.max;
      default:    return m.count;
    }
  };

  const series = allBreaks.map(bk => ({
    name:   bk,
    values: allGroups.map(gk => pick(cube[gk]?.[bk], aggType))
  }));

  return { labels: allGroups, series };
}

/**
 * Extract { points: [{x,y}] } for scatter.
 */
function makeScatter(rows, xField, yField) {
  const points = rows
    .map(r => ({ x: parseFloat(r[xField]), y: parseFloat(r[yField]) }))
    .filter(p => !isNaN(p.x) && !isNaN(p.y));
  return { points };
}

/**
 * Build { xLabels, yLabels, cells: [{x,y,v}] } for heatmap.
 */
function makeHeatmap(rows, xField, yField) {
  const xVals = [...new Set(rows.map(r => String(r[xField] ?? '')))];
  const yVals = [...new Set(rows.map(r => String(r[yField] ?? '')))];
  const tally = {};
  rows.forEach(r => {
    const k = `${r[xField]}|${r[yField]}`;
    tally[k] = (tally[k] || 0) + 1;
  });
  const cells = xVals.flatMap(x => yVals.map(y => ({ x, y, v: tally[`${x}|${y}`] || 0 })));
  return { xLabels: xVals, yLabels: yVals, cells };
}

// ── Table renderers ───────────────────────────────────────────────────────────

/**
 * Render an ASCII/markdown table to a string.
 * @param {string[]} columns
 * @param {object[]} rows       — plain objects; columns used as keys
 * @param {object}   [opts]
 * @param {boolean}  [opts.markdown]  — use markdown pipe syntax (default true)
 * @param {boolean}  [opts.borders]   — use Unicode box-drawing (default false)
 * @returns {string}
 */
function asciiTable(columns, rows, { markdown = true, borders = false } = {}) {
  const widths = columns.map(c =>
    Math.max(c.length, ...rows.map(r => String(r[c] ?? '').length))
  );

  const pad = (s, w, right = false) => {
    const str = String(s ?? '');
    return right ? str.padStart(w) : str.padEnd(w);
  };

  if (borders) {
    const top  = '┌' + widths.map(w => '─'.repeat(w + 2)).join('┬') + '┐';
    const mid  = '├' + widths.map(w => '─'.repeat(w + 2)).join('┼') + '┤';
    const bot  = '└' + widths.map(w => '─'.repeat(w + 2)).join('┴') + '┘';
    const row  = cells => '│ ' + cells.map((c, i) => pad(c, widths[i])).join(' │ ') + ' │';
    const lines = [
      top,
      row(columns),
      mid,
      ...rows.map(r => row(columns.map(c => r[c] ?? ''))),
      bot
    ];
    return lines.join('\n');
  }

  // Markdown pipe table (default)
  const header = '| ' + columns.map((c, i) => pad(c, widths[i])).join(' | ') + ' |';
  const sep    = '| ' + widths.map(w => '-'.repeat(w)).join(' | ') + ' |';
  const body   = rows.map(r =>
    '| ' + columns.map((c, i) => pad(r[c] ?? '', widths[i])).join(' | ') + ' |'
  );
  return [header, sep, ...body].join('\n');
}

/**
 * Render a styled HTML table fragment (no <html> wrapper).
 */
function htmlTableFragment(columns, rows, title = '') {
  const ths = columns.map(c => `<th>${escHtml(c)}</th>`).join('');
  const trs = rows.map(r =>
    '<tr>' + columns.map(c => `<td>${escHtml(String(r[c] ?? ''))}</td>`).join('') + '</tr>'
  ).join('\n');

  return `
<div class="rw2-table">
  ${title ? `<p class="rw2-table-title">${escHtml(title)}</p>` : ''}
  <table>
    <thead><tr>${ths}</tr></thead>
    <tbody>${trs}</tbody>
  </table>
</div>`.trim();
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Chart.js config builders (Node.js mirror of chart-builders.js) ─────────

function buildChartJsConfig(cfg, agg) {
  const { chartType } = cfg;

  if (chartType === 'scatter') {
    return {
      type: 'scatter',
      data: { datasets: [{ label: cfg.title, data: agg.points,
        backgroundColor: hex2rgba(PALETTE[0], 0.6), borderColor: PALETTE[0] }] },
      options: { responsive: true, maintainAspectRatio: false,
        scales: { x: { title: { display: true, text: cfg.xField } },
                  y: { title: { display: true, text: cfg.yField } } } }
    };
  }

  if (chartType === 'heatmap') {
    const max = Math.max(...agg.cells.map(c => c.v), 1);
    return {
      type: 'matrix',
      data: { datasets: [{ label: 'Count', data: agg.cells,
        backgroundColor: `__HEATMAP_FN__`,
        borderColor: '#fff', borderWidth: 2,
        width:  `__WIDTH_FN__`,
        height: `__HEIGHT_FN__` }] },
      options: { responsive: true, maintainAspectRatio: false,
        scales: { x: { type: 'category', labels: agg.xLabels },
                  y: { type: 'category', labels: agg.yLabels } } },
      __heatmapMax: max
    };
  }

  if (chartType === 'stackedBar') {
    return {
      type: 'bar',
      data: { labels: agg.labels,
        datasets: agg.series.map((s, i) => ({
          label: s.name, data: s.values,
          backgroundColor: hex2rgba(PALETTE[i % PALETTE.length], 0.82),
          borderColor: PALETTE[i % PALETTE.length], borderWidth: 1
        }))
      },
      options: { responsive: true, maintainAspectRatio: false,
        scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } } }
    };
  }

  // Bar, horizontalBar, line, area, pie, doughnut
  const { labels, values } = agg;
  const isHorizontal = chartType === 'horizontalBar';
  const isPie        = chartType === 'pie' || chartType === 'doughnut';
  const isLine       = chartType === 'line' || chartType === 'area';

  if (isPie) {
    return {
      type: chartType === 'doughnut' ? 'doughnut' : 'pie',
      data: { labels, datasets: [{
        data: values,
        backgroundColor: labels.map((_, i) => hex2rgba(PALETTE[i % PALETTE.length], 0.85)),
        borderColor: '#fff', borderWidth: 2
      }] },
      options: { responsive: true, maintainAspectRatio: false,
        plugins: { legend: { position: 'right' } } }
    };
  }

  if (isLine) {
    return {
      type: 'line',
      data: { labels, datasets: [{
        label: cfg.title, data: values,
        borderColor: PALETTE[0],
        backgroundColor: chartType === 'area' ? hex2rgba(PALETTE[0], 0.15) : 'transparent',
        borderWidth: 2, tension: 0.35, fill: chartType === 'area'
      }] },
      options: { responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { x: {}, y: { beginAtZero: true } } }
    };
  }

  // bar / horizontalBar
  return {
    type: 'bar',
    data: { labels, datasets: [{
      label: cfg.title, data: values,
      backgroundColor: labels.map((_, i) => hex2rgba(PALETTE[i % PALETTE.length], 0.8)),
      borderColor:     labels.map((_, i) => PALETTE[i % PALETTE.length]),
      borderWidth: 1, borderRadius: 3
    }] },
    options: { responsive: true, maintainAspectRatio: false,
      indexAxis: isHorizontal ? 'y' : 'x',
      plugins: { legend: { display: false } },
      scales: { x: {}, y: { beginAtZero: true } } }
  };
}

// ── Self-contained HTML page ──────────────────────────────────────────────────

/**
 * Generate a complete, self-contained HTML file for the given chart config.
 * The aggregated data is also embedded as a markdown table for reference.
 *
 * @param {object} chartJsCfg   — Chart.js config object
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} opts.subtitle
 * @param {string} opts.explanation
 * @param {string} opts.tableHtml   — embedded data table HTML fragment
 * @param {boolean} opts.isHeatmap
 * @param {number}  opts.heatmapMax
 * @returns {string}
 */
function buildChartHtml(chartJsCfg, { title = '', subtitle = '', explanation = '', tableHtml = '', isHeatmap = false, heatmapMax = 1 } = {}) {
  const cfgJson = JSON.stringify(chartJsCfg, null, 2);

  // Heatmap needs runtime functions that can't be serialised as JSON.
  // We inject them as a post-processing step in the output script.
  const heatmapInit = isHeatmap ? `
  // Patch in the functions that JSON.stringify cannot capture
  const ds = CONFIG.data.datasets[0];
  const _max = ${heatmapMax};
  ds.backgroundColor = function(ctx) {
    const v = ctx.dataset.data[ctx.dataIndex]?.v ?? 0;
    const t = _max > 0 ? v / _max : 0;
    const a = 0.1 + t * 0.85;
    return 'rgba(76,155,232,' + a + ')';
  };
  ds.width  = function(ctx) { const ca = ctx.chart.chartArea; return ca ? ca.width  / CONFIG.options.scales.x.labels.length - 2 : 30; };
  ds.height = function(ctx) { const ca = ctx.chart.chartArea; return ca ? ca.height / CONFIG.options.scales.y.labels.length - 2 : 30; };` : '';

  const matrixCdn = isHeatmap
    ? `<script src="https://cdn.jsdelivr.net/npm/chartjs-chart-matrix@2.0.2/dist/chartjs-chart-matrix.min.js"></script>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escHtml(title)}</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
${matrixCdn}
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #1e293b; padding: 40px 32px; }
  .rw2-header { margin-bottom: 28px; }
  .rw2-header h1 { font-size: 22px; font-weight: 700; }
  .rw2-header .subtitle { font-size: 13px; color: #64748b; margin-top: 4px; }
  .rw2-header .explanation { font-size: 13px; color: #6366f1; font-style: italic; margin-top: 4px; }
  .rw2-header .generated { font-size: 11px; color: #94a3b8; margin-top: 8px; }
  .chart-wrap { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 24px;
                box-shadow: 0 1px 4px rgba(0,0,0,0.06); position: relative;
                width: 100%; height: ${isHeatmap ? 'auto' : '420px'}; margin-bottom: 32px; }
  .chart-wrap canvas { ${isHeatmap ? 'min-height: 300px;' : ''} }
  .rw2-table { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 20px;
               box-shadow: 0 1px 4px rgba(0,0,0,0.06); overflow-x: auto; }
  .rw2-table-title { font-size: 13px; font-weight: 600; color: #64748b; margin-bottom: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { background: #f8fafc; border-bottom: 2px solid #e2e8f0; padding: 8px 12px;
       text-align: left; font-size: 11px; font-weight: 700; color: #64748b;
       text-transform: uppercase; letter-spacing: 0.05em; }
  td { padding: 7px 12px; border-bottom: 1px solid #f1f5f9; }
  tr:last-child td { border-bottom: none; }
  tr:hover td { background: #f8fafc; }
  @media print { body { background: #fff; padding: 20px; } .chart-wrap { box-shadow: none; } }
</style>
</head>
<body>

<div class="rw2-header">
  <h1>${escHtml(title)}</h1>
  ${subtitle    ? `<p class="subtitle">${escHtml(subtitle)}</p>`       : ''}
  ${explanation ? `<p class="explanation">${escHtml(explanation)}</p>` : ''}
  <p class="generated">Generated by rw2 · ${new Date().toLocaleString()}</p>
</div>

<div class="chart-wrap">
  <canvas id="rw2chart"></canvas>
</div>

${tableHtml ? `<div style="margin-top:8px"><p style="font-size:11px;color:#94a3b8;margin-bottom:8px;font-weight:600;text-transform:uppercase;letter-spacing:.05em">Underlying data</p>${tableHtml}</div>` : ''}

<script>
const CONFIG = ${cfgJson};
${heatmapInit}
new Chart(document.getElementById('rw2chart').getContext('2d'), CONFIG);
</script>

</body>
</html>`;
}

// ── Main render function ──────────────────────────────────────────────────────

/**
 * Render a report from config + raw data.
 *
 * @param {object} options
 * @param {object}   options.reportConfig   — chart config (chartType, groupField, …)
 * @param {object[]} options.data           — raw data rows
 * @param {object}   [options.filters]      — { field: value, date_from, date_to }
 * @param {string}   [options.groupBy]      — override reportConfig.groupField
 * @param {string}   [options.outputMode]   — 'table' | 'chart' | 'both'
 * @param {object[]} [options.fieldMeta]    — field metadata from analyseSchema
 * @returns {RenderResult}
 */
function render({ reportConfig, data, filters = {}, groupBy = null, outputMode = 'both', fieldMeta = null }) {
  if (!reportConfig) throw new Error('reportConfig is required');
  if (!Array.isArray(data) || data.length === 0) throw new Error('data must be a non-empty array');

  const cfg = {
    chartType:   reportConfig.chartType   || 'bar',
    groupField:  groupBy || reportConfig.groupField || null,
    breakField:  reportConfig.breakField  || null,
    xField:      reportConfig.xField      || null,
    yField:      reportConfig.yField      || null,
    datePeriod:  reportConfig.datePeriod  || null,
    aggType:     reportConfig.aggType     || 'count',
    aggField:    reportConfig.aggField    || null,
    title:       reportConfig.title       || 'Report',
    explanation: reportConfig.explanation || ''
  };

  // ── 1. Filter ──────────────────────────────────────────────────────────────
  const filtered = applyFilters(data, filters, fieldMeta);

  if (filtered.length === 0) {
    console.warn('[renderer] Warning: filters produced 0 rows.');
  }

  // ── 2. Aggregate ───────────────────────────────────────────────────────────
  let agg;
  const aggType   = cfg.aggType;
  const aggField  = cfg.aggField;
  const isTable   = cfg.chartType === 'table';
  const isScatter = cfg.chartType === 'scatter';
  const isHeatmap = cfg.chartType === 'heatmap';
  const isStacked = cfg.chartType === 'stackedBar';

  if (!isTable) {
    if (isScatter) {
      agg = makeScatter(filtered, cfg.xField, cfg.yField);
    } else if (isHeatmap) {
      const xF = cfg.groupField  || (fieldMeta?.find(f => f.type === 'string')?.name);
      const yF = cfg.breakField  || (fieldMeta?.filter(f => f.type === 'string')[1]?.name);
      agg = makeHeatmap(filtered, xF, yF);
    } else if (isStacked) {
      agg = pivotAggregate(filtered, cfg.groupField, cfg.breakField, aggType, aggField, cfg.datePeriod, fieldMeta);
    } else if (cfg.groupField) {
      agg = aggregate(filtered, cfg.groupField, aggType, aggField, cfg.datePeriod, fieldMeta);
    }
  }

  // ── 3. Build table data ────────────────────────────────────────────────────
  let tableColumns, tableRows;

  if (isTable || outputMode === 'table' || outputMode === 'both') {
    if (isTable) {
      // Raw filtered rows
      tableColumns = fieldMeta ? fieldMeta.map(f => f.name) : Object.keys(filtered[0] || {});
      tableRows    = filtered.slice(0, 1000);
    } else if (agg) {
      if (isStacked) {
        // One column per break value + group label
        tableColumns = ['Group', ...agg.series.map(s => s.name)];
        tableRows    = agg.labels.map((lbl, i) => {
          const row = { Group: lbl };
          agg.series.forEach(s => { row[s.name] = s.values[i]; });
          return row;
        });
      } else if (isScatter) {
        tableColumns = [cfg.xField || 'x', cfg.yField || 'y'];
        tableRows    = agg.points.map(p => ({ [cfg.xField || 'x']: p.x, [cfg.yField || 'y']: p.y }));
      } else if (isHeatmap) {
        tableColumns = ['x', 'y', 'count'];
        tableRows    = agg.cells.map(c => ({ x: c.x, y: c.y, count: c.v }));
      } else {
        const valLabel = aggType === 'count' ? 'count' : `${aggType}(${aggField})`;
        tableColumns   = [cfg.groupField || 'group', valLabel];
        tableRows      = agg.labels.map((lbl, i) => ({
          [cfg.groupField || 'group']: lbl,
          [valLabel]: agg.values[i]
        }));
      }
    }
  }

  const subtitle = [
    `${filtered.length.toLocaleString()} records`,
    aggField ? `${aggType} of ${aggField}` : aggType === 'count' ? 'count' : null,
    Object.keys(filters).length ? 'filtered' : null
  ].filter(Boolean).join(' · ');

  // ── 4. Build Chart.js config ───────────────────────────────────────────────
  let chartJsCfg = null;
  if (!isTable && agg && (outputMode === 'chart' || outputMode === 'both')) {
    chartJsCfg = buildChartJsConfig(cfg, agg);
  }

  // ── 5. Build outputs ───────────────────────────────────────────────────────
  const ascii    = tableColumns ? asciiTable(tableColumns, tableRows) : null;
  const bordered = tableColumns ? asciiTable(tableColumns, tableRows, { borders: true }) : null;
  const htmlFrag = tableColumns ? htmlTableFragment(tableColumns, tableRows, subtitle) : null;
  const chartHtml = chartJsCfg
    ? buildChartHtml(chartJsCfg, {
        title:       cfg.title,
        subtitle,
        explanation: cfg.explanation,
        tableHtml:   htmlFrag || '',
        isHeatmap,
        heatmapMax:  isHeatmap ? Math.max(...(agg.cells || []).map(c => c.v), 1) : 1
      })
    : null;

  // ── 6. Return result object ────────────────────────────────────────────────
  return new RenderResult({
    filtered, tableColumns, tableRows, agg, chartJsCfg,
    ascii, bordered, htmlFrag, chartHtml,
    cfg, subtitle,
    outputMode
  });
}

// ── RenderResult ──────────────────────────────────────────────────────────────

class RenderResult {
  constructor({ filtered, tableColumns, tableRows, agg, chartJsCfg,
                ascii, bordered, htmlFrag, chartHtml, cfg, subtitle, outputMode }) {
    /** The filtered raw rows (pre-aggregation) */
    this.filteredRows   = filtered;
    this.rowCount       = filtered.length;

    /** Aggregated table data */
    this.tableColumns   = tableColumns  || null;
    this.tableRows      = tableRows     || null;

    /** Aggregated chart data (labels/values or series or points/cells) */
    this.aggregated     = agg           || null;

    /** Chart.js configuration object */
    this.chartConfig    = chartJsCfg    || null;

    // Raw string outputs
    this._ascii    = ascii;
    this._bordered = bordered;
    this._htmlFrag = htmlFrag;
    this._chartHtml = chartHtml;

    this._cfg      = cfg;
    this.subtitle  = subtitle;
  }

  /**
   * Print the ASCII/markdown table to stdout.
   * @param {boolean} [borders=false] — use Unicode box-drawing characters
   */
  printTable(borders = false) {
    if (!this._ascii) { console.warn('[renderer] No table data to print.'); return this; }
    console.log(`\n${this._cfg.title}`);
    console.log(this.subtitle);
    console.log('');
    console.log(borders ? this._bordered : this._ascii);
    console.log(`\n${this.rowCount.toLocaleString()} source rows\n`);
    return this;
  }

  /**
   * Return the markdown table string.
   */
  toMarkdown() {
    return this._ascii || '';
  }

  /**
   * Return the styled HTML table fragment string.
   */
  toHtmlTable() {
    return this._htmlFrag || '';
  }

  /**
   * Return the full self-contained chart HTML page string.
   */
  toChartHtml() {
    return this._chartHtml || '';
  }

  /**
   * Save the chart as a self-contained HTML file.
   * @param {string} filename
   */
  saveChart(filename) {
    if (!this._chartHtml) throw new Error('No chart output — use outputMode "chart" or "both"');
    fs.writeFileSync(filename, this._chartHtml, 'utf8');
    console.log(`[renderer] Chart saved → ${path.resolve(filename)}`);
    return this;
  }

  /**
   * Save the markdown table to a .md file.
   * @param {string} filename
   */
  saveTable(filename) {
    if (!this._ascii) throw new Error('No table output');
    const content = `# ${this._cfg.title}\n\n${this.subtitle}\n\n${this._ascii}\n`;
    fs.writeFileSync(filename, content, 'utf8');
    console.log(`[renderer] Table saved → ${path.resolve(filename)}`);
    return this;
  }

  /**
   * Save both table and chart.
   * @param {string} basename — filename without extension
   */
  saveAll(basename) {
    if (this._ascii)     this.saveTable(`${basename}.md`);
    if (this._chartHtml) this.saveChart(`${basename}.html`);
    return this;
  }
}

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  render,
  applyFilters,
  aggregate,
  pivotAggregate,
  makeScatter,
  makeHeatmap,
  asciiTable,
  htmlTableFragment,
  RenderResult
};
