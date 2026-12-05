'use strict';

/**
 * Homey App Network & MQTT Resilience Integration Tests
 * Verifies HonApp and WashingMachineDevice recovery from AggregateError [ETIMEDOUT],
 * non-retry on permanent auth rejection, polling loadAttributes() fallback, and timer/listener cleanup.
 * @module test/test_network_resilience
 */

const EventEmitter = require('events');
const Module = require('module');
const path = require('path');
const fs = require('fs');

const enLocales = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '..', 'locales', 'en.json'), 'utf8')
);

/**
 * Resolves a dotted i18n key against locales/en.json.
 * @private
 * @param {string} key - Dotted localization key (e.g. 'device.mqtt_disconnected')
 * @returns {string} Localized string or key fallback
 * @example
 * const msg = _translate('device.mqtt_disconnected');
 */
function _translate(key) {
  const parts = String(key).split('.');
  let cur = enLocales;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && part in cur) {
      cur = cur[part];
    } else {
      return key;
    }
  }
  return typeof cur === 'string' ? cur : key;
}

/**
 * Creates a realistic Node.js 20+ AggregateError [ETIMEDOUT] with empty message.
 * @private
 * @returns {AggregateError} Simulated ETIMEDOUT AggregateError
 * @example
 * const err = _createAggregateTimeoutError();
 */
function _createAggregateTimeoutError() {
  const e1 = new Error('connect ETIMEDOUT 52.16.0.1:443');
  e1.code = 'ETIMEDOUT';
  const e2 = new Error('connect ETIMEDOUT 2a05:d018::1:443');
  e2.code = 'ETIMEDOUT';
  const err = new AggregateError([e1, e2], '');
  err.code = 'ETIMEDOUT';
  return err;
}

/**
 * Builds an unsigned JWT string with given payload claims for token expiry testing.
 * @private
 * @param {Object} payload - JWT payload claims
 * @returns {string} Base64url-encoded JWT string
 * @example
 * const jwt = _makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
 */
function _makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

// ---------------------------------------------------------------------------
// 1. Mock 'homey' module BEFORE requiring app.js / device.js
// ---------------------------------------------------------------------------
class MockHomeyApp extends EventEmitter {
  constructor() {
    super();
    this.logs = [];
    this.errors = [];
  }

  log(...args) {
    this.logs.push(args.map((a) => String(a)).join(' '));
  }

  error(...args) {
    this.errors.push(args.map((a) => String(a)).join(' '));
  }
}

class MockHomeyDevice extends EventEmitter {
  constructor() {
    super();
    this.logs = [];
    this.errors = [];
    this.available = true;
    this.unavailableReason = null;
    this.warning = null;
    this._store = new Map();
    this._capabilities = new Map();
    this._capabilityListeners = new Map();
  }

  getName() {
    return 'MockWasher';
  }

  log(...args) {
    this.logs.push(args.map((a) => String(a)).join(' '));
  }

  error(...args) {
    this.errors.push(args.map((a) => String(a)).join(' '));
  }

  getStoreValue(key) {
    return this._store.get(key);
  }

  async setStoreValue(key, value) {
    this._store.set(key, value);
  }

  getCapabilityValue(key) {
    return this._capabilities.get(key);
  }

  async setCapabilityValue(key, value) {
    this._capabilities.set(key, value);
  }

  setAvailable() {
    this.available = true;
    this.unavailableReason = null;
    return Promise.resolve();
  }

  setUnavailable(reason) {
    this.available = false;
    this.unavailableReason = reason;
    return Promise.resolve();
  }

  setWarning(message) {
    this.warning = message;
    return Promise.resolve();
  }

  unsetWarning() {
    this.warning = null;
    return Promise.resolve();
  }

  registerCapabilityListener(cap, fn) {
    this._capabilityListeners.set(cap, fn);
  }
}

const HOMEY_MOCK_ID = '__mock_homey_sdk__';
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
  if (request === 'homey') {
    return HOMEY_MOCK_ID;
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};
require.cache[HOMEY_MOCK_ID] = {
  id: HOMEY_MOCK_ID,
  filename: HOMEY_MOCK_ID,
  loaded: true,
  exports: {
    App: MockHomeyApp,
    Device: MockHomeyDevice
  }
};

