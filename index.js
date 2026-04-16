#!/usr/bin/env node
/**
 * index.js — rw2 interactive CLI orchestrator
 *
 * Usage:
 *   node index.js
 *   RW2_API_URL=https://example.com/api/report node index.js
 *
 * Flow:
 *   1. Prompt for API URL (or read RW2_API_URL env var)
 *   2. Fetch data → analyse schema
 *   3. Display dataset summary
 *   4. Show suggested reports with rationale
 *   5. User selects a report
 *   6. Interactive filter / group-by / aggregation prompts
 *   7. Render: print table to terminal, build chart HTML
 *   8. Offer export (HTML chart, Markdown table)
 *   9. Ask to run another report or load new data
 */

'use strict';

const {
  intro, outro, text, select, multiselect, confirm,
  spinner, note, log, isCancel, cancel
} = require('@clack/prompts');

const { ApiClient }     = require('./api/client');
const { analyseSchema } = require('./analyser/schema');
const { render }        = require('./reports/renderer');

// ── Utilities ─────────────────────────────────────────────────────────────────

/** Exit cleanly if the user presses Escape / Ctrl-C at any prompt. */
function guard(val, msg = 'Cancelled') {
  if (isCancel(val)) { cancel(msg); process.exit(0); }
  return val;
}

