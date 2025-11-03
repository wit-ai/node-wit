/*
 * Enhanced Wit client + Proxy server
 *
 * This single file contains two modules for convenience when reviewing in the canvas:
 * 1) `lib/wit_client.js` - an improved, robust Wit client
 * 2) `bin/wit_proxy.js`  - an Express-based forwarding proxy that performs auth, logging,
 *    optional rate-limiting and transparent streaming proxying to the Wit API.
 *
 * Drop the parts you need into separate files in your repo (suggested filenames above).
 */

// =========================
// lib/wit_client.js
// =========================

'use strict';

const {DEFAULT_API_VERSION, DEFAULT_WIT_URL} = require('./config');
const log = require('./log');
const fetch = require('isomorphic-fetch');
const EventEmitter = require('events');
const HttpsProxyAgent = require('https-proxy-agent');
const {Readable} = require('stream');
const Url = require('url');

const LIVE_UNDERSTANDING_API_VERSION = 20220608;
const MULTI_RESPONSES_API_VERSION = 20230215;

class Wit extends EventEmitter {
  constructor(opts) {
    super();
    this.config = Object.freeze(validate(opts));
  }

  runComposer(sessionId, contextMap, message) {
    return this.event(sessionId, contextMap, message).then(
      this.makeComposerHandler(sessionId),
    );
  }

  runComposerAudio(sessionId, contentType, body, contextMap) {
    return this.converse(sessionId, contentType, body, contextMap).then(
      this.makeComposerHandler(sessionId),
    );
  }

  // Converse supports streaming partial responses from the server if available
  converse(sessionId, contentType, body, contextMap) {
    if (typeof sessionId !== 'string') {
      throw new Error('Please provide a session ID (string).');
    }

    if (typeof contentType !== 'string') {
      throw new Error('Please provide a content-type (string).');
    }

    if (!(body instanceof Readable)) {
      throw new Error('Please provide an audio stream (Readable).');
    }

    const {actions, apiVersion, headers, logger, proxy, witURL} = this.config;

    const params = { session_id: sessionId, v: apiVersion };

    if (typeof contextMap === 'object') {
      params.context_map = JSON.stringify(contextMap);
    }

    const method = 'POST';
    const fullURL = witURL + '/converse?' + encodeURIParams(params);
    logger.debug(method, fullURL);

    const multi_responses_enabled = apiVersion >= MULTI_RESPONSES_API_VERSION;

    const reqPromise = fetch(fullURL, {
      body,
      method,
      agent: proxy,
      headers: {
        ...headers,
        'Content-Type': contentType,
        'Transfer-Encoding': 'chunked',
      },
    });

    // Attempt to stream partial responses (node-fetch or browser fetch)
    reqPromise
      .then(async resp => {
        try {
          await handlePartialStream(resp, contents => {
            for (const rsp of parseResponse(contents)) {
              const {action, context_map, error, is_final, response, text} = rsp;

              // Live transcription
              if (!(error || is_final) && typeof text === 'string') {
                logger.debug('[converse] partialTranscription:', text);
                this.emit('partialTranscription', text);
              }

              // Multi-responses
              if (
                multi_responses_enabled &&
                !(error || is_final) &&
                (action || response)
              ) {
                if (response) {
                  logger.debug('[converse] partialResponse:', response);
                  this.emit('response', response);
                }

                if (action) {
                  logger.debug('[converse] got partial action:', action);
                  runAction(logger, actions, action, context_map);
                }
              }
            }
          });
        } catch (e) {
          logger.warn('[converse] partial-stream parsing failed (non-fatal):', e && e.message ? e.message : e);
        }
      })
      .catch(e => logger.error('[converse] request failed', e));

    // Return final response as before
    return reqPromise
      .then(response => Promise.all([response.text(), response.status]))
      .then(([contents, status]) => {
        const finalResponse = parseResponse(contents).pop() || {};
        const {text} = finalResponse;

        if (typeof text === 'string') {
          logger.debug('[converse] fullTranscription:', text);
          this.emit('fullTranscription', text);
        }

        return [finalResponse, status];
      })
      .catch(e => e)
      .then(makeWitResponseHandler(logger, 'converse'));
  }

