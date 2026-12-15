'use strict';

/*
 * Client for the Mr. Steam iSteamX cloud (AWS Cognito + API Gateway + AWS IoT
 * device shadows). Ported from the MIT-licensed Home Assistant integration
 * github.com/pedantique/mrsteam-homeassistant by Darren Challis.
 *
 * There is no local device API. Every operation is a short
 * connect -> do one thing -> disconnect burst, using two IoT client ids:
 *   - READS connect as clientId == thingName (the only id allowed to subscribe
 *     to the shadow). The wall unit uses the same id, so a read bumps the wall
 *     unit off the cloud for ~2 s. Local steam operation is unaffected.
 *   - COMMANDS publish from a unique "app-*-dev" id, which coexists with the
 *     wall unit so the device stays online and receives the command.
 */

const crypto = require('node:crypto');
const mqtt = require('mqtt');
const {
  CognitoUserPool,
  CognitoUser,
  AuthenticationDetails,
} = require('amazon-cognito-identity-js');
const { presignIotWebsocketUrl } = require('./sigv4');

const REGION = 'us-east-2';
const USER_POOL_ID = 'us-east-2_mqB0IdHVw';
const APP_CLIENT_ID = '3j8tuk3vdmqvn6nehrq0lg6rh0';
const IDENTITY_POOL_ID = 'us-east-2:c7dc2adc-d39d-4aab-abd6-23df3f362a3f';
const LOGIN_PROVIDER = `cognito-idp.${REGION}.amazonaws.com/${USER_POOL_ID}`;
const REST_BASE = 'https://hn0d2u7uek.execute-api.us-east-2.amazonaws.com/latest';
const IOT_ENDPOINT = 'amfewofqcj9vf-ats.iot.us-east-2.amazonaws.com';

const CRED_SKEW_MS = 5 * 60 * 1000;

const AUTH_ERROR_CODES = new Set([
  'NotAuthorizedException',
  'UserNotFoundException',
  'PasswordResetRequiredException',
  'UserNotConfirmedException',
]);

class MrSteamAuthError extends Error {
  constructor(msg) { super(msg); this.name = 'MrSteamAuthError'; }
}
class MrSteamError extends Error {
  constructor(msg) { super(msg); this.name = 'MrSteamError'; }
}