/** Truncate a string to `max` chars with an ellipsis. */
function clamp(s, max = 72) {
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** Turn a title into a safe filename stem. */
function safeName(title) {
  return (title || 'report').replace(/[^a-z0-9]+/gi, '_').toLowerCase();
}

// ── Step 1 — URL prompt ───────────────────────────────────────────────────────

async function promptUrl() {
  const envUrl = process.env.RW2_API_URL || '';
  const url = guard(await text({
    message:      'Report API endpoint URL',
    placeholder:  envUrl || '(leave blank to use built-in mock data)',
    initialValue: envUrl
  }));
  return url.trim();
}

// ── Step 2 — Fetch + analyse ──────────────────────────────────────────────────

async function loadData(url) {
  const useMock = !url;
  const client  = new ApiClient({ baseUrl: url, useMock });

  const s = spinner();
  s.start(useMock ? 'Generating mock dataset…' : `Fetching ${url}…`);

  let rows;
  try {
    const res = await client.fetchReportData();
    rows = res.rows;
  } catch (err) {
    s.stop('Fetch failed');
    log.error(err.message);
    return null;
  }

  s.message('Analysing schema…');
  const analysis = analyseSchema(rows);
  s.stop(
    `✓ ${rows.length.toLocaleString()} rows · ` +
    `${analysis.fields.length} fields · ` +
    `${analysis.suggestions.length} report suggestions ready`
  );

  return { rows, ...analysis };   // { rows, fields, suggestions, sliceOptions, summary }
}

// ── Step 3 — Summary display ──────────────────────────────────────────────────

function showSummary({ summary, sliceOptions }) {
  const { dimensions, measures } = sliceOptions;

  const lines = [
    summary,
    ''
  ];

  if (dimensions.length) {
    lines.push('Dimensions : ' + dimensions.map(d => {
      const detail = d.type === 'date'
        ? 'date'
        : `${d.valuesTotal} values${d.truncated ? ' (truncated)' : ''}`;
      return `${d.field} (${detail})`;
    }).join(' · '));
  }

  if (measures.length) {
    lines.push('Measures   : ' + measures.map(m =>
      m.canRatio ? `${m.field} (ratio-able)` : m.field
    ).join(' · '));
  }

  note(lines.join('\n'), 'Dataset Overview');
}

// ── Step 4–5 — Report selection ───────────────────────────────────────────────

async function pickReport(suggestions) {
  const idx = guard(await select({
    message: 'Which report would you like to run?',
    options: [
      ...suggestions.map((s, i) => ({
        value: i,
        label: s.label,
        hint:  clamp(s.rationale)
      })),
      { value: -1, label: '↩  Load a different data source' }
    ]
  }));

  return idx === -1 ? null : suggestions[idx];
}

// ── Steps 6 — Filters, group-by, aggregation ──────────────────────────────────

async function buildOptions(sliceOptions, baseConfig) {
  const { dimensions, measures } = sliceOptions;
  const chartType    = baseConfig.chartType;
  const isTableMode  = chartType === 'table';
  const noGrouping   = ['scatter', 'table'].includes(chartType);

  const filters    = {};
  let groupField   = baseConfig.groupField  ?? null;
  let aggType      = baseConfig.aggType     ?? 'count';
  let aggField     = baseConfig.aggField    ?? null;
  let datePeriod   = baseConfig.datePeriod  ?? null;

  // ── Date range ─────────────────────────────────────────────────────────────
  const dateDim = dimensions.find(d => d.type === 'date');
  if (dateDim) {
    const wantDate = guard(await confirm({
      message:      `Filter by date range? (field: "${dateDim.field}")`,
      initialValue: false
    }));

    if (wantDate) {
      const from = guard(await text({
        message:     'From date  (YYYY-MM-DD — leave blank for no lower bound)',
        placeholder: 'e.g. 2024-01-01'
      }));
      const to = guard(await text({
        message:     'To date    (YYYY-MM-DD — leave blank for no upper bound)',
        placeholder: 'e.g. 2024-12-31'
      }));
      if (from.trim()) filters.date_from = from.trim();
      if (to.trim())   filters.date_to   = to.trim();
    }

    // Date granularity — only when this date field is the group-by axis
    if (!noGrouping && groupField === dateDim.field) {
      datePeriod = guard(await select({
        message:      'Date granularity for grouping',
        options:      dateDim.datePeriods.map(p => ({
          value: p,
          label: p.charAt(0).toUpperCase() + p.slice(1)
        })),
        initialValue: datePeriod ?? 'month'
      }));
    }
  }

  // ── Value filters (one prompt per string dimension) ────────────────────────
  const strDims = dimensions.filter(d =>
    d.type === 'string' && d.filterValues && d.filterValues.length > 0
  );

  for (const dim of strDims) {
    const wantFilter = guard(await confirm({
      message:      `Filter by "${dim.field}"?  (${dim.valuesTotal} distinct values)`,
      initialValue: false
    }));
    if (!wantFilter) continue;

    if (dim.truncated) {
      // Too many values — fall back to free-text
      const val = guard(await text({
        message:     `Enter a value for "${dim.field}"`,
        placeholder: dim.filterValues.slice(0, 4).join(', ') + '…'
      }));
      if (val.trim()) filters[dim.field] = val.trim();
    } else {
      const chosen = guard(await multiselect({
        message:  `Include which values of "${dim.field}"?`,
        options:  dim.filterValues.map(v => ({ value: v, label: v })),
        required: false
      }));
      // multiselect returns [] when nothing chosen (and not required)
      if (Array.isArray(chosen) && chosen.length > 0) {
        filters[dim.field] = chosen;
      }
    }
  }

  // ── Group-by override ──────────────────────────────────────────────────────
  const groupable = dimensions.filter(d => d.canGroupBy);
  if (!noGrouping && groupable.length > 1) {
    const wantGroup = guard(await confirm({
      message:      'Override the group-by / X-axis field?',
      initialValue: false
    }));
    if (wantGroup) {
      groupField = guard(await select({
        message: 'Group by field',
        options: groupable.map(d => ({
          value: d.field,
          label: d.field,
          hint:  d.type === 'date' ? 'date — will apply granularity' : `${d.valuesTotal} values`
        }))
      }));

      // If the user just picked a date field, ask for granularity
      if (dimensions.find(d => d.field === groupField && d.type === 'date')) {
        const dateDimNew = dimensions.find(d => d.field === groupField);
        datePeriod = guard(await select({
          message: 'Date granularity',
          options: dateDimNew.datePeriods.map(p => ({
            value: p, label: p.charAt(0).toUpperCase() + p.slice(1)
          }))
        }));
      }
    }
  }

  // ── Aggregation ────────────────────────────────────────────────────────────
  if (measures.length > 0 && !isTableMode) {
    const wantAgg = guard(await confirm({
      message:      'Customise aggregation?',
      // Default to yes when the suggestion already uses a measure
      initialValue: aggField !== null
    }));

    if (wantAgg) {
      aggType = guard(await select({
        message: 'Aggregation function',
        options: [
          { value: 'count', label: 'COUNT', hint: 'number of records in each group' },
          { value: 'sum',   label: 'SUM',   hint: 'total value of a measure'        },
          { value: 'avg',   label: 'AVG',   hint: 'mean value of a measure'         },
          { value: 'min',   label: 'MIN',   hint: 'smallest value in each group'    },
          { value: 'max',   label: 'MAX',   hint: 'largest value in each group'     }
        ]
      }));

      if (aggType !== 'count') {
        aggField = guard(await select({
          message: 'Measure to aggregate',
          options: measures.map(m => ({
            value: m.field,
            label: m.field,
            hint:  m.canRatio
              ? `can form a ratio with: ${m.ratioWith.join(', ')}`
              : undefined
          }))
        }));
      } else {
        aggField = null;
      }
    }
  }

  return { filters, groupField, aggType, aggField, datePeriod };
}

// ── Step 7 — Render ───────────────────────────────────────────────────────────

async function runReport(session, suggestion, options) {
  // Merge user overrides on top of the suggestion's base config
  const reportConfig = {
    ...suggestion.config,
    groupField:  options.groupField  ?? suggestion.config.groupField,
    aggType:     options.aggType     ?? suggestion.config.aggType,
    aggField:    options.aggField    !== undefined ? options.aggField : suggestion.config.aggField,
    datePeriod:  options.datePeriod  ?? suggestion.config.datePeriod
  };

  const s = spinner();
  s.start('Rendering report…');

  let result;
  try {
    result = render({
      reportConfig,
      data:       session.rows,
      filters:    options.filters,
      outputMode: 'both',
      fieldMeta:  session.fields
    });

    const groupCount = result.tableRows?.length ?? '?';
    s.stop(`✓ ${result.rowCount.toLocaleString()} rows after filters · ${groupCount} groups`);
  } catch (err) {
    s.stop('Render failed');
    log.error(err.message);
    return null;
  }

  // Print the aggregated table to the terminal
  result.printTable();

  if (reportConfig.chartType !== 'table') {
    log.info('Chart output is ready — choose an export option below to save it.');
  }

  return result;
}

// ── Step 8 — Export ───────────────────────────────────────────────────────────

async function promptExport(result, title) {
  if (!result) return;

  const action = guard(await select({
    message: 'Save output?',
    options: [
      { value: 'none',  label: 'No — continue without saving'           },
      { value: 'chart', label: 'Save chart as self-contained HTML'       },
      { value: 'table', label: 'Save data table as Markdown (.md)'       },
      { value: 'both',  label: 'Save both HTML chart and Markdown table' }
    ]
  }));

  if (action === 'none') return;

  const base = guard(await text({
    message:      'Base filename (without extension)',
    initialValue: safeName(title)
  }));

  try {
    if (action === 'chart' || action === 'both') {
      result.saveChart(`${base}.html`);
      log.success(`Chart saved → ${base}.html`);
    }
    if (action === 'table' || action === 'both') {
      result.saveTable(`${base}.md`);
      log.success(`Table saved → ${base}.md`);
    }
  } catch (err) {
    log.error('Save failed: ' + err.message);
  }
}

// ── Step 9 — Continue? ────────────────────────────────────────────────────────

async function promptNext() {
  return guard(await select({
    message: 'What next?',
    options: [
      { value: 'another', label: 'Run another report on this dataset'        },
      { value: 'reload',  label: 'Load a different data source'              },
      { value: 'exit',    label: 'Exit'                                      }
    ]
  }));
}

// ── Main loop ─────────────────────────────────────────────────────────────────

async function main() {
  console.clear();
  intro('  rw2 · Report Writer & Data Visualiser  ');

  let session = null;   // loaded dataset; null = need to (re)load

  // Outer loop: allows reloading a new data source without restarting
  outer: while (true) {

    // ── Load data ─────────────────────────────────────────────────────────────
    if (!session) {
      const url = await promptUrl();
      session   = await loadData(url);

      if (!session) {
        const retry = guard(await confirm({ message: 'Try a different URL?', initialValue: true }));
        if (!retry) break outer;
        continue outer;
      }
    }

    showSummary(session);

    // Inner loop: run multiple reports against the same loaded dataset
    while (true) {
      // ── Select report ───────────────────────────────────────────────────────
      const suggestion = await pickReport(session.suggestions);
      if (!suggestion) {
        // User chose "load a different source" from the report list
        session = null;
        continue outer;
      }

      // ── Configure filters / grouping ────────────────────────────────────────
      const options = await buildOptions(session.sliceOptions, suggestion.config);

      // ── Render ──────────────────────────────────────────────────────────────
      const result = await runReport(session, suggestion, options);

      // ── Export ──────────────────────────────────────────────────────────────
      await promptExport(result, suggestion.config.title);

      // ── Continue? ────────────────────────────────────────────────────────────
      const next = await promptNext();
      if (next === 'another') continue;           // stay on same dataset
      if (next === 'reload')  { session = null; continue outer; }
      break outer;                                // exit
    }
  }

  outro('Goodbye!');
}

main().catch(err => {
  log.error(err.stack || err.message);
  process.exit(1);
});
