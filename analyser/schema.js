/**
 * analyser/schema.js — Schema analysis and report suggestion engine
 * Analyses an array of records and returns:
 *   - fields: detected types + statistics
 *   - suggestions: recommended report types with rationale
 *   - summary: plain-English description of the dataset
 */

// ── Field type detection ─────────────────────────────────────────────────────

function detectFieldType(name, values) {
  const sample = values.filter(v => v != null && v !== '').slice(0, 200);
  if (sample.length === 0) return { name, type: 'string', distinctCount: 0, sample: [] };

  // Date detection
  const dateHits = sample.filter(v => {
    if (typeof v !== 'string' || v.length < 6) return false;
    const d = new Date(v);
    return !isNaN(d.getTime());
  }).length;
  if (dateHits / sample.length > 0.7) {
    const dates = values
      .map(v => new Date(v))
      .filter(d => !isNaN(d.getTime()))
      .sort((a, b) => a - b);
    return {
      name, type: 'date',
      min: dates[0]?.toISOString().split('T')[0] ?? null,
      max: dates[dates.length - 1]?.toISOString().split('T')[0] ?? null,
      count: values.length
    };
  }

  // Number detection
  const numHits = sample.filter(v => v !== '' && v !== null && !isNaN(parseFloat(v)) && isFinite(v)).length;
  if (numHits / sample.length > 0.85) {
    const nums = values.map(v => parseFloat(v)).filter(n => !isNaN(n));
    const sum  = nums.reduce((a, b) => a + b, 0);
    return {
      name, type: 'number',
      min: Math.min(...nums),
      max: Math.max(...nums),
      avg: Math.round((sum / nums.length) * 100) / 100,
      count: values.length
    };
  }

  // String / categorical
  const distinct = [...new Set(values.map(v => String(v ?? '')))].filter(Boolean);
  return {
    name, type: 'string',
    distinctCount: distinct.length,
    sample: distinct.slice(0, 6),
    count: values.length
  };
}

// ── Suggestion engine ────────────────────────────────────────────────────────

/**
 * Each suggestion now carries a `config` object that maps directly to the
 * renderer's reportConfig shape, so the CLI (and any other consumer) can
 * render without an extra AI call.
 *
 * config shape mirrors renderer.render() reportConfig:
 *   { chartType, groupField, breakField, xField, yField,
 *     datePeriod, aggType, aggField, title }
 */
