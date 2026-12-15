'use strict';

// Builds a SigV4-presigned WebSocket URL for AWS IoT Core (MQTT over WSS).
// AWS IoT quirk: the session token is appended AFTER signing and is not part
// of the canonical request.

const crypto = require('node:crypto');

const sha256Hex = (data) => crypto.createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data, 'utf8').digest();

// RFC 3986 encoding as SigV4 requires.
function rfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function amzDate(now) {
  return now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
}

/**
 * @param {object} p
 * @param {string} p.host       IoT ATS endpoint
 * @param {string} p.region
 * @param {string} p.accessKeyId
 * @param {string} p.secretAccessKey
 * @param {string} [p.sessionToken]
 * @param {Date}   [p.now]
 * @param {number} [p.expires]  optional X-Amz-Expires seconds
 */
function presignIotWebsocketUrl({ host, region, accessKeyId, secretAccessKey, sessionToken, now = new Date(), expires }) {
  const service = 'iotdevicegateway';
  const datetime = amzDate(now);
  const date = datetime.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;

  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': datetime,
    'X-Amz-SignedHeaders': 'host',
  };
  if (expires) params['X-Amz-Expires'] = String(expires);
  const canonicalQuery = Object.keys(params)
    .sort()
    .map((k) => `${rfc3986(k)}=${rfc3986(params[k])}`)
    .join('&');

  const canonicalRequest = [
    'GET',
    '/mqtt',
    canonicalQuery,
    `host:${host}\n`,
    'host',
    sha256Hex(''),
  ].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', datetime, scope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac('AWS4' + secretAccessKey, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  let url = `wss://${host}/mqtt?${canonicalQuery}&X-Amz-Signature=${signature}`;
  if (sessionToken) {
    url += `&X-Amz-Security-Token=${rfc3986(sessionToken)}`;
  }
  return url;
}

module.exports = { presignIotWebsocketUrl, rfc3986, amzDate };
