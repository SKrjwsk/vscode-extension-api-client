const http = require('http');
const https = require('https');
const zlib = require('zlib');

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

function decompress(buffer, encoding) {
  const options = { maxOutputLength: MAX_BODY_BYTES };
  switch (encoding) {
    case 'gzip': return zlib.gunzipSync(buffer, options);
    case 'deflate': return zlib.inflateSync(buffer, options);
    case 'br': return zlib.brotliDecompressSync(buffer, options);
    default: return buffer;
  }
}

function hasHeader(headers, name) {
  return headers.some((header) => header.name.toLowerCase() === name);
}

function cancelledError() {
  return Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
}

/** Response body as text; `truncated` is set when a limit was hit or the encoding could not be decoded. */
function decodeBody(raw, contentEncoding, alreadyTruncated) {
  try {
    return { text: decompress(raw, contentEncoding).toString('utf8'), truncated: alreadyTruncated };
  } catch (error) {
    const tooLarge = error.code === 'ERR_BUFFER_TOO_LARGE';
    return { text: tooLarge || alreadyTruncated ? '' : raw.toString('utf8'), truncated: true };
  }
}

/**
 * Sends one HTTP request; redirects are not followed. The body is returned as received (no reformatting).
 * Resolves with the response or rejects with a readable Error (`AbortError` when `signal` fires,
 * `Timeout after N ms` when the whole request takes longer than `timeoutMs`).
 */
function sendHttp({ method, url, headers, body }, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error(`Invalid URL: ${url}`));
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error(`Unsupported protocol: ${target.protocol}`));
      return;
    }
    if (signal?.aborted) {
      reject(cancelledError());
      return;
    }

    const outgoing = {};
    headers.forEach((header) => { outgoing[header.name] = header.value; });
    if (!hasHeader(headers, 'accept-encoding')) {
      outgoing['Accept-Encoding'] = 'gzip, deflate, br';
    }
    if (!hasHeader(headers, 'user-agent')) {
      outgoing['User-Agent'] = 'api-client';
    }
    const payload = body === '' ? null : Buffer.from(body, 'utf8');
    if (payload) {
      outgoing['Content-Length'] = payload.length;
    }

    let settled = false;
    let request;
    let timer;
    const onAbort = () => {
      request.destroy();
      finish(reject, cancelledError());
    };
    function finish(settle, value) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle(value);
    }

    const startedAt = Date.now();
    const client = target.protocol === 'https:' ? https : http;
    const onResponse = (response) => {
      const chunks = [];
      let received = 0;
      let truncated = false;

      response.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_BODY_BYTES) {
          truncated = true;
          response.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      response.on('close', () => {
        const raw = Buffer.concat(chunks);
        const decoded = decodeBody(raw, String(response.headers['content-encoding'] ?? '').toLowerCase(), truncated);
        finish(resolve, {
          status: response.statusCode,
          statusText: response.statusMessage ?? '',
          durationMs: Date.now() - startedAt,
          sizeBytes: raw.length,
          truncated: decoded.truncated,
          httpVersion: response.httpVersion,
          rawHeaders: response.rawHeaders,
          contentType: String(response.headers['content-type'] ?? ''),
          body: decoded.text,
        });
      });
      response.on('error', (error) => finish(reject, error));
    };
    try {
      request = client.request(target, { method, headers: outgoing }, onResponse);
    } catch (error) {
      // an invalid header name or value throws before any connection exists
      reject(error);
      return;
    }

    timer = setTimeout(() => {
      request.destroy();
      finish(reject, new Error(`Timeout after ${timeoutMs} ms`));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    request.on('error', (error) => finish(reject, error));
    request.end(payload);
  });
}

module.exports = { sendHttp, MAX_BODY_BYTES };