  event(sessionId, contextMap, message) {
    if (typeof sessionId !== 'string') {
      throw new Error('Please provide a session ID (string).');
    }

    const {actions, apiVersion, headers, logger, proxy, witURL} = this.config;

    const params = { session_id: sessionId, v: apiVersion };

    if (typeof contextMap === 'object') {
      params.context_map = JSON.stringify(contextMap);
    }

    const body = {};
    if (typeof message === 'string') {
      body.type = 'message';
      body.message = message;
    }

    const method = 'POST';
    const fullURL = witURL + '/event?' + encodeURIParams(params);
    logger.debug(method, fullURL);

    const reqPromise = fetch(fullURL, {
      body: JSON.stringify(body),
      method,
      agent: proxy,
      headers,
    });

    // Attempt streaming partial responses
    if (apiVersion >= MULTI_RESPONSES_API_VERSION) {
      reqPromise
        .then(async resp => {
          try {
            await handlePartialStream(resp, contents => {
              for (const rsp of parseResponse(contents)) {
                const {action, context_map, error, is_final, response} = rsp;

                if (!(error || is_final) && (action || response)) {
                  if (response) {
                    logger.debug('[event] partialResponse:', response);
                    this.emit('response', response);
                  }

                  if (action) {
                    logger.debug('[event] got partial action:', action);
                    runAction(logger, actions, action, context_map);
                  }
                }
              }
            });
          } catch (e) {
            logger.warn('[event] partial-stream parsing failed (non-fatal):', e && e.message ? e.message : e);
          }
        })
        .catch(e => logger.error('[event] request failed', e));
    }

    return reqPromise
      .then(response => Promise.all([response.text(), response.status]))
      .then(([contents, status]) => ([parseResponse(contents).pop(), status]))
      .catch(e => e)
      .then(makeWitResponseHandler(logger, 'event'));
  }

  message(q, context, n) {
    if (typeof q !== 'string') {
      throw new Error('Please provide a text input (string).');
    }

    const {apiVersion, headers, logger, proxy, witURL} = this.config;

    const params = { q, v: apiVersion };

    if (typeof context === 'object') {
      params.context = JSON.stringify(context);
    }

    if (typeof n === 'number') {
      params.n = String(n);
    }

    const method = 'GET';
    const fullURL = witURL + '/message?' + encodeURIParams(params);
    logger.debug(method, fullURL);

    return fetch(fullURL, {
      method,
      agent: proxy,
      headers,
    })
      .then(response => Promise.all([response.json(), response.status]))
      .then(makeWitResponseHandler(logger, 'message'));
  }

  speech(contentType, body, context, n) {
    if (typeof contentType !== 'string') {
      throw new Error('Please provide a content-type (string).');
    }

    if (!(body instanceof Readable)) {
      throw new Error('Please provide an audio stream (Readable).');
    }

    const {apiVersion, headers, logger, proxy, witURL} = this.config;

    const params = { v: apiVersion };

    if (typeof context === 'object') {
      params.context = JSON.stringify(context);
    }

    if (typeof n === 'number') {
      params.n = String(n);
    }

    const method = 'POST';
    const fullURL = witURL + '/speech?' + encodeURIParams(params);
    logger.debug(method, fullURL);

    const live_understanding_enabled = apiVersion >= LIVE_UNDERSTANDING_API_VERSION;

    const reqPromise = fetch(fullURL, {
      body,
      method,
      agent: proxy,
      headers: {
        ...headers,
        'Content-Type': contentType,
        'Transfer-Encoding': 'chunked',
      },
    });

    reqPromise
      .then(async response => {
        try {
          await handlePartialStream(response, contents => {
            for (const rsp of parseResponse(contents)) {
              const {error, intents, is_final, text} = rsp;

              // Live transcription
              if (!(error || intents)) {
                logger.debug('[speech] partialTranscription:', text);
                this.emit('partialTranscription', text);
              }

              // Live understanding
              if (live_understanding_enabled && intents && !is_final) {
                logger.debug('[speech] partialUnderstanding:', rsp);
                this.emit('partialUnderstanding', rsp);
              }
            }
          });
        } catch (e) {
          logger.warn('[speech] partial-stream parsing failed (non-fatal):', e && e.message ? e.message : e);
        }
      })
      .catch(e => logger.error('[speech] request failed', e));

    return reqPromise
      .then(response => Promise.all([response.text(), response.status]))
      .then(([contents, status]) => {
        const finalResponse = parseResponse(contents).pop() || {};
        const {text} = finalResponse;

        if (typeof text === 'string') {
          logger.debug('[speech] fullTranscription:', text);
          this.emit('fullTranscription', text);
        }

        return [finalResponse, status];
      })
      .catch(e => e)
      .then(makeWitResponseHandler(logger, 'speech'));
  }