// ---------------------------------------------------------------------------
// 2. Mock 'mqtt' and 'axios' BEFORE requiring java-hon / app.js / device.js
// ---------------------------------------------------------------------------
const mqttResolvedPath = require.resolve('mqtt');
const originalMqttExports = require('mqtt');
let activeMqttConnect = () => {
  const emitter = new EventEmitter();
  emitter.subscribe = (_t, _o, cb) => cb && cb(null);
  emitter.end = (_f, _o, cb) => {
    const fn = typeof _o === 'function' ? _o : cb;
    if (typeof fn === 'function') fn();
  };
  setTimeout(() => emitter.emit('connect', { reasonCode: 0 }), 10);
  return emitter;
};

const mqttProxyExports = {};
for (const key of Object.keys(originalMqttExports)) {
  if (key === 'connect') continue;
  Object.defineProperty(mqttProxyExports, key, {
    enumerable: true,
    configurable: true,
    get: () => originalMqttExports[key]
  });
}
mqttProxyExports.connect = (...args) => activeMqttConnect(...args);
require.cache[mqttResolvedPath].exports = mqttProxyExports;

const axios = require('axios');
let activeHttpHandler = async () => ({ status: 200, data: {} });

/**
 * Configures the default axios adapter so all HTTP calls route through activeHttpHandler.
 * @private
 * @param {Object} instance - Axios instance to patch
 * @returns {Object} Patched axios instance
 * @example
 * _attachMockAdapter(axios);
 */
function _attachMockAdapter(instance) {
  instance.defaults.adapter = async (config) => {
    const method = String(config.method || 'GET').toUpperCase();
    const url = config.url || '';
    const data = config.data;
    const result = await activeHttpHandler(method, url, data, config);
    return {
      data: result.data,
      status: result.status || 200,
      statusText: 'OK',
      headers: result.headers || {},
      config
    };
  };
  return instance;
}

const origAxiosCreate = axios.create.bind(axios);
_attachMockAdapter(axios);
axios.create = function mockedCreate(cfg) {
  return _attachMockAdapter(origAxiosCreate(cfg));
};

const HonApp = require('../app');
const WashingMachineDevice = require('../drivers/washing-machine/device');

/**
 * Helper to sleep for ms milliseconds.
 * @private
 * @param {number} ms - Duration in ms
 * @returns {Promise<void>} Resolves after delay
 */
function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Builds a mock Homey runtime context with timer tracking.
 * @private
 * @param {HonApp} appInstance - HonApp instance to attach as homey.app
 * @returns {Object} Mock homey runtime object with tracked timers
 * @example
 * const ctx = _createMockHomeyContext(app);
 */
function _createMockHomeyContext(appInstance) {
  const settingsMap = new Map();
  const activeTimeouts = new Set();
  const activeIntervals = new Set();
  const intervalCallbacks = new Map();

  const homey = {
    app: appInstance,
    manifest: { version: '1.0.6' },
    __: (key) => _translate(key),
    i18n: {
      getLanguage: () => 'en'
    },
    settings: {
      get: (k) => settingsMap.get(k),
      set: (k, v) => settingsMap.set(k, v),
      unset: (k) => settingsMap.delete(k)
    },
    flow: {
      getDeviceTriggerCard: () => ({ trigger: async () => {} }),
      getActionCard: () => ({
        registerArgumentAutocompleteListener: () => {},
        registerRunListener: () => {}
      })
    },
    setTimeout: (fn, ms) => {
      const handle = setTimeout(() => {
        activeTimeouts.delete(handle);
        fn();
      }, ms);
      activeTimeouts.add(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      activeTimeouts.delete(handle);
      clearTimeout(handle);
    },
    setInterval: (fn, ms) => {
      const handle = setInterval(fn, ms);
      activeIntervals.add(handle);
      intervalCallbacks.set(handle, fn);
      return handle;
    },
    clearInterval: (handle) => {
      activeIntervals.delete(handle);
      intervalCallbacks.delete(handle);
      clearInterval(handle);
    },
    _activeTimeouts: activeTimeouts,
    _activeIntervals: activeIntervals,
    _intervalCallbacks: intervalCallbacks,
    _clearAllTrackedTimers: () => {
      for (const t of activeTimeouts) clearTimeout(t);
      for (const i of activeIntervals) clearInterval(i);
      activeTimeouts.clear();
      activeIntervals.clear();
      intervalCallbacks.clear();
    }
  };

  return homey;
}

/**
 * Instantiates and configures a WashingMachineDevice attached to a mock Homey context.
 * @private
 * @param {Object} homey - Mock homey runtime object
 * @param {string} mac - Appliance MAC address
 * @returns {WashingMachineDevice} Configured device instance
 * @example
 * const device = _createMockDevice(homey, 'AA-BB-CC-DD-EE-FF');
 */
function _createMockDevice(homey, mac = 'AA-BB-CC-DD-EE-FF') {
  const device = new WashingMachineDevice();
  device.homey = homey;
  device._store.set('macAddress', mac);
  device._retryBaseDelayMs = 40;
  device._retryMaxDelayMs = 120;
  device.driver = {
    getDevices: () => [device]
  };
  return device;
}

/**
 * Builds valid JWT-backed saved tokens (expired so refresh is triggered).
 * @private
 * @returns {Object} Saved tokens object
 */
function _createExpiredSavedTokens() {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    accessToken: 'expired-access',
    idToken: _makeJwt({ exp: nowSec - 3600 }),
    refreshToken: 'legacy-refresh-token',
    cognitoToken: _makeJwt({ exp: nowSec - 3600 }),
    sessionId: 'ciam-session-123',
    expiresAt: new Date(Date.now() - 3600 * 1000).toISOString()
  };
}