function generateSuggestions(fields, totalRecords) {
  const suggestions = [];
  const dateFields  = fields.filter(f => f.type === 'date');
  const numFields   = fields.filter(f => f.type === 'number');
  const catFields   = fields.filter(f => f.type === 'string' && f.distinctCount >= 2 && f.distinctCount <= 50);

  // Time-series trend
  if (dateFields.length > 0) {
    const df = dateFields[0];
    suggestions.push({
      label:    'Trend by month',
      query:    'show a line chart of records by month',
      rationale: `"${df.name}" spans ${df.min} to ${df.max} — ideal for spotting trends over time`,
      config: {
        chartType: 'line', groupField: df.name, datePeriod: 'month',
        aggType: 'count', aggField: null, title: 'Records by Month'
      }
    });
    suggestions.push({
      label:    'Volume by week',
      query:    'show a bar chart of records by week',
      rationale: `Weekly breakdown of ${totalRecords} records across "${df.name}"`,
      config: {
        chartType: 'bar', groupField: df.name, datePeriod: 'week',
        aggType: 'count', aggField: null, title: 'Records by Week'
      }
    });
  }

  // Category breakdowns
  catFields.slice(0, 3).forEach(f => {
    suggestions.push({
      label:    `By ${f.name}`,
      query:    `show a bar chart grouped by ${f.name}`,
      rationale: `"${f.name}" has ${f.distinctCount} distinct values — good for side-by-side comparison`,
      config: {
        chartType: 'bar', groupField: f.name, datePeriod: null,
        aggType: 'count', aggField: null, title: `Records by ${f.name}`
      }
    });
    if (f.distinctCount <= 10) {
      suggestions.push({
        label:    `${f.name} share`,
        query:    `pie chart of ${f.name}`,
        rationale: `${f.distinctCount} categories in "${f.name}" — suitable for proportion view`,
        config: {
          chartType: 'pie', groupField: f.name, datePeriod: null,
          aggType: 'count', aggField: null, title: `${f.name} Distribution`
        }
      });
    }
  });

  // Stacked bar: date on x-axis, first category as series breakdown
  if (catFields.length >= 1 && dateFields.length > 0) {
    const df = dateFields[0];
    const cf = catFields[0];
    suggestions.push({
      label:    `${cf.name} over time (stacked)`,
      query:    `stacked bar chart by month with a break on ${cf.name}`,
      rationale: `"${cf.name}" breakdown across "${df.name}" reveals composition changes month by month`,
      config: {
        chartType: 'stackedBar', groupField: df.name, breakField: cf.name,
        datePeriod: 'month', aggType: 'count', aggField: null,
        title: `${cf.name} by Month`
      }
    });
  }

  // Numeric aggregations
  numFields.slice(0, 2).forEach(nf => {
    catFields.slice(0, 1).forEach(cf => {
      suggestions.push({
        label:    `Avg ${nf.name} by ${cf.name}`,
        query:    `show average ${nf.name} by ${cf.name} as a horizontal bar chart`,
        rationale: `"${nf.name}" ranges ${nf.min}–${nf.max}; averaging across "${cf.name}" highlights outliers`,
        config: {
          chartType: 'horizontalBar', groupField: cf.name, datePeriod: null,
          aggType: 'avg', aggField: nf.name, title: `Avg ${nf.name} by ${cf.name}`
        }
      });
    });
  });

  // Heatmap
  const heatCandidates = catFields.filter(f => f.distinctCount <= 20);
  if (heatCandidates.length >= 2) {
    const [a, b] = heatCandidates;
    suggestions.push({
      label:    `Heatmap: ${a.name} vs ${b.name}`,
      query:    `show a heatmap of ${a.name} versus ${b.name}`,
      rationale: `Both fields have ≤20 values — heatmap reveals density patterns at intersections`,
      config: {
        chartType: 'heatmap', groupField: a.name, breakField: b.name,
        datePeriod: null, aggType: 'count', aggField: null,
        title: `${a.name} × ${b.name} Heatmap`
      }
    });
  }

  // Scatter (two numeric fields)
  if (numFields.length >= 2) {
    suggestions.push({
      label:    `${numFields[0].name} vs ${numFields[1].name}`,
      query:    `scatter plot of ${numFields[0].name} versus ${numFields[1].name}`,
      rationale: `Two numeric fields — scatter plot reveals correlation or clustering`,
      config: {
        chartType: 'scatter', xField: numFields[0].name, yField: numFields[1].name,
        groupField: null, datePeriod: null, aggType: 'count', aggField: null,
        title: `${numFields[0].name} vs ${numFields[1].name}`
      }
    });
  }

  // Table
  suggestions.push({
    label:    'Show as table',
    query:    'show me the data as a table',
    rationale: `View and filter all ${totalRecords} records with column selection`,
    config: {
      chartType: 'table', groupField: null, datePeriod: null,
      aggType: 'count', aggField: null, title: 'Data Table'
    }
  });

  return suggestions.slice(0, 9);
}

// ── Slice options ────────────────────────────────────────────────────────────

/**
 * Build the sliceOptions object: describes how each field can be used
 * interactively for filtering, grouping, and series breakdown.
 *
 * Dimension fields (string, date):
 *   filterValues  — sorted distinct values available for filter controls
 *   valuesTotal   — true distinct count across all records
 *   truncated     — true when filterValues is capped at MAX_FILTER_VALUES
 *   canGroupBy    — field is suitable as the primary group-by / X-axis
 *   canBreakBy    — field is suitable as a chart series / stacked breakdown
 *   datePeriods   — (date only) available period granularities
 *
 * Measure fields (number):
 *   aggregations  — supported aggregation functions
 *   canRatio      — can be expressed as a ratio with another measure
 *   ratioWith     — names of other measure fields usable as the denominator
 */