function withTimeout(promise, ms, what) {
  let t;
  const timer = new Promise((_, reject) => {
    t = setTimeout(() => reject(new MrSteamError(`${what} timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

class MrSteamClient {
  /**
   * @param {object} opts
   * @param {string} opts.email
   * @param {string} opts.password
   * @param {string} [opts.modelNumber]
   * @param {{debug:Function}} [opts.log]
   */
  constructor({ email, password, modelNumber = 'SU-70', log }) {
    this.email = email;
    this.password = password;
    this.modelNumber = modelNumber;
    this.log = log || { debug() {} };

    this._pool = new CognitoUserPool({ UserPoolId: USER_POOL_ID, ClientId: APP_CLIENT_ID });
    this._user = null;
    this._session = null;
    this._creds = null;
    this._queue = Promise.resolve(); // serialises IoT bursts
  }

  // ---------------------------------------------------------------- auth
  async authenticate() {
    if (!this.email || !this.password) {
      throw new MrSteamAuthError('Email and password are required');
    }
    try {
      await this._authenticateAs(this.email);
    } catch (err) {
      const lower = this.email.toLowerCase();
      if (err.code === 'UserNotFoundException' && lower !== this.email) {
        await this._authenticateAs(lower);
        this.email = lower;
      } else {
        throw err;
      }
    }
  }

  async _authenticateAs(username) {
    const user = new CognitoUser({ Username: username, Pool: this._pool });
    const details = new AuthenticationDetails({ Username: username, Password: this.password });
    const session = await withTimeout(new Promise((resolve, reject) => {
      user.authenticateUser(details, {
        onSuccess: resolve,
        onFailure: (err) => {
          const code = err && (err.code || err.name);
          if (code === 'UserNotFoundException') {
            const e = new MrSteamAuthError(`Mr. Steam has no account for "${username}". Use the exact email the Mr. Steam app is signed in with.`);
            e.code = code;
            reject(e);
          } else if (AUTH_ERROR_CODES.has(code)) {
            reject(new MrSteamAuthError(`Mr. Steam rejected the login (${code}). Check the password you use in the Mr. Steam app.`));
          } else {
            reject(new MrSteamError(`Login failed (${code || (err && err.message) || err})`));
          }
        },
        newPasswordRequired: () => reject(new MrSteamAuthError('Mr. Steam wants a new password set. Sign in to the Mr. Steam app once, then try again.')),
        mfaRequired: () => reject(new MrSteamAuthError('Multi-factor sign-in is not supported.')),
        totpRequired: () => reject(new MrSteamAuthError('Multi-factor sign-in is not supported.')),
      });
    }), 20000, 'Login');
    this._user = user;
    this._session = session;
    this._creds = null;
  }

  async _idToken() {
    if (!this._session) {
      await this.authenticate();
    } else if (!this._session.isValid()) {
      try {
        this._session = await withTimeout(new Promise((resolve, reject) => {
          this._user.refreshSession(this._session.getRefreshToken(), (err, s) => (err ? reject(err) : resolve(s)));
        }), 20000, 'Token refresh');
        this.log.debug('Refreshed Mr. Steam session');
      } catch (err) {
        this.log.debug(`Token refresh failed, signing in again: ${err.message || err}`);
        await this.authenticate();
      }
    }
    return this._session.getIdToken().getJwtToken();
  }

  async _cognitoIdentity(target, body) {
    let res;
    try {
      res = await fetch(`https://cognito-identity.${REGION}.amazonaws.com/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-amz-json-1.1',
          'X-Amz-Target': `AWSCognitoIdentityService.${target}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      throw new MrSteamError(`Could not reach AWS Cognito Identity: ${err.message || err}`);
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = {}; }
    if (!res.ok) {
      throw new MrSteamError(`${target} failed (${res.status} ${json.__type || ''} ${json.message || ''})`.trim());
    }
    return json;
  }

  async _awsCreds() {
    if (this._creds && this._creds.expiration - CRED_SKEW_MS > Date.now()) {
      return this._creds;
    }
    const idToken = await this._idToken();
    const Logins = { [LOGIN_PROVIDER]: idToken };
    const { IdentityId } = await this._cognitoIdentity('GetId', { IdentityPoolId: IDENTITY_POOL_ID, Logins });
    const { Credentials: c } = await this._cognitoIdentity('GetCredentialsForIdentity', { IdentityId, Logins });
    this._creds = {
      accessKeyId: c.AccessKeyId,
      secretAccessKey: c.SecretKey,
      sessionToken: c.SessionToken,
      expiration: Number(c.Expiration) * 1000,
    };
    return this._creds;
  }

  // ------------------------------------------------------ device discovery
  /** @returns {Promise<Array<{thingName:string, deviceId:string, name:string, connected:boolean}>>} */
  async getDevices() {
    const idToken = await this._idToken();
    let res;
    try {
      res = await fetch(`${REST_BASE}/user/get-user-devices`, {
        method: 'POST',
        headers: { Authorization: idToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_number: this.modelNumber, user_id: this.email }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      throw new MrSteamError(`Device discovery failed: ${err.message || err}`);
    }
    if (res.status === 401 || res.status === 403) {
      this._session = null; // force a fresh login next time
      throw new MrSteamError(`Device discovery was refused (${res.status})`);
    }
    if (!res.ok) {
      throw new MrSteamError(`Device discovery failed (${res.status})`);
    }
    let data;
    try { data = await res.json(); } catch (err) {
      throw new MrSteamError(`Device discovery returned unreadable data: ${err.message}`);
    }
    return (data.data || [])
      .filter((d) => d && d.thingName)
      .map((d) => ({
        thingName: d.thingName,
        deviceId: d.device_id || d.thingName,
        name: d.device_custom_name || d.thingName,
        connected: Boolean(d.connected),
      }));
  }

  // ---------------------------------------------------------- IoT bursts
  _serialise(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  async _connect(clientId) {
    const creds = await this._awsCreds();
    const url = presignIotWebsocketUrl({ host: IOT_ENDPOINT, region: REGION, ...creds });
    try {
      return await mqtt.connectAsync(url, {
        clientId,
        protocolVersion: 4,
        clean: true,
        keepalive: 30,
        reconnectPeriod: 0,
        connectTimeout: 10000,
      });
    } catch (err) {
      // A 403 on the websocket upgrade usually means our AWS creds went stale.
      this._creds = null;
      throw new MrSteamError(`IoT connection failed: ${err.message || err}`);
    }
  }

  /** Fetch the full shadow document. */
  getShadow(thingName, timeoutMs = 8000) {
    return this._serialise(async () => {
      const client = await this._connect(thingName);
      const base = `$aws/things/${thingName}/shadow`;
      try {
        const doc = await withTimeout(new Promise((resolve, reject) => {
          client.on('message', (topic, payload) => {
            if (topic === `${base}/get/accepted`) {
              try { resolve(JSON.parse(payload.toString())); } catch (e) { reject(new MrSteamError('Shadow was not valid JSON')); }
            } else if (topic === `${base}/get/rejected`) {
              reject(new MrSteamError(`Shadow read rejected: ${payload.toString()}`));
            }
          });
          client.on('error', (e) => reject(new MrSteamError(`IoT error: ${e.message}`)));
          client.subscribeAsync([`${base}/get/accepted`, `${base}/get/rejected`], { qos: 1 })
            .then((granted) => {
              if (granted.some((g) => g.qos === 128)) {
                throw new MrSteamError('Subscription refused by AWS IoT (is this device on your account?)');
              }
              return client.publishAsync(`${base}/get`, '', { qos: 1 });
            })
            .catch((e) => reject(e instanceof MrSteamError ? e : new MrSteamError(`Shadow read failed: ${e.message}`)));
        }), timeoutMs, 'Shadow read');
        return doc;
      } finally {
        await client.endAsync(true).catch(() => {});
      }
    });
  }

  /**
   * Write desired steam state (start/stop/program).
   * @param {string} thingName
   * @param {{steamStatus?: boolean, program?: object|string}} change
   */
  updateDesired(thingName, { steamStatus, program } = {}, timeoutMs = 8000) {
    const steam = {};
    if (steamStatus !== undefined) steam.appSteamStatus = steamStatus;
    if (program !== undefined) steam.appProgram = program;
    // The device only acts on desired changes carrying this clientToken.
    const payload = JSON.stringify({
      state: { desired: { steam } },
      clientToken: `app-${thingName}`,
    });
    const clientId = `app-hb${crypto.randomBytes(5).toString('hex')}-dev`;

    return this._serialise(async () => {
      const client = await this._connect(clientId);
      try {
        await withTimeout(
          client.publishAsync(`$aws/things/${thingName}/shadow/update`, payload, { qos: 1 }),
          timeoutMs,
          'Command',
        );
      } catch (err) {
        throw err instanceof MrSteamError ? err : new MrSteamError(`Command publish failed: ${err.message || err}`);
      } finally {
        await client.endAsync(true).catch(() => {});
      }
    });
  }
}

module.exports = {
  MrSteamClient,
  MrSteamAuthError,
  MrSteamError,
  constants: { REGION, USER_POOL_ID, APP_CLIENT_ID, IDENTITY_POOL_ID, REST_BASE, IOT_ENDPOINT },
};
