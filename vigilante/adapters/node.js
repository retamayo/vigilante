'use strict';

// Node.js adaptor for Vigilante.
// Usage: node --require ./vigilante/adapters/node.js app.js
//
// Hooks Module._load to wrap user-land exports and http.createServer
// to capture request/response pairs. Skips node_modules internals.

var Module = require('module');
var http   = require('http');
var { AsyncLocalStorage } = require('async_hooks');
var ctx    = require('../context');

// -- span tracking

var spanStore   = new AsyncLocalStorage();
var httpCounter = 0;
var activeSpan  = null;

function spanId() {
  var store = spanStore.getStore();
  return store ? store.spanId : activeSpan;
}

var depth = 0;

// -- redaction

var SENSITIVE = /password|passwd|secret|token|api.?key|auth|credential|session.?id|cookie|csrf|jwt/i;

function redact(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redact);
  var out = {};
  Object.keys(obj).forEach(function(k) {
    if (SENSITIVE.test(k)) out[k] = '[redacted]';
    else if (typeof obj[k] === 'object' && obj[k]) out[k] = redact(obj[k]);
    else out[k] = obj[k];
  });
  return out;
}

// -- serialisation

function ts() { return new Date().toISOString(); }

function safe(val, d) {
  d = d || 0;
  if (d > 2)                    return '[...]';
  if (val == null)              return val;
  if (typeof val === 'function') return '[Function: ' + (val.name || 'anon') + ']';
  if (typeof val === 'symbol')  return val.toString();
  if (typeof val === 'bigint')  return val.toString() + 'n';
  if (typeof val !== 'object')  return val;
  if (val instanceof Error)     return { __error: val.name, message: val.message };
  if (val instanceof Date)      return val.toISOString();
  if (Buffer.isBuffer(val))     return '[Buffer(' + val.length + ')]';

  if (Array.isArray(val)) {
    var arr = val.slice(0, 5).map(function(v) { return safe(v, d + 1); });
    if (val.length > 5) arr.push('...(' + (val.length - 5) + ' more)');
    return arr;
  }

  var keys = Object.keys(val);
  var out  = {};
  var cap  = Math.min(keys.length, 10);
  for (var i = 0; i < cap; i++) {
    try { out[keys[i]] = safe(val[keys[i]], d + 1); } catch (_) { out[keys[i]] = '[unreadable]'; }
  }
  if (keys.length > 10) out['...'] = '(' + (keys.length - 10) + ' more keys)';
  return out;
}

function snap(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val) || val instanceof Error) return null;
  try { return JSON.parse(JSON.stringify(safe(val))); } catch (_) { return null; }
}

function diffMutations(before, after, fn, mod, d) {
  if (!before || !after) return;
  // both are safe()-serialised snapshots, so comparison is consistent
  var keys = new Set(Object.keys(before).concat(Object.keys(after)));
  keys.forEach(function(k) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) {
      ctx.push({
        timestamp: ts(), type: 'mutation', spanId: spanId(), depth: d,
        source: { module: mod, fn: fn },
        data: redact({ target: fn, key: k, from: before[k], to: after[k] }),
      });
    }
  });
}

function tryJson(s) { try { return JSON.parse(s); } catch (_) { return null; } }

// -- function wrapper