/**
 * Returns a standard valid CIAM refresh response with future JWT expirations.
 * @private
 * @returns {Object} HTTP 200 CIAM token payload
 */
function _createValidCiamRefreshResponse() {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    status: 200,
    data: {
      tokens: {
        access_token: 'fresh-access',
        id_token: _makeJwt({ exp: nowSec + 28800, email: 'user@test.it' }),
        cognito_token: _makeJwt({ exp: nowSec + 900 }),
        refresh_token: 'fresh-rt'
      }
    }
  };
}

/**
 * Creates a standard HTTP mock handler covering hOn REST endpoints.
 * @private
 * @param {Object} [overrides] - Optional custom callbacks per endpoint
 * @returns {Function} HTTP handler function
 */
function _createDefaultHttpHandler(overrides = {}) {
  return async (method, url, data, config) => {
    if (url.includes('/ciam/refresh')) {
      if (overrides.ciamRefresh) return overrides.ciamRefresh(method, url, data, config);
      return _createValidCiamRefreshResponse();
    }
    if (url.includes('/unified-api/v1/view/appliance-list')) {
      if (overrides.loadAppliances) return overrides.loadAppliances();
      return {
        status: 200,
        data: {
          success: true,
          modules: {
            applianceList: {
              success: true,
              payload: {
                appliances: [
                  {
                    macAddress: 'AA-BB-CC-DD-EE-FF',
                    applianceTypeName: 'WM',
                    applianceType: 'WM',
                    nickName: 'TestWasher',
                    modelName: 'TestModel',
                    code: 'TESTCODE',
                    topics: {
                      subscribe: ['haier/things/AA-BB-CC-DD-EE-FF/event/appliancestatus/update']
                    }
                  }
                ]
              }
            }
          }
        }
      };
    }
    if (url.includes('/commands/v1/retrieve')) {
      return { status: 200, data: { payload: { resultCode: '0' } } };
    }
    if (url.includes('/favourite')) {
      return { status: 200, data: { payload: { favourites: [] } } };
    }
    if (url.includes('/history')) {
      return { status: 200, data: { payload: { history: [] } } };
    }
    if (url.includes('/app-config')) {
      return { status: 200, data: { payload: {} } };
    }
    if (url.includes('/commands/v1/context')) {
      if (overrides.loadAttributes) return overrides.loadAttributes();
      return {
        status: 200,
        data: {
          payload: {
            shadow: {
              parameters: {
                machMode: { parNewVal: '0' },
                prPhase: { parNewVal: '0' }
              }
            },
            lastConnEvent: { category: 'CONNECTED' }
          }
        }
      };
    }
    if (url.includes('/auth/v1/introspection')) {
      return { status: 200, data: { payload: { tokenSigned: 'signed-aws-token' } } };
    }
    return { status: 200, data: {} };
  };
}