const MAX_FILTER_VALUES = 100;

function buildSliceOptions(fields, records) {
  const numFields  = fields.filter(f => f.type === 'number');
  const dimensions = [];
  const measures   = [];

  fields.forEach(f => {
    if (f.type === 'date') {
      dimensions.push({
        field:        f.name,
        type:         'date',
        filterValues: null,   // date fields use range (min/max) not a value list
        valuesTotal:  null,
        truncated:    false,
        canGroupBy:   true,
        canBreakBy:   false,  // too many values for a series dimension
        datePeriods:  ['day', 'week', 'month', 'quarter', 'year']
      });

    } else if (f.type === 'string') {
      const allVals  = records.map(r => r[f.name]).filter(v => v != null && v !== '');
      const distinct = [...new Set(allVals.map(String))].sort((a, b) => a.localeCompare(b));

      dimensions.push({
        field:        f.name,
        type:         'string',
        filterValues: distinct.slice(0, MAX_FILTER_VALUES),
        valuesTotal:  distinct.length,
        truncated:    distinct.length > MAX_FILTER_VALUES,
        // Group-by: useful when there are enough values to compare but not so
        // many that the chart becomes unreadable (capped at 100).
        canGroupBy:   f.distinctCount >= 2 && f.distinctCount <= 100,
        // Break-by: series colours become illegible beyond ~20 categories.
        canBreakBy:   f.distinctCount >= 2 && f.distinctCount <= 20
      });

    } else if (f.type === 'number') {
      measures.push({
        field:        f.name,
        aggregations: ['sum', 'avg', 'min', 'max', 'count'],
        // Ratios require at least one other numeric field to act as denominator.
        canRatio:     numFields.length >= 2,
        ratioWith:    numFields.filter(nf => nf.name !== f.name).map(nf => nf.name)
      });
    }
  });

  return { dimensions, measures };
}

// ── Summary text ─────────────────────────────────────────────────────────────

function buildSummary(fields, totalRecords) {
  const dateFields = fields.filter(f => f.type === 'date');
  const numFields  = fields.filter(f => f.type === 'number');
  const catFields  = fields.filter(f => f.type === 'string');

  let text = `${totalRecords.toLocaleString()} records across ${fields.length} fields.`;

  if (dateFields.length > 0) {
    const df = dateFields[0];
    text += ` Data spans ${df.min} to ${df.max}.`;
  }
  if (catFields.length > 0) {
    text += ` Dimensions: ${catFields.map(f => `${f.name} (${f.distinctCount} values)`).join(', ')}.`;
  }
  if (numFields.length > 0) {
    text += ` Measures: ${numFields.map(f => f.name).join(', ')}.`;
  }

  return text;
}

// ── Main export ──────────────────────────────────────────────────────────────

/**
 * Analyse an array of records.
 * @param {object[]} records
 * @returns {{
 *   fields:       object[],
 *   suggestions:  object[],
 *   summary:      string,
 *   sliceOptions: { dimensions: object[], measures: object[] }
 * }}
 */
function analyseSchema(records) {
  if (!Array.isArray(records) || records.length === 0) {
    return { fields: [], suggestions: [], summary: 'No data.', sliceOptions: { dimensions: [], measures: [] } };
  }

  // Collect all field names from across all records (handles sparse data)
  const allKeys = [...new Set(records.flatMap(r => Object.keys(r)))];

  const fields = allKeys.map(name => {
    const values = records.map(r => r[name]);
    return detectFieldType(name, values);
  });

  const suggestions  = generateSuggestions(fields, records.length);
  const summary      = buildSummary(fields, records.length);
  const sliceOptions = buildSliceOptions(fields, records);

  return { fields, suggestions, summary, sliceOptions };
}

module.exports = { analyseSchema };