  dictation(contentType, body) {
    if (typeof contentType !== 'string') {
      throw new Error('Please provide a content-type (string).');
    }

    if (!(body instanceof Readable)) {
      throw new Error('Please provide an audio stream (Readable).');
    }

    const {apiVersion, headers, logger, proxy, witURL} = this.config;

    const params = { v: apiVersion };

    const method = 'POST';
    const fullURL = witURL + '/dictation?' + encodeURIParams(params);
    logger.debug(method, fullURL);

    const reqPromise = fetch(fullURL, {
      body,
      method,
      agent: proxy,
      headers: {
        ...headers,
        'Content-Type': contentType,
        'Transfer-Encoding': 'chunked',
      },
    });

    reqPromise
      .then(async response => {
        try {
          await handlePartialStream(response, contents => {
            for (const rsp of parseResponse(contents)) {
              const {error, is_final, text} = rsp;

              // Live transcription
              if (!error) {
                if (!is_final) {
                  logger.debug('[dictation] partial transcription:', text);
                  this.emit('partialTranscription', text);
                } else {
                  logger.debug('[dictation] full sentence transcription:', text);
                  this.emit('fullTranscription', text);
                }
              }
            }
          });
        } catch (e) {
          logger.warn('[dictation] partial-stream parsing failed (non-fatal):', e && e.message ? e.message : e);
        }
      })
      .catch(e => logger.error('[dictation] request failed', e));

    return reqPromise
      .then(response => Promise.all([response.text(), response.status]))
      .then(([contents, status]) => {
        const finalResponse = parseResponse(contents).pop() || {};
        const {text} = finalResponse;

        if (typeof text === 'string') {
          logger.debug('[dictation] last full sentence transcription:', text);
          this.emit('fullTranscription', text);
        }

        return [finalResponse, status];
      })
      .catch(e => e)
      .then(makeWitResponseHandler(logger, 'dictation'));
  }

  synthesize(
    q,
    voice,
    style = 'default',
    speed = 100,
    pitch = 100,
    gain = 100,
  ) {
    if (typeof q !== 'string') {
      throw new Error('Please provide a text input (string).');
    }
    if (typeof voice !== 'string') {
      throw new Error('Please provide a voice input (string).');
    }

    const {apiVersion, headers, logger, proxy, witURL} = this.config;

    const params = { v: apiVersion };

    const body = {
      q: q,
      voice: voice,
      style: style,
      speed: speed,
      pitch: pitch,
      gain: gain,
    };

    const method = 'POST';
    const fullURL = witURL + '/synthesize?' + encodeURIParams(params);
    logger.debug(method, fullURL);

    return fetch(fullURL, {
      body: JSON.stringify(body),
      method,
      agent: proxy,
      headers: {
        ...headers,
        'Content-Type': 'application/json',
      },
    })
      .then(response => Promise.all([response, response.status]))
      .then(makeWitResponseHandler(logger, 'synthesize'));
  }

  makeComposerHandler(sessionId) {
    const {actions, logger} = this.config;

    return ({context_map, action, expects_input, response}) => {
      if (typeof context_map !== 'object') {
        throw new Error(
          'Unexpected context_map in API response: ' +
            JSON.stringify(context_map),
        );
      }

      if (response) {
        logger.debug('[composer] response:', response);
        this.emit('response', response);
      }

      if (action) {
        logger.debug('[composer] got action', action);
        return runAction(logger, actions, action, context_map).then(
          ({context_map, stop}) => {
            if (expects_input && !stop) {
              return this.runComposer(sessionId, context_map);
            }
            return {context_map};
          },
        );
      }

      return {context_map, expects_input};
    };
  }
}

const runAction = (logger, actions, name, ...rest) => {
  logger.debug('Running action', name);
  if (!actions || typeof actions !== 'object') {
    return Promise.reject(new Error('No actions mapping provided'));
  }
  const fn = actions[name];
  if (typeof fn !== 'function') {
    return Promise.reject(new Error(`Action not found: ${name}`));
  }
  try {
    return Promise.resolve(fn(...rest));
  } catch (e) {
    return Promise.reject(e);
  }
};