function wrap(fn, name, mod) {
  if (!fn || fn.__v) return fn;

  function instrumented() {
    var args = Array.prototype.slice.call(arguments);
    var d    = depth++;

    var meta = args.map(function(a) { return { ref: a, before: snap(a) }; });

    ctx.push({
      timestamp: ts(), type: 'call', spanId: spanId(), depth: d,
      source: { module: mod, fn: name },
      data: { args: args.map(function(a) { return redact(safe(a)); }) },
    });

    var result;
    try {
      result = fn.apply(this, args);
    } catch (err) {
      depth--;
      ctx.push({
        timestamp: ts(), type: 'error', spanId: spanId(), depth: d,
        source: { module: mod, fn: name },
        data: { message: err.message, stack: err.stack },
      });
      throw err;
    }

    for (var i = 0; i < meta.length; i++) {
      if (meta[i].before) diffMutations(meta[i].before, snap(meta[i].ref), name, mod, d);
    }

    if (result && typeof result.then === 'function') {
      depth--;
      return result.then(function(v) {
        ctx.push({
          timestamp: ts(), type: 'return', spanId: spanId(), depth: d,
          source: { module: mod, fn: name },
          data: { result: redact(safe(v)) },
        });
        return v;
      }, function(err) {
        ctx.push({
          timestamp: ts(), type: 'error', spanId: spanId(), depth: d,
          source: { module: mod, fn: name },
          data: { message: err.message, stack: err.stack },
        });
        throw err;
      });
    }

    depth--;
    ctx.push({
      timestamp: ts(), type: 'return', spanId: spanId(), depth: d,
      source: { module: mod, fn: name },
      data: { result: redact(safe(result)) },
    });
    return result;
  }

  instrumented.__v = true;
  instrumented.__original = fn;
  try {
    Object.defineProperty(instrumented, 'name', { value: name, configurable: true });
    instrumented.prototype = fn.prototype;
  } catch (_) {}
  return instrumented;
}

function instrumentExports(exp, mod) {
  if (!exp || typeof exp !== 'object') return;
  var seen = new WeakSet();

  (function visit(obj) {
    if (!obj || seen.has(obj)) return;
    seen.add(obj);
    Object.keys(obj).forEach(function(k) {
      try {
        var v = obj[k];
        if (typeof v !== 'function' || v.__v) return;
        if (k[0] >= 'A' && k[0] <= 'Z') return;
        obj[k] = wrap(v, k, mod);
      } catch (_) {}
    });
  })(exp);
}

// -- Module._load hook

var origLoad = Module._load;
Module._load = function(request, parent, isMain) {
  var exp = origLoad.apply(this, arguments);
  if (typeof request !== 'string' || request[0] !== '.') return exp;
  if (parent && parent.filename && parent.filename.indexOf('node_modules') !== -1) return exp;
  try {
    if (Module._resolveFilename(request, parent).indexOf('vigilante') !== -1) return exp;
  } catch (_) { return exp; }
  try { instrumentExports(exp, request); } catch (_) {}
  return exp;
};

// -- HTTP hook

var origCreateServer = http.createServer;
http.createServer = function() {
  var server = origCreateServer.apply(http, arguments);

  server.on('request', function(req, res) {
    var sid   = 'http-' + (++httpCounter);
    var label = req.method + ' ' + req.url;
    ctx.startSpan(sid, 'http', label, null);
    activeSpan = sid;

    spanStore.run({ spanId: sid }, function() {
      ctx.push({
        timestamp: ts(), type: 'io_start', spanId: sid, depth: 0, source: null,
        data: {
          method: req.method, path: req.url,
          headers: {
            'content-type':   req.headers['content-type'] || null,
            'content-length': req.headers['content-length'] || null,
            authorization:    req.headers['authorization'] ? '[redacted]' : null,
          },
        },
      });

      var origEnd   = res.end.bind(res);
      var origWrite = res.write.bind(res);
      var chunks    = [];

      res.write = function(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return origWrite.apply(res, arguments);
      };

      res.end = function(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));

        if (req.body && Object.keys(req.body).length > 0) {
          ctx.push({
            timestamp: ts(), type: 'io_start', spanId: sid, depth: 0, source: null,
            data: { method: req.method, path: req.url, body: redact(safe(req.body)) },
          });
        }

        var body = Buffer.concat(chunks).toString();
        ctx.push({
          timestamp: ts(), type: 'io_end', spanId: sid, depth: 0, source: null,
          data: { path: req.url, statusCode: res.statusCode, body: redact(tryJson(body)) || body || null },
        });

        ctx.endSpan(sid, { statusCode: res.statusCode });
        if (activeSpan === sid) activeSpan = null;
        return origEnd.apply(res, arguments);
      };
    });
  });

  return server;
};

process.stderr.write('[vigilante] instrumentation active\n');
process.stderr.write('[vigilante] events: ' + ctx.EVENTS_FILE + '\n');
