'use strict';

var fs   = require('fs');
var os   = require('os');
var path = require('path');

var MAX_EVENTS  = 2000;
var EVENTS_FILE = path.join(os.tmpdir(), 'vigilante-events.json');

var buffer    = [];
var callStack = [];
var spans     = {};
var lastFlush = 0;
var eventId   = 0;

function push(event) {
  event.id = ++eventId;
  if (!event.timestamp) event.timestamp = new Date().toISOString();

  if (buffer.length >= MAX_EVENTS) buffer.shift();
  buffer.push(event);

  // keep a live view of in-flight calls
  if (event.type === 'call') {
    var fn = event.source ? event.source.fn : event.fn;
    callStack.push({ fn: fn, depth: event.depth, timestamp: event.timestamp });
  } else if (event.type === 'return' || event.type === 'error') {
    var name = event.source ? event.source.fn : event.fn;
    for (var i = callStack.length - 1; i >= 0; i--) {
      if (callStack[i].fn === name) { callStack.splice(i, 1); break; }
    }
  }

  // update span boundaries
  if (event.spanId && spans[event.spanId]) {
    spans[event.spanId].eventRange[1] = event.id;
    spans[event.spanId].eventCount++;
  }

  // flush to disk periodically so the MCP server can pick it up
  var now = Date.now();
  if (now - lastFlush > 100) {
    lastFlush = now;
    var payload = JSON.stringify({ events: buffer, stack: callStack, spans: spans });
    fs.writeFile(EVENTS_FILE, payload, function() {});
  }
}

function startSpan(id, type, label, parentId) {
  spans[id] = {
    spanId:        id,
    type:          type,
    label:         label,
    parentSpanId:  parentId || null,
    startTime:     new Date().toISOString(),
    endTime:       null,
    eventRange:    [eventId + 1, eventId + 1],
    eventCount:    0,
  };
  return spans[id];
}

function endSpan(id, extra) {
  var span = spans[id];
  if (!span) return;
  span.endTime = new Date().toISOString();
  if (extra) Object.keys(extra).forEach(function(k) { span[k] = extra[k]; });
}

function dump(n) {
  return (n && n < buffer.length) ? buffer.slice(-n) : buffer.slice();
}

function clear() {
  buffer.length = 0;
  callStack.length = 0;
  Object.keys(spans).forEach(function(k) { delete spans[k]; });
  eventId = 0;
  try { fs.unlinkSync(EVENTS_FILE); } catch (_) {}
}

module.exports = {
  push: push,
  dump: dump,
  clear: clear,
  getStack: function() { return callStack.slice(); },
  startSpan: startSpan,
  endSpan: endSpan,
  getSpan: function(id) { return spans[id] || null; },
  getAllSpans: function() { return Object.values(spans); },
  EVENTS_FILE: EVENTS_FILE,
};