const makeWitResponseHandler = (logger, endpoint) => rsp => {
  const error = e => {
    logger.error('[' + endpoint + '] Error: ' + e);
    throw e;
  };

  if (rsp instanceof Error) {
    return error(rsp);
  }

  const [json, status] = rsp;

  if (json instanceof Error) {
    return error(json);
  }

  const err = (json && json.error) || (status !== 200 && (json && json.body ? json.body : String(status)));

  if (err) {
    return error(err);
  }

  logger.debug('[' + endpoint + '] Response: ' + JSON.stringify(json));
  return json;
};

const getProxyAgent = witURL => {
  const url = Url.parse(witURL);
  const proxy =
    url.protocol === 'http:'
      ? process.env.http_proxy || process.env.HTTP_PROXY
      : process.env.https_proxy || process.env.HTTPS_PROXY;
  const noProxy = process.env.no_proxy || process.env.NO_PROXY;

  const shouldIgnore = noProxy && noProxy.split(',').map(h=>h.trim()).includes(url.hostname);
  if (proxy && !shouldIgnore) {
    return new HttpsProxyAgent(proxy);
  }

  return null;
};

const encodeURIParams = params => new URLSearchParams(params).toString();

// Robust JSON extractor: finds top-level JSON objects/arrays inside an arbitrary string.
const extractJSONObjects = str => {
  const objs = [];
  let i = 0;
  while (i < str.length) {
    // find first { or [ starting at i
    while (i < str.length && str[i] !== '{' && str[i] !== '[') i++;
    if (i >= str.length) break;
    const start = i;
    const stack = [];
    let inString = false;
    let escaped = false;
    for (; i < str.length; i++) {
      const ch = str[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === '{' || ch === '[') {
          stack.push(ch === '{' ? '}' : ']');
        } else if (ch === '}' || ch === ']') {
          if (stack.length === 0) break; // unbalanced
          const expected = stack.pop();
          if (ch !== expected) break; // malformed
          if (stack.length === 0) {
            // found top-level complete JSON
            objs.push(str.slice(start, i + 1));
            i = i + 1; // continue after this
            break;
          }
        }
      }
    }
  }
  return objs;
};

const parseResponse = response => {
  if (!response || response.length === 0) return [];

  // Fast-path: if whole response is valid JSON (list or object), parse it
  try {
    const parsed = JSON.parse(response);
    if (Array.isArray(parsed)) return parsed;
    return [parsed];
  } catch (_e) {
    // fall through to incremental extraction
  }

  const jsonStrs = extractJSONObjects(response);
  const parsed = [];
  for (const s of jsonStrs) {
    try {
      parsed.push(JSON.parse(s));
    } catch (_e) {
      // ignore unparsable fragment
    }
  }
  return parsed;
};

// Handle both Node streams and Web streams (node-fetch or browser fetch)
// Calls onChunk with the accumulated buffer every time new bytes arrive.
async function handlePartialStream(resp, onChunk) {
  if (!resp || !onChunk) return;

  // WHATWG reader (node-fetch v3 / browser)
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream: true});
      onChunk(buffer);
    }
    onChunk(buffer);
    return;
  }

  // Node-style stream (node-fetch v2)
  if (resp.body && typeof resp.body.on === 'function') {
    const stream = resp.body;
    return new Promise((resolve, reject) => {
      let buffer = '';
      stream.on('data', chunk => {
        buffer += chunk.toString();
        onChunk(buffer);
      });
      stream.on('end', () => {
        onChunk(buffer);
        resolve();
      });
      stream.on('error', e => reject(e));
    });
  }

  // Fallback no streaming support: read whole text
  try {
    const text = await resp.text();
    onChunk(text);
  } catch (e) {
    // ignore
  }
}

const validate = opts => {
  if (!opts || !opts.accessToken) {
    throw new Error(
      'Could not find access token, learn more at https://wit.ai/docs',
    );
  }

  opts.witURL = opts.witURL || DEFAULT_WIT_URL;
  opts.apiVersion = opts.apiVersion || DEFAULT_API_VERSION;
  opts.headers = opts.headers || {
    Authorization: 'Bearer ' + opts.accessToken,
    'Content-Type': 'application/json',
  };
  opts.logger = opts.logger || new log.Logger(log.INFO);
  opts.proxy = getProxyAgent(opts.witURL);

  if (opts.actions && typeof opts.actions !== 'object') {
    throw new Error('Please provide actions mapping (string -> function).');
  }

  return opts;
};