let passed = 0;
let failed = 0;

/**
 * Runs a single async test case and reports pass/fail status.
 * @private
 * @param {string} description - Test description
 * @param {Function} fn - Async test body
 * @returns {Promise<void>} Resolves when complete
 */
async function _runTest(description, fn) {
  try {
    await fn();
    console.log(`✓ ${description}`);
    passed++;
  } catch (error) {
    console.log(`✗ ${description}`);
    console.log(`  Error: ${error.message}`);
    failed++;
  }
}

/**
 * Asserts a condition is truthy.
 * @private
 * @param {boolean} condition - Condition to check
 * @param {string} message - Error message on failure
 * @returns {void}
 * @throws {Error} When condition is falsy
 */
function _assert(condition, message) {
  if (!condition) {
    throw new Error(message || 'Assertion failed');
  }
}

(async () => {
  console.log('\n========================================');
  console.log('HOMEY NETWORK RESILIENCE TESTS');
  console.log('========================================\n');

  // Test 1: HonApp.startMqttClient() attaches listeners BEFORE connect() and cleans up on AggregateError [ETIMEDOUT]
  await _runTest('HonApp.startMqttClient() handles AggregateError [ETIMEDOUT] safely and cleans up _mqttClient', async () => {
    const app = new HonApp();
    const homey = _createMockHomeyContext(app);
    app.homey = homey;
    app._auth = { idToken: 'mock-id-token' };
    app._api = {
      loadAwsToken: async () => 'signed-aws-token',
      auth: { idToken: 'mock-id-token' }
    };
    app._mqttClient = null;
    app._lastRestoreNetworkError = false;

    const observedMqttErrors = [];
    app.on('mqtt:error', (err) => observedMqttErrors.push(err));

    activeMqttConnect = () => {
      const socket = new EventEmitter();
      socket.subscribe = (_t, _o, cb) => cb && cb(null);
      socket.end = (_f, _o, cb) => {
        const fn = typeof _o === 'function' ? _o : cb;
        if (typeof fn === 'function') fn();
      };
      setTimeout(() => socket.emit('error', _createAggregateTimeoutError()), 20);
      return socket;
    };

    let caughtError = null;
    try {
      await app.startMqttClient([]);
    } catch (err) {
      caughtError = err;
    } finally {
      homey._clearAllTrackedTimers();
    }

    _assert(caughtError !== null, 'startMqttClient() should reject on ETIMEDOUT');
    _assert(app.getMqttClient() === null, 'App _mqttClient should be reset to null after failed start');
    _assert(observedMqttErrors.length === 1, 'mqtt:error listener attached before connect() should receive the error');
    _assert(
      app.errors.some((line) => line.includes('ETIMEDOUT')),
      `App error logs should contain formatted ETIMEDOUT, got: ${app.errors.join(' | ')}`
    );
  });

  // Test 2: _tryRestoreSession() + _initializeDevice() auto-retries on ETIMEDOUT and recovers when network returns
  await _runTest('WashingMachineDevice._initializeDevice() auto-retries after CIAM ETIMEDOUT and becomes available', async () => {
    const app = new HonApp();
    const homey = _createMockHomeyContext(app);
    app.homey = homey;
    homey.settings.set('honTokens', _createExpiredSavedTokens());

    let refreshAttempts = 0;
    activeHttpHandler = _createDefaultHttpHandler({
      ciamRefresh: async () => {
        refreshAttempts++;
        // Attempt 1 fails during app.onInit(); attempt 2 fails during device.onInit();
        // attempt 3 succeeds when the device's scheduled retry timer fires.
        if (refreshAttempts <= 2) {
          throw _createAggregateTimeoutError();
        }
        return _createValidCiamRefreshResponse();
      }
    });

    activeMqttConnect = () => {
      const socket = new EventEmitter();
      socket.subscribe = (_t, _o, cb) => cb && cb(null);
      socket.end = (_f, _o, cb) => {
        const fn = typeof _o === 'function' ? _o : cb;
        if (typeof fn === 'function') fn();
      };
      setTimeout(() => socket.emit('connect', { reasonCode: 0 }), 15);
      return socket;
    };

    const device = _createMockDevice(homey);

    try {
      await app.onInit();
      _assert(!app.isAuthenticated(), 'App should not be authenticated when initial refresh timed out');
      _assert(app.isLastRestoreNetworkError() === true, 'App should flag transient network error on restore');

      await device.onInit();
      _assert(device.available === false, 'Device should be unavailable while offline');
      _assert(device._initRetryTimer !== null, 'Device should schedule automatic init retry');

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (device.available && app.isAuthenticated()) break;
        await _sleep(30);
      }

      _assert(app.isAuthenticated() === true, 'App should authenticate once network recovers');
      _assert(device.available === true, 'Device should become available after retry succeeds');
      _assert(device._initRetryTimer === null, 'Init retry timer should be cleared after success');
    } finally {
      await device.onUninit();
      await app.onUninit();
      homey._clearAllTrackedTimers();
    }
  });

  // Test 3: Permanent CIAM rejection (HTTP 400) does NOT schedule infinite retry loops
  await _runTest('WashingMachineDevice._initializeDevice() does NOT retry infinitely when CIAM rejects session (HTTP 400)', async () => {
    const app = new HonApp();
    const homey = _createMockHomeyContext(app);
    app.homey = homey;
    homey.settings.set('honTokens', _createExpiredSavedTokens());

    activeHttpHandler = _createDefaultHttpHandler({
      ciamRefresh: async () => {
        const err = new Error('Request failed with status code 400');
        err.response = { status: 400, data: { code: 'AUTH_SESSION_NOT_FOUND' } };
        throw err;
      }
    });

    const device = _createMockDevice(homey);

    try {
      await app.onInit();
      _assert(app.isLastRestoreNetworkError() === false, 'HTTP 400 rejection must NOT be marked as network error');

      await device.onInit();
      _assert(device.available === false, 'Device should remain unavailable');
      _assert(
        device.unavailableReason === enLocales.device.not_authenticated,
        `Expected not_authenticated message, got: ${device.unavailableReason}`
      );
      _assert(device._initRetryTimer === null, 'Must NOT schedule retry timer when session was rejected by server');
    } finally {
      await device.onUninit();
      await app.onUninit();
      homey._clearAllTrackedTimers();
    }
  });

  // Test 4: initializeMqtt() failure activates polling (with loadAttributes()) + MQTT retry, then recovers
  await _runTest('WashingMachineDevice.initializeMqtt() retries MQTT and runs loadAttributes() during fallback polling', async () => {
    const app = new HonApp();
    const homey = _createMockHomeyContext(app);
    app.homey = homey;
    homey.settings.set('honTokens', _createExpiredSavedTokens());

    let attributesCalls = 0;
    activeHttpHandler = _createDefaultHttpHandler({
      loadAttributes: async () => {
        attributesCalls++;
        return {
          status: 200,
          data: {
            payload: {
              shadow: {
                parameters: {
                  machMode: { parNewVal: '0' },
                  prPhase: { parNewVal: '0' }
                }
              },
              lastConnEvent: { category: 'CONNECTED' }
            }
          }
        };
      }
    });

    let mqttAttempts = 0;
    activeMqttConnect = () => {
      mqttAttempts++;
      const socket = new EventEmitter();
      socket.subscribe = (_t, _o, cb) => cb && cb(null);
      socket.end = (_f, _o, cb) => {
        const fn = typeof _o === 'function' ? _o : cb;
        if (typeof fn === 'function') fn();
      };
      if (mqttAttempts === 1) {
        setTimeout(() => socket.emit('error', _createAggregateTimeoutError()), 15);
      } else {
        setTimeout(() => socket.emit('connect', { reasonCode: 0 }), 15);
      }
      return socket;
    };

    const device = _createMockDevice(homey);

    try {
      await app.onInit();
      await device.onInit();

      _assert(mqttAttempts === 1, `Expected 1st MQTT attempt during onInit, got ${mqttAttempts}`);
      _assert(
        device.warning === enLocales.device.mqtt_disconnected,
        `Expected localized mqtt_disconnected warning, got: ${device.warning}`
      );
      _assert(device._mqttRetryTimer !== null, 'MQTT retry timer should be scheduled after failure');
      _assert(device._pollInterval !== null, 'Fallback polling should be active while MQTT is down');

      // Invoke the actual polling interval callback to verify loadAttributes() is executed
      const beforePollingCalls = attributesCalls;
      const pollCb = homey._intervalCallbacks.get(device._pollInterval);
      _assert(typeof pollCb === 'function', 'Polling interval callback should be registered');
      await pollCb();
      _assert(
        attributesCalls === beforePollingCalls + 1,
        `Fallback polling callback must invoke loadAttributes() (expected ${beforePollingCalls + 1}, got ${attributesCalls})`
      );

      // Wait for automatic MQTT retry to succeed
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (mqttAttempts >= 2 && device._mqttRetryTimer === null && device._pollInterval === null) {
          break;
        }
        await _sleep(30);
      }

      _assert(mqttAttempts >= 2, 'MQTT should have retried automatically');
      _assert(device._mqttRetryTimer === null, 'MQTT retry timer should clear once connected');
      _assert(device._pollInterval === null, 'Fallback polling should stop once MQTT connects');
      _assert(device.warning === null, 'Warning should clear once MQTT connects');

      // Also verify _startPolling() source invokes loadAttributes()
      const deviceSource = fs.readFileSync(
        path.resolve(__dirname, '..', 'drivers', 'washing-machine', 'device.js'),
        'utf8'
      );
      _assert(
        /setInterval[\s\S]*?loadAttributes\(\)[\s\S]*?_updateCapabilities\(\)/.test(deviceSource),
        '_startPolling() must call loadAttributes() before _updateCapabilities()'
      );
    } finally {
      await device.onUninit();
      await app.onUninit();
      homey._clearAllTrackedTimers();
    }
  });

  // Test 5: onUninit() and onDeleted() clear all timers and listeners without leaks
  await _runTest('WashingMachineDevice.onUninit() and onDeleted() clean up all timers and event listeners', async () => {
    const app = new HonApp();
    const homey = _createMockHomeyContext(app);
    app.homey = homey;
    homey.settings.set('honTokens', _createExpiredSavedTokens());

    activeHttpHandler = _createDefaultHttpHandler();
    activeMqttConnect = () => {
      const socket = new EventEmitter();
      socket.subscribe = (_t, _o, cb) => cb && cb(null);
      socket.end = (_f, _o, cb) => {
        const fn = typeof _o === 'function' ? _o : cb;
        if (typeof fn === 'function') fn();
      };
      setTimeout(() => socket.emit('connect', { reasonCode: 0 }), 10);
      return socket;
    };

    const device = _createMockDevice(homey);

    try {
      await app.onInit();
      await device.onInit();

      // Simulate pending timers to verify cleanup clears everything
      device._scheduleInitRetry();
      device._scheduleMqttRetry();
      device._pollInterval = homey.setInterval(() => {}, 60000);

      await device.onUninit();

      _assert(device._initRetryTimer === null, '_initRetryTimer must be null after onUninit()');
      _assert(device._mqttRetryTimer === null, '_mqttRetryTimer must be null after onUninit()');
      _assert(device._pollInterval === null, '_pollInterval must be null after onUninit()');
      _assert(homey._activeTimeouts.size === 0, 'All Homey timeouts must be cleared after onUninit()');
      _assert(homey._activeIntervals.size === 0, 'All Homey intervals must be cleared after onUninit()');
      _assert(
        app.listenerCount('mqtt:disconnected') === 0 && app.listenerCount('mqtt:connected') === 0,
        'App MQTT listeners must be removed after onUninit()'
      );
      _assert(
        device._appliance.extra.listenerCount('attributesUpdated') === 0,
        'Library event listeners must be removed after onUninit()'
      );

      await device.onDeleted();
      _assert(device._appliance === null, '_appliance must be cleared after onDeleted()');
    } finally {
      await app.onUninit();
      homey._clearAllTrackedTimers();
    }
  });

  console.log('\n========================================');
  console.log('TEST SUMMARY');
  console.log('========================================');
  console.log(`Total: ${passed + failed}`);
  console.log(`✓ Passed: ${passed}`);
  console.log(`✗ Failed: ${failed}`);
  console.log('========================================\n');

  process.exit(failed > 0 ? 1 : 0);
})();
