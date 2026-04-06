'use strict';

// MCP server for Vigilante. Language-agnostic — reads the universal
// event format from disk and serves queries to any connected LLM.
// Transport: stdio. Start with: node vigilante/server.js

var { Server }               = require('@modelcontextprotocol/sdk/server/index.js');
var { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
var {
  ListResourcesRequestSchema, ReadResourceRequestSchema,
  ListToolsRequestSchema, CallToolRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

var fs = require('fs');
var { EVENTS_FILE } = require('./context');

// -- state reader

function readState() {
  try { return JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8')); }
  catch (_) { return { events: [], stack: [], spans: {} }; }
}

function parseTs(s) {
  if (!s) return null;
  var d = new Date(s);
  return isNaN(d.getTime()) ? null : d.getTime();
}

// -- filter functions (composable pipeline)

function bySince(events, id) {
  return id == null ? events : events.filter(function(e) { return e.id > id; });
}

function byTime(events, from, to) {
  var a = parseTs(from), b = parseTs(to);
  if (!a && !b) return events;
  return events.filter(function(e) {
    var t = parseTs(e.timestamp);
    if (!t) return true;
    return (!a || t >= a) && (!b || t <= b);
  });
}

function bySpan(events, id) {
  return id ? events.filter(function(e) { return e.spanId === id; }) : events;
}

function byTrack(events, keyPath) {
  if (!keyPath) return events;
  var parts  = keyPath.split('.');
  var topKey = parts[0];

  function dig(obj, keys) {
    var cur = obj;
    for (var i = 0; i < keys.length; i++) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = cur[keys[i]];
    }
    return cur;
  }

  function has(obj) {
    if (!obj || typeof obj !== 'object') return false;
    if (dig(obj, parts) !== undefined) return true;
    try { return JSON.stringify(obj).indexOf('"' + topKey + '"') !== -1; }
    catch (_) { return false; }
  }

  var out = [];
  events.forEach(function(e) {
    if (!e.data) return;
    var match = false, state;

    if (Array.isArray(e.data.args)) {
      for (var i = 0; i < e.data.args.length; i++) {
        if (has(e.data.args[i])) {
          match = true;
          state = dig(e.data.args[i], parts);
          if (state === undefined) state = e.data.args[i];
          break;
        }
      }
    }
    if (!match && e.data.result !== undefined && has(e.data.result)) {
      match = true; state = dig(e.data.result, parts) || e.data.result;
    }
    if (!match && e.data.key === parts[parts.length - 1]) {
      match = true; state = { from: e.data.from, to: e.data.to };
    }
    if (!match && e.data.key && has(e.data)) {
      match = true; state = e.data;
    }
    if (!match && e.data.body && has(e.data.body)) {
      match = true; state = dig(e.data.body, parts) || e.data.body;
    }

    if (match) {
      var copy = JSON.parse(JSON.stringify(e));
      copy._tracked = { keyPath: keyPath, state: state };
      out.push(copy);
    }
  });
  return out;
}

function byKeywords(events, q, limit) {
  if (!q || q.trim() === '' || q.trim().toLowerCase() === 'all') return events.slice(-limit);
  q = q.toLowerCase();

  var rules = [
    { kw: ['error','exception','crash','fail','throw'],  fn: function(e) { return e.type === 'error'; } },
    { kw: ['mutation','mutate','change','modif'],        fn: function(e) { return e.type === 'mutation'; } },
    { kw: ['request','http','endpoint','route','url'],   fn: function(e) { return e.type === 'io_start' || e.type === 'io_end'; } },
    { kw: ['response','status','statuscode'],            fn: function(e) { return e.type === 'io_end'; } },
    { kw: ['call','function','invoke','argument'],       fn: function(e) { return e.type === 'call' || e.type === 'return'; } },
    { kw: ['payment','balance','charge','amount'],       fn: function(e) { return JSON.stringify(e).toLowerCase().match(/payment|balance|charge|amount/); } },
    { kw: ['login','auth','token','session'],            fn: function(e) { return JSON.stringify(e).toLowerCase().match(/login|auth|token|session/); } },
    { kw: ['admin','permission','role','forbidden'],     fn: function(e) { return JSON.stringify(e).toLowerCase().match(/admin|permission|role|forbidden/); } },
  ];

  for (var i = 0; i < rules.length; i++) {
    if (rules[i].kw.some(function(k) { return q.indexOf(k) !== -1; })) {
      var hits = events.filter(rules[i].fn);
      if (hits.length) return hits.slice(-limit);
    }
  }
  return events.slice(-limit);
}

// -- formatters

function toTree(events) {
  var root = [], stack = [];
  events.forEach(function(e) {
    var node = JSON.parse(JSON.stringify(e));
    node.children = [];
    var d = e.depth || 0;
    while (stack.length && stack[stack.length - 1].d >= d) stack.pop();
    if (stack.length) stack[stack.length - 1].n.children.push(node);
    else root.push(node);
    if (e.type === 'call') stack.push({ d: d, n: node });
  });
  return root;
}

// -- diff

function diffSpans(events, spans, idA, idB) {
  var a = events.filter(function(e) { return e.spanId === idA; });
  var b = events.filter(function(e) { return e.spanId === idB; });

  var callsA = a.filter(function(e) { return e.type === 'call'; });
  var callsB = b.filter(function(e) { return e.type === 'call'; });
  var fnsA = callsA.map(function(e) { return e.source ? e.source.fn : '?'; });
  var fnsB = callsB.map(function(e) { return e.source ? e.source.fn : '?'; });

  var diffs = [];
  var len = Math.max(callsA.length, callsB.length);
  for (var i = 0; i < len; i++) {
    var ca = callsA[i], cb = callsB[i];
    if (!ca || !cb) diffs.push({ index: i, onlyIn: ca ? idA : idB, call: ca || cb });
    else if (JSON.stringify(ca.data) !== JSON.stringify(cb.data))
      diffs.push({ index: i, fn: ca.source ? ca.source.fn : '?', argsA: ca.data.args, argsB: cb.data.args });
  }

  var resA = a.find(function(e) { return e.type === 'io_end'; });
  var resB = b.find(function(e) { return e.type === 'io_end'; });

  return {
    spanA: { spanId: idA, label: (spans[idA] || {}).label, events: a.length },
    spanB: { spanId: idB, label: (spans[idB] || {}).label, events: b.length },
    callSequence: { a: fnsA, b: fnsB, same: JSON.stringify(fnsA) === JSON.stringify(fnsB) },
    mutations: {
      a: a.filter(function(e) { return e.type === 'mutation'; }).map(function(e) { return e.data; }),
      b: b.filter(function(e) { return e.type === 'mutation'; }).map(function(e) { return e.data; }),
    },
    errors: {
      a: a.filter(function(e) { return e.type === 'error'; }).map(function(e) { return e.data; }),
      b: b.filter(function(e) { return e.type === 'error'; }).map(function(e) { return e.data; }),
    },
    response: { a: resA ? resA.data : null, b: resB ? resB.data : null },
    callDiffs: diffs,
  };
}

// -- dataflow

function dataflow(events, keyPath) {
  var tracked = byTrack(events, keyPath);
  var actions = { call: 'passed as argument', return: 'returned', mutation: 'mutated', io_start: 'received in request', io_end: 'sent in response' };
  return {
    keyPath: keyPath,
    steps: tracked.map(function(e) {
      return {
        id: e.id, type: e.type, fn: e.source ? e.source.fn : null,
        spanId: e.spanId, action: actions[e.type] || e.type,
        state: e._tracked ? e._tracked.state : null,
      };
    }),
  };
}

// -- help text (returned by vigilante_help tool)

var HELP_TEXT = [
  'Vigilante — runtime event debugger for LLMs',
  '',
  'RESOURCES (read these for context):',
  '  vigilante://spans     — summary of all HTTP request spans (method, path, status, event count)',
  '  vigilante://events    — full event buffer',
  '  vigilante://context/stack — current call stack',
  '',
  'TOOL: vigilante_query',
  '',
  '  Params:',
  '    question  (string, required)  Natural language filter. Use "all" to skip keyword filtering.',
  '    spanId    (string)   Filter to one span, e.g. "http-3". Read vigilante://spans first.',
  '    since     (number)   Events after this ID. For polling: remember last ID you saw.',
  '    from/to   (string)   ISO timestamp range filter.',
  '    track     (string)   Follow a key path like "user.balance" through all events.',
  '    dataflow  (string)   Trace how a key path flows: read -> pass -> mutate -> return.',
  '    diff      (array)    Compare two spans: ["http-1", "http-3"]. Shows arg/mutation diffs.',
  '    format    (string)   "flat" (default) or "tree" (nested by call depth).',
  '    limit     (number)   Max events returned. Default 50, max 500.',
  '',
  '  Filter pipeline: since -> time range -> span -> track -> keywords -> limit -> format',
  '',
  'WORKFLOW:',
  '  1. Read vigilante://spans to see what requests were made',
  '  2. Pick a span and query it: { question: "all", spanId: "http-3" }',
  '  3. Track data: { question: "all", track: "user.balance" }',
  '  4. Compare spans: { question: "all", diff: ["http-1", "http-3"] }',
  '  5. Get the call tree: { question: "all", spanId: "http-3", format: "tree" }',
  '',
  'EVENT TYPES: call, return, error, mutation, io_start, io_end',
  '',
  'Each event has: id, timestamp, type, spanId, depth, source (module + fn), data',
].join('\n');

// -- server setup

var server = new Server(
  { name: 'vigilante', version: '0.2.0' },
  { capabilities: { resources: {}, tools: {} } }
);

// resources

server.setRequestHandler(ListResourcesRequestSchema, async function() {
  return {
    resources: [
      { uri: 'vigilante://spans',         name: 'Spans',      mimeType: 'application/json', description: 'Summary of HTTP request spans with method, path, status, timing, and event count. Read this first to find span IDs.' },
      { uri: 'vigilante://events',        name: 'Events',     mimeType: 'application/json', description: 'Full event buffer. Each event has id, timestamp, type, spanId, source, and data.' },
      { uri: 'vigilante://context/stack', name: 'Call Stack',  mimeType: 'application/json', description: 'Currently in-flight function calls.' },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async function(req) {
  var uri = req.params.uri, state = readState();

  if (uri === 'vigilante://events') {
    return { contents: [{ uri: uri, mimeType: 'application/json', text: JSON.stringify(state.events, null, 2) }] };
  }
  if (uri === 'vigilante://spans') {
    var list = Object.values(state.spans || {}).map(function(s) {
      return { spanId: s.spanId, type: s.type, label: s.label, parentSpanId: s.parentSpanId,
               startTime: s.startTime, endTime: s.endTime, statusCode: s.statusCode || null,
               eventRange: s.eventRange, eventCount: s.eventCount };
    });
    return { contents: [{ uri: uri, mimeType: 'application/json', text: JSON.stringify(list, null, 2) }] };
  }
  if (uri === 'vigilante://context/stack') {
    return { contents: [{ uri: uri, mimeType: 'application/json', text: JSON.stringify(state.stack, null, 2) }] };
  }
  throw new Error('unknown resource: ' + uri);
});

// tools

server.setRequestHandler(ListToolsRequestSchema, async function() {
  return { tools: [
    {
      name: 'vigilante_help',
      description: 'Show how to use Vigilante. Call this first to understand available resources, query parameters, and recommended workflow.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'vigilante_query',
      description: 'Query runtime events. Supports span filtering, time ranges, data tracking, span diffing, and call tree formatting. Call vigilante_help first if unsure how to use.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Natural language filter, or "all" to skip keyword matching.' },
          spanId:   { type: 'string', description: 'Filter to one span. Read vigilante://spans to find IDs.' },
          since:    { type: 'number', description: 'Only events after this event ID.' },
          from:     { type: 'string', description: 'ISO timestamp — events at or after.' },
          to:       { type: 'string', description: 'ISO timestamp — events at or before.' },
          track:    { type: 'string', description: 'Follow a key path (e.g. "user.balance") through all events.' },
          dataflow: { type: 'string', description: 'Trace data flow for a key path through function calls.' },
          diff:     { type: 'array', items: { type: 'string' }, description: 'Compare two spans: ["http-1", "http-3"].' },
          format:   { type: 'string', enum: ['flat', 'tree'], description: '"flat" (default) or "tree" (nested by depth).' },
          limit:    { type: 'number', description: 'Max events to return. Default 50, max 500.' },
        },
        required: ['question'],
      },
    },
  ]};
});

server.setRequestHandler(CallToolRequestSchema, async function(req) {
  var name = req.params.name;

  if (name === 'vigilante_help') {
    return { content: [{ type: 'text', text: HELP_TEXT }] };
  }

  if (name !== 'vigilante_query') throw new Error('unknown tool: ' + name);

  var args  = req.params.arguments || {};
  var q     = String(args.question || '');
  var limit = Math.min(Number(args.limit) || 50, 500);
  var state = readState();
  var events = state.events, spans = state.spans || {};

  if (!events.length) {
    return { content: [{ type: 'text',
      text: 'No events yet. Make sure the app is running with Vigilante instrumentation.\nEvents file: ' + EVENTS_FILE }] };
  }

  // diff mode
  if (args.diff && Array.isArray(args.diff) && args.diff.length === 2) {
    return { content: [{ type: 'text', text: JSON.stringify(diffSpans(events, spans, args.diff[0], args.diff[1]), null, 2) }] };
  }

  // dataflow mode
  if (args.dataflow) {
    return { content: [{ type: 'text', text: JSON.stringify(dataflow(events, args.dataflow), null, 2) }] };
  }

  // filter pipeline
  var filtered = events;
  if (args.since != null)    filtered = bySince(filtered, Number(args.since));
  if (args.from || args.to)  filtered = byTime(filtered, args.from, args.to);
  if (args.spanId)           filtered = bySpan(filtered, args.spanId);
  if (args.track)            filtered = byTrack(filtered, args.track);

  var matched = byKeywords(filtered, q, limit);
  var output  = args.format === 'tree' ? toTree(matched) : matched;

  var result = { question: q, totalEvents: events.length, filteredCount: filtered.length, matchedCount: matched.length, events: output };
  if (args.spanId && spans[args.spanId]) result.span = spans[args.spanId];

  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
});

// start

(async function() {
  await server.connect(new StdioServerTransport());
  process.stderr.write('[vigilante] mcp server ready\n');
  process.stderr.write('[vigilante] events: ' + EVENTS_FILE + '\n');
})().catch(function(err) {
  process.stderr.write('[vigilante] fatal: ' + err.message + '\n');
  process.exit(1);
});