module.exports = Wit;

// =========================
// bin/wit_proxy.js (example proxy)
// =========================

/*
  Quick proxy server that authenticates incoming requests and forwards them to Wit.ai.
  - Uses express + http-proxy-middleware
  - Reads AUTH_TOKEN (optional) that clients must present in Authorization header
  - Forwards streaming body/responses transparently
  - Adds logging, CORS, and optional rate limiter

  Usage:
    NODE_ENV=production WIT_ACCESS_TOKEN=xxx PROXY_PORT=3000 node bin/wit_proxy.js
*/

const express = require('express');
const {createProxyMiddleware, responseInterceptor} = require('http-proxy-middleware');
const morgan = require('morgan');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

if (typeof process !== 'undefined' && require.main === module) {
  startProxy().catch(err => {
    console.error('Failed to start proxy:', err);
    process.exit(1);
  });
}

async function startProxy() {
  const app = express();
  const PORT = process.env.PROXY_PORT ? Number(process.env.PROXY_PORT) : 3000;
  const WIT_ACCESS_TOKEN = process.env.WIT_ACCESS_TOKEN;
  const CLIENT_AUTH_TOKEN = process.env.CLIENT_AUTH_TOKEN || null; // if set, require clients to present this
  const WIT_URL = process.env.WIT_URL || DEFAULT_WIT_URL;

  if (!WIT_ACCESS_TOKEN) {
    throw new Error('WIT_ACCESS_TOKEN environment variable is required');
  }

  // Middlewares
  app.use(helmet());
  app.use(cors());
  app.use(morgan('combined'));

  if (process.env.ENABLE_RATE_LIMIT === '1') {
    app.use(rateLimit({ windowMs: 60 * 1000, max: 120 }));
  }

  // Simple auth middleware for clients to access the proxy
  app.use((req, res, next) => {
    if (CLIENT_AUTH_TOKEN) {
      const auth = req.headers['authorization'];
      if (!auth || auth !== `Bearer ${CLIENT_AUTH_TOKEN}`) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
    }
    next();
  });

  // Create a proxy that forwards requests to WIT
  const proxyOptions = {
    target: WIT_URL,
    changeOrigin: true,
    secure: true,
    selfHandleResponse: false, // do not buffer response by default
    onProxyReq: (proxyReq, req, res) => {
      // Ensure the Authorization header to WIT is set
      proxyReq.setHeader('Authorization', `Bearer ${WIT_ACCESS_TOKEN}`);
      // Forward client-supplied headers if needed (safe subset only)
      if (req.headers['x-request-id']) {
        proxyReq.setHeader('x-request-id', req.headers['x-request-id']);
      }
      // If body is a stream, nothing special is required for http-proxy
    },
    onError: (err, req, res) => {
      console.error('Proxy error:', err && err.message ? err.message : err);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Bad Gateway', detail: String(err) });
      } else {
        try { res.end(); } catch(_) {}
      }
    },
  };

  // Proxy all relevant endpoints to the Wit API
  // You can restrict the paths further if you want only certain endpoints proxied
  app.use('/converse', createProxyMiddleware({ ...proxyOptions, pathRewrite: { '^/converse': '/converse' } }));
  app.use('/event', createProxyMiddleware({ ...proxyOptions, pathRewrite: { '^/event': '/event' } }));
  app.use('/message', createProxyMiddleware({ ...proxyOptions, pathRewrite: { '^/message': '/message' } }));
  app.use('/speech', createProxyMiddleware({ ...proxyOptions, pathRewrite: { '^/speech': '/speech' } }));
  app.use('/dictation', createProxyMiddleware({ ...proxyOptions, pathRewrite: { '^/dictation': '/dictation' } }));
  app.use('/synthesize', createProxyMiddleware({ ...proxyOptions, pathRewrite: { '^/synthesize': '/synthesize' } }));

  // healthcheck
  app.get('/_health', (req, res) => res.json({ ok: true }));

  app.listen(PORT, () => {
    console.log(`Wit proxy listening on port ${PORT}`);
    console.log(`Forwarding requests to ${WIT_URL}`);
  });
}

// Export proxy starter for tests or programmatic usage
module.exports = { startProxy };
