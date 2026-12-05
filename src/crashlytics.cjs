const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { URL, URLSearchParams } = require('url');

const FIREBASE_CRASHLYTICS_SCOPE = 'https://www.googleapis.com/auth/firebase';
const FIREBASE_CRASHLYTICS_API_ROOT = 'https://firebasecrashlytics.googleapis.com/v1alpha';
const FIREBASE_MANAGEMENT_API_ROOT = 'https://firebase.googleapis.com/v1beta1';
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FIREBASE_TOP_ISSUES_REPORT_ID = 'topIssues';

let cachedAccessToken = null;

class FirebaseCrashlyticsError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'FirebaseCrashlyticsError';
    this.code = options.code || 'firebase_crashlytics_error';
    this.statusCode = options.statusCode || 500;
    this.details = options.details || null;
  }
}

function envValue(primary, fallback = null) {
  const primaryValue = process.env[primary];
  if (primaryValue !== undefined && primaryValue !== '') {
    return primaryValue;
  }

  if (fallback) {
    const fallbackValue = process.env[fallback];
    if (fallbackValue !== undefined && fallbackValue !== '') {
      return fallbackValue;
    }
  }

  return '';
}

function envNumber(name, raw, defaultValue) {
  if (!raw) {
    return defaultValue;
  }

  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new FirebaseCrashlyticsError(`${name} must be a positive number`, {
      code: 'config_error',
      statusCode: 500,
    });
  }

  return value;
}

function parseServiceAccount(raw) {
  if (!raw) {
    return null;
  }

  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') {
      throw new Error('not an object');
    }
    return data;
  } catch (error) {
    throw new FirebaseCrashlyticsError(`Invalid Firebase service account JSON: ${error.message}`, {
      code: 'config_error',
      statusCode: 500,
    });
  }
}

function loadServiceAccount() {
  const inlineJson = envValue('FIREBASE_CRASHLYTICS_SERVICE_ACCOUNT_JSON').trim();
  if (inlineJson) {
    return parseServiceAccount(inlineJson);
  }

  const serviceAccountFile = envValue(
    'FIREBASE_CRASHLYTICS_SERVICE_ACCOUNT_FILE',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ).trim();

  if (!serviceAccountFile) {
    return null;
  }

  try {
    return parseServiceAccount(fs.readFileSync(serviceAccountFile, 'utf8'));
  } catch (error) {
    throw new FirebaseCrashlyticsError(`Failed to read Firebase service account file: ${error.message}`, {
      code: 'config_error',
      statusCode: 500,
    });
  }
}

function getConfig() {
  const token = envValue('FIREBASE_CRASHLYTICS_TOKEN').trim();
  const requestTimeoutMs = envNumber(
    'FIREBASE_CRASHLYTICS_REQUEST_TIMEOUT_MS',
    process.env.FIREBASE_CRASHLYTICS_REQUEST_TIMEOUT_MS,
    30000,
  );
  const serviceAccount = token ? null : loadServiceAccount();

  if (!token && !serviceAccount) {
    throw new FirebaseCrashlyticsError(
      'FIREBASE_CRASHLYTICS_TOKEN or FIREBASE_CRASHLYTICS_SERVICE_ACCOUNT_FILE/JSON is required',
      {
        code: 'config_error',
        statusCode: 500,
      },
    );
  }

  return {
    token,
    requestTimeoutMs,
    serviceAccount,
  };
}

function base64UrlEncode(value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function signJwt(payload, privateKey) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKey);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function createRequestBundle(targetUrl, config, options = {}) {
  const url = new URL(targetUrl);
  const headers = {
    Accept: 'application/json',
    ...(options.headers || {}),
  };
  const body = options.body !== undefined
    ? JSON.stringify(options.body)
    : (options.bodyRaw !== undefined ? options.bodyRaw : null);

  if (body !== null && headers['Content-Type'] === undefined) {
    headers['Content-Type'] = options.bodyRaw !== undefined
      ? 'application/x-www-form-urlencoded'
      : 'application/json';
  }

  if (body !== null) {
    headers['Content-Length'] = String(Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body)));
  }

  if (url.protocol !== 'https:') throw new Error('Firebase requires HTTPS');
  const port = url.port || 443;

  return {
    client: https,
    options: {
      protocol: url.protocol,
      hostname: url.hostname,
      port,
      path: `${url.pathname}${url.search}`,
      method: options.method || 'GET',
      headers,
    },
    body,
  };
}

function requestText(targetUrl, config, options = {}, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    let bundle;

    try {
      bundle = createRequestBundle(targetUrl, config, options);
    } catch (error) {
      reject(new FirebaseCrashlyticsError(`Failed to configure request: ${error.message}`, {
        code: 'config_error',
        statusCode: 500,
      }));
      return;
    }

    const req = bundle.client.request(bundle.options, (res) => {
      let body = '';
      res.setEncoding('utf8');

      res.on('data', (chunk) => {
        body += chunk;
      });

      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          if (redirectCount >= 5) {
            reject(new FirebaseCrashlyticsError('Too many Firebase Crashlytics redirects', {
              code: 'http_error',
              statusCode: 502,
            }));
            return;
          }

          const nextUrl = new URL(res.headers.location, targetUrl);
          if (nextUrl.origin !== new URL(targetUrl).origin) {
            reject(new FirebaseCrashlyticsError('Firebase redirected to a different origin', {
              code: 'http_error',
              statusCode: 502,
            }));
            return;
          }
          requestText(nextUrl.toString(), config, options, redirectCount + 1).then(resolve).catch(reject);
          return;
        }

        if (res.statusCode === 401 || res.statusCode === 403) {
          reject(new FirebaseCrashlyticsError(`Firebase Crashlytics auth failed with status ${res.statusCode}`, {
            code: 'auth_error',
            statusCode: 502,
            details: body.slice(0, 500),
          }));
          return;
        }

        if (res.statusCode === 404) {
          reject(new FirebaseCrashlyticsError('Firebase Crashlytics resource not found', {
            code: 'not_found',
            statusCode: 404,
            details: body.slice(0, 500),
          }));
          return;
        }

        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          reject(new FirebaseCrashlyticsError(`Firebase Crashlytics HTTP error ${res.statusCode || 'unknown'}`, {
            code: 'http_error',
            statusCode: 502,
            details: body.slice(0, 500),
          }));
          return;
        }

        resolve(body);
      });
    });

    req.setTimeout(config.requestTimeoutMs, () => {
      req.destroy(new FirebaseCrashlyticsError('Firebase Crashlytics request timed out', {
        code: 'timeout',
        statusCode: 504,
      }));
    });

    req.on('error', (error) => {
      if (error instanceof FirebaseCrashlyticsError) {
        reject(error);
        return;
      }

      reject(new FirebaseCrashlyticsError(`Firebase Crashlytics request failed: ${error.message}`, {
        code: 'request_failed',
        statusCode: 502,
      }));
    });

    if (bundle.body !== null) {
      req.write(bundle.body);
    }

    req.end();
  });
}

async function requestJson(targetUrl, config, options = {}) {
  const body = await requestText(targetUrl, config, options);
  try {
    return JSON.parse(body);
  } catch (error) {
    throw new FirebaseCrashlyticsError(`Invalid JSON from Firebase Crashlytics: ${error.message}`, {
      code: 'invalid_response',
      statusCode: 502,
    });
  }
}

async function getAccessToken(config = getConfig()) {
  if (config.token) {
    return config.token;
  }

  const serviceAccount = config.serviceAccount;
  if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
    throw new FirebaseCrashlyticsError('Firebase service account must include client_email and private_key', {
      code: 'config_error',
      statusCode: 500,
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const accountKey = crypto.createHash('sha256')
    .update(JSON.stringify([serviceAccount.client_email, serviceAccount.private_key, serviceAccount.token_uri]))
    .digest('hex');
  if (cachedAccessToken?.accountKey === accountKey && cachedAccessToken.expiresAt - 60 > now) {
    return cachedAccessToken.accessToken;
  }

  const assertion = signJwt({
    iss: serviceAccount.client_email,
    scope: FIREBASE_CRASHLYTICS_SCOPE,
    aud: serviceAccount.token_uri || GOOGLE_OAUTH_TOKEN_URL,
    exp: now + 3600,
    iat: now,
  }, serviceAccount.private_key);

  const tokenResponse = await requestJson(
    serviceAccount.token_uri || GOOGLE_OAUTH_TOKEN_URL,
    config,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      bodyRaw: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    },
  );

  if (!tokenResponse.access_token) {
    throw new FirebaseCrashlyticsError('Firebase OAuth token response did not contain access_token', {
      code: 'auth_error',
      statusCode: 502,
      details: JSON.stringify(tokenResponse, null, 2).slice(0, 500),
    });
  }

  cachedAccessToken = {
    accountKey,
    accessToken: tokenResponse.access_token,
    expiresAt: now + Number(tokenResponse.expires_in || 3600),
  };

  return cachedAccessToken.accessToken;
}

async function requestFirebaseJson(apiPath, options = {}) {
  const config = options.config || getConfig();
  const token = await getAccessToken(config);
  const targetUrl = apiPath.startsWith('http')
    ? apiPath
    : `${FIREBASE_CRASHLYTICS_API_ROOT}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;

  return requestJson(targetUrl, config, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
    ...(options.body !== undefined ? { body: options.body } : {}),
    ...(options.bodyRaw !== undefined ? { bodyRaw: options.bodyRaw } : {}),
  });
}

async function requestFirebaseManagementJson(apiPath, options = {}) {
  const config = options.config || getConfig();
  const token = await getAccessToken(config);
  const targetUrl = apiPath.startsWith('http')
    ? apiPath
    : `${FIREBASE_MANAGEMENT_API_ROOT}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;

  return requestJson(targetUrl, config, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
    ...(options.body !== undefined ? { body: options.body } : {}),
    ...(options.bodyRaw !== undefined ? { bodyRaw: options.bodyRaw } : {}),
  });
}

function createCrashlytics({ artifactDirectory }) {
  function timestampSlug() {
    return new Date().toISOString().replace(/[:.]/g, '-');
  }

  function writeArtifacts(userId, spaceId, kind, payload) {
    const root = firebaseArtifactsRoot(userId, spaceId);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const safeKind = String(kind).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
    const artifactsRoot = fs.mkdtempSync(path.join(root, `${safeKind}-${timestampSlug()}-`));
    const responsePath = path.join(artifactsRoot, 'response.json');
    fs.writeFileSync(responsePath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    return {
      artifacts_path: artifactsRoot,
      response_path: responsePath,
    };
  }

  function firebaseArtifactsRoot(userId, spaceId) {
    return artifactDirectory(userId, spaceId);
  }

  function writeLatestArtifactPointer(userId, spaceId, name, payload) {
    const artifactsRoot = firebaseArtifactsRoot(userId, spaceId);
    fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
    const pointerPath = path.join(artifactsRoot, path.basename(name));
    const pending = path.join(artifactsRoot, `.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(pending, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(pending, pointerPath);
    } finally {
      fs.rmSync(pending, { force: true });
    }
    return pointerPath;
  }

  function readLatestArtifactPointer(userId, spaceId, name) {
    const pointerPath = path.join(firebaseArtifactsRoot(userId, spaceId), path.basename(name));
    try {
      return JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        throw new FirebaseCrashlyticsError(`No saved Firebase Crashlytics ranking found in space ${spaceId}`, {
          code: 'not_found',
          statusCode: 404,
        });
      }

      throw new FirebaseCrashlyticsError(`Failed to read saved Firebase Crashlytics ranking: ${error.message}`, {
        code: 'invalid_response',
        statusCode: 500,
      });
    }
  }

  function normalizeRequiredText(name, value) {
    const text = String(value || '').trim();
    if (!text) {
      throw new FirebaseCrashlyticsError(`${name} is required`, {
        code: 'validation_error',
        statusCode: 400,
      });
    }

    return text;
  }

  function normalizeOptionalText(value) {
    const text = String(value || '').trim();
    return text || null;
  }

  function normalizePositiveInteger(name, value, defaultValue = null) {
    if (value === undefined || value === null || value === '') {
      return defaultValue;
    }

    const number = Number(value);
    if (!Number.isInteger(number) || number <= 0) {
      throw new FirebaseCrashlyticsError(`${name} must be a positive integer`, {
        code: 'validation_error',
        statusCode: 400,
      });
    }

    return number;
  }

  function buildAppParent(projectId, appId) {
    return `projects/${normalizeRequiredText('project_id', projectId)}/apps/${normalizeRequiredText('app_id', appId)}`;
  }

  function buildIssueName(projectId, appId, issueId) {
    return `${buildAppParent(projectId, appId)}/issues/${normalizeRequiredText('issue_id', issueId)}`;
  }

  function buildReportName(projectId, appId, reportId) {
    return `${buildAppParent(projectId, appId)}/reports/${normalizeRequiredText('report_id', reportId)}`;
  }

  function buildEventName(projectId, appId, eventIdOrName) {
    const value = normalizeRequiredText('event_id', eventIdOrName);
    if (value.startsWith('projects/')) {
      const eventId = String(value.split('/events/')[1] || '').trim();
      if (!eventId) {
        throw new FirebaseCrashlyticsError(`Unsupported Firebase event resource name: ${value}`, {
          code: 'validation_error',
          statusCode: 400,
        });
      }
      return `${buildAppParent(projectId, appId)}/events/${eventId}`;
    }
    return `${buildAppParent(projectId, appId)}/events/${value}`;
  }

  function eventTail(value) {
    const text = normalizeRequiredText('event_id', value);
    if (text.startsWith('projects/')) {
      const tail = String(text.split('/events/')[1] || '').trim();
      return tail || text;
    }
    return text;
  }

  function buildEventRef(event) {
    if (!event || typeof event !== 'object') {
      return {
        preferred: null,
        event_name: null,
        event_id_full: null,
        event_id_numeric_suffix: null,
      };
    }

    const eventName = event.name || null;
    const eventIdFull = event.eventId || null;
    let numericSuffix = null;

    if (eventIdFull) {
      const match = String(eventIdFull).match(/_(\d+)$/);
      numericSuffix = match ? match[1] : (/^\d+$/.test(String(eventIdFull)) ? String(eventIdFull) : null);
    }

    return {
      preferred: eventName || eventIdFull || numericSuffix || null,
      event_name: eventName,
      event_id_full: eventIdFull,
      event_id_numeric_suffix: numericSuffix,
    };
  }

  async function findEventByLooseToken(projectId, appId, token, options = {}) {
    const lookupToken = normalizeRequiredText('event_id', token);
    const pageSize = normalizePositiveInteger('page_size', options.pageSize, 100) || 100;
    const result = await listCrashEvents(projectId, appId, {
      pageSize,
      pageToken: options.pageToken || null,
    });

    const matched = result.events.find((event) => {
      const eventId = String(event?.event_id || '');
      const eventName = String(event?.name || '');
      return eventId === lookupToken
        || eventId.endsWith(`_${lookupToken}`)
        || eventName.endsWith(`/${lookupToken}`)
        || eventName.endsWith(`_${lookupToken}`);
    });

    return matched ? matched.raw : null;
  }

  function parseCrashlyticsIssueUrl(value) {
    let url;
    try {
      url = new URL(normalizeRequiredText('url', value));
    } catch {
      throw new FirebaseCrashlyticsError('Expected a Firebase Console issue URL', {
        code: 'validation_error',
        statusCode: 400,
      });
    }
    const match = url.origin === 'https://console.firebase.google.com' && url.pathname.match(/\/project\/([^/]+)\/crashlytics\/app\/([^/]+)\/issues\/([^/?#]+)/);
    if (!match) {
      throw new FirebaseCrashlyticsError(`Unsupported Firebase Crashlytics issue URL`, {
        code: 'validation_error',
        statusCode: 400,
      });
    }

    return {
      url: url.toString(),
      project_id: decodeURIComponent(match[1]),
      app_id: decodeURIComponent(match[2]),
      issue_id: decodeURIComponent(match[3]),
      time: normalizeOptionalText(url.searchParams.get('time')),
      types: normalizeOptionalText(url.searchParams.get('types')),
      session_event_key: normalizeOptionalText(url.searchParams.get('sessionEventKey')),
    };
  }

  function isFirebaseConsoleAppSelector(value) {
    const text = normalizeRequiredText('app_id', value);
    return text.startsWith('android:') || text.startsWith('ios:') || text.startsWith('web:');
  }

  async function resolveFirebaseAppId(projectId, appId) {
    const normalizedProjectId = normalizeRequiredText('project_id', projectId);
    const normalizedAppId = normalizeRequiredText('app_id', appId);

    if (!isFirebaseConsoleAppSelector(normalizedAppId)) {
      return normalizedAppId;
    }

    const separatorIndex = normalizedAppId.indexOf(':');
    const platform = normalizedAppId.slice(0, separatorIndex);
    const platformValue = normalizedAppId.slice(separatorIndex + 1).trim();

    if (!platformValue) {
      throw new FirebaseCrashlyticsError(`Unsupported Firebase console app selector: ${normalizedAppId}`, {
        code: 'validation_error',
        statusCode: 400,
      });
    }

    const routeByPlatform = {
      android: `/projects/${normalizedProjectId}/androidApps`,
      ios: `/projects/${normalizedProjectId}/iosApps`,
      web: `/projects/${normalizedProjectId}/webApps`,
    };
    const route = routeByPlatform[platform];

    if (!route) {
      throw new FirebaseCrashlyticsError(`Unsupported Firebase app platform in selector: ${normalizedAppId}`, {
        code: 'validation_error',
        statusCode: 400,
      });
    }

    const response = await requestFirebaseManagementJson(route);
    const apps = Array.isArray(response.apps) ? response.apps : [];
    const resolved = apps.find((app) => {
      if (!app || typeof app !== 'object') {
        return false;
      }

      if (platform === 'android') {
        return app.packageName === platformValue || app.appId === normalizedAppId;
      }

      if (platform === 'ios') {
        return app.bundleId === platformValue || app.appId === normalizedAppId;
      }

      return app.appId === platformValue || app.appId === normalizedAppId;
    });

    if (!resolved?.appId) {
      throw new FirebaseCrashlyticsError(
        `Firebase app not found for selector ${normalizedAppId} in project ${normalizedProjectId}`,
        {
          code: 'not_found',
          statusCode: 404,
        },
      );
    }

    return resolved.appId;
  }

  function pickIssueSignalNames(signals) {
    if (!Array.isArray(signals)) {
      return [];
    }

    return signals
      .map((item) => item?.signal || item?.name || null)
      .filter(Boolean);
  }

  function normalizeIssue(issue) {
    if (!issue || typeof issue !== 'object') {
      return null;
    }

    return {
      name: issue.name || null,
      id: issue.id || null,
      title: issue.title || null,
      subtitle: issue.subtitle || null,
      error_type: issue.errorType || null,
      state: issue.state || null,
      first_seen_time: issue.firstSeenTime || null,
      last_seen_time: issue.lastSeenTime || null,
      first_seen_version: issue.firstSeenVersion || null,
      last_seen_version: issue.lastSeenVersion || null,
      sample_event: issue.sampleEvent || null,
      sample_event_ref: buildEventRef({
        name: issue.sampleEvent || null,
        eventId: issue.sampleEvent ? String(issue.sampleEvent).split('/').pop() || null : null,
      }),
      uri: issue.uri || null,
      notes_count: issue.notesCount || null,
      signals: pickIssueSignalNames(issue.signals),
      variants: Array.isArray(issue.variants)
        ? issue.variants.map((variant) => ({
          id: variant.id || null,
          title: variant.title || null,
          subtitle: variant.subtitle || null,
        }))
        : [],
      raw: issue,
    };
  }

  function simplifyFrame(frame) {
    if (!frame || typeof frame !== 'object') {
      return null;
    }

    return {
      file: frame.file || null,
      symbol: frame.symbol || null,
      offset: frame.offset ?? null,
      line_number: frame.lineNumber ?? null,
      blame: frame.blame === true,
    };
  }

  function simplifyException(exception) {
    if (!exception || typeof exception !== 'object') {
      return null;
    }

    return {
      type: exception.type || null,
      reason: exception.reason || null,
      frames: Array.isArray(exception.frames)
        ? exception.frames.slice(0, 20).map(simplifyFrame).filter(Boolean)
        : [],
    };
  }

  function normalizeEvent(event) {
    if (!event || typeof event !== 'object') {
      return null;
    }

    return {
      name: event.name || null,
      event_id: event.eventId || null,
      event_ref: buildEventRef(event),
      issue_title: event.issueTitle || null,
      issue_subtitle: event.issueSubtitle || null,
      issue: event.issue ? normalizeIssue(event.issue) : null,
      session_id: event.sessionId || null,
      event_time: event.eventTime || null,
      received_time: event.receivedTime || null,
      platform: event.platform || null,
      bundle_or_package: event.bundleOrPackage || null,
      crashlytics_sdk_version: event.crashlyticsSdkVersion || null,
      build_stamp: event.buildStamp || null,
      version: event.version || null,
      device: event.device || null,
      operating_system: event.operatingSystem || null,
      user: event.user || null,
      app_orientation: event.appOrientation || null,
      device_orientation: event.deviceOrientation || null,
      process_state: event.processState || null,
      blame_frame: simplifyFrame(event.blameFrame),
      exceptions: Array.isArray(event.exceptions)
        ? event.exceptions.slice(0, 10).map(simplifyException).filter(Boolean)
        : [],
      threads: Array.isArray(event.threads) ? event.threads.length : 0,
      logs_count: Array.isArray(event.logs) ? event.logs.length : 0,
      breadcrumbs_count: Array.isArray(event.breadcrumbs) ? event.breadcrumbs.length : 0,
      custom_keys: event.customKeys || {},
      raw: event,
    };
  }

  function normalizeMetric(metric) {
    if (!metric || typeof metric !== 'object') {
      return null;
    }

    return {
      start_time: metric.startTime || null,
      end_time: metric.endTime || null,
      events_count: Number(metric.eventsCount || 0),
      impacted_users_count: Number(metric.impactedUsersCount || 0),
      sessions_count: Number(metric.sessionsCount || 0),
      raw: metric,
    };
  }

  function normalizeIssueGroup(group, index = 0) {
    const metrics = Array.isArray(group?.metrics) ? group.metrics.map(normalizeMetric).filter(Boolean) : [];
    const primaryMetric = metrics[0] || null;
    const issue = normalizeIssue(group?.issue);

    return {
      rank: index + 1,
      issue_id: issue?.id || null,
      title: issue?.title || null,
      subtitle: issue?.subtitle || null,
      error_type: issue?.error_type || null,
      state: issue?.state || null,
      events_count: primaryMetric?.events_count ?? 0,
      impacted_users_count: primaryMetric?.impacted_users_count ?? 0,
      sessions_count: primaryMetric?.sessions_count ?? 0,
      sample_event: issue?.sample_event || null,
      first_seen_version: issue?.first_seen_version || null,
      last_seen_version: issue?.last_seen_version || null,
      uri: issue?.uri || null,
      metric: primaryMetric,
      issue,
      raw: group,
    };
  }

  function buildFilterQuery(options = {}) {
    const query = new URLSearchParams();
    const pageSize = normalizePositiveInteger('page_size', options.pageSize, null);

    if (pageSize !== null) {
      query.set('pageSize', String(pageSize));
    }

    if (options.pageToken) {
      query.set('pageToken', String(options.pageToken));
    }

    if (options.readMask) {
      query.set('readMask', String(options.readMask));
    }

    const scalarMappings = [
      ['filter.issue.id', options.issueId],
      ['filter.issue.variantId', options.issueVariantId],
      ['filter.issue.content', options.issueContent],
      ['filter.interval.startTime', options.startTime],
      ['filter.interval.endTime', options.endTime],
    ];

    scalarMappings.forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        query.set(key, String(value));
      }
    });

    const repeatedMappings = [
      ['filter.issue.errorTypes', options.errorTypes],
      ['filter.issue.states', options.states],
      ['filter.issue.signals', options.signals],
      ['filter.version.displayNames', options.versionDisplayNames],
      ['filter.device.displayNames', options.deviceDisplayNames],
      ['filter.device.formFactors', options.deviceFormFactors],
      ['filter.operatingSystem.displayNames', options.operatingSystemDisplayNames],
      ['filter.browser.displayNames', options.browserDisplayNames],
    ];

    repeatedMappings.forEach(([key, values]) => {
      if (!Array.isArray(values)) {
        return;
      }

      values
        .map((value) => String(value || '').trim())
        .filter(Boolean)
        .forEach((value) => query.append(key, value));
    });

    const suffix = query.toString();
    return suffix ? `?${suffix}` : '';
  }

  function findMatchingEventBySessionEventKey(events, sessionEventKey) {
    const key = normalizeOptionalText(sessionEventKey);
    if (!key || !Array.isArray(events) || events.length === 0) {
      return null;
    }

    const separatorIndex = key.lastIndexOf('_');
    const sessionPart = separatorIndex === -1 ? null : key.slice(0, separatorIndex);
    const eventPart = separatorIndex === -1 ? null : key.slice(separatorIndex + 1);
    const candidates = [key, sessionPart, eventPart].filter(Boolean);

    for (const event of events) {
      const eventName = String(event?.name || '');
      const eventId = String(event?.eventId || '');
      const sessionId = String(event?.sessionId || '');

      if (candidates.some((candidate) => candidate && (
        eventName.endsWith(`/${candidate}`) ||
        eventId === candidate ||
        sessionId === candidate
      ))) {
        return event;
      }
    }

    return null;
  }

  async function getCrashIssue(projectId, appId, issueId, options = {}) {
    const resolvedAppId = await resolveFirebaseAppId(projectId, appId);
    const issue = await requestFirebaseJson(`/${buildIssueName(projectId, resolvedAppId, issueId)}`);
    const result = {
      status: 'ok',
      project_id: projectId,
      app_id: resolvedAppId,
      issue_id: issueId,
      issue: normalizeIssue(issue),
    };

    if (options.spaceId) {
      result.artifacts = writeArtifacts(options.userId, options.spaceId, `issue-${issueId}`, result);
    }

    return result;
  }

  async function listCrashEvents(projectId, appId, options = {}) {
    const resolvedAppId = await resolveFirebaseAppId(projectId, appId);
    const parent = buildAppParent(projectId, resolvedAppId);
    const query = buildFilterQuery(options);
    const data = await requestFirebaseJson(`/${parent}/events${query}`);
    const events = Array.isArray(data.events) ? data.events : [];
    const result = {
      status: 'ok',
      project_id: projectId,
      app_id: resolvedAppId,
      count: events.length,
      next_page_token: data.nextPageToken || null,
      events: events.map(normalizeEvent),
    };

    if (options.spaceId) {
      result.artifacts = writeArtifacts(
        options.userId,
        options.spaceId,
        `events-${normalizeOptionalText(options.issueId) || 'all'}`,
        result,
      );
    }

    return result;
  }

  async function getCrashEvent(projectId, appId, options = {}) {
    const resolvedAppId = await resolveFirebaseAppId(projectId, appId);
    const rawEventRef = options.eventName || options.eventId;
    const rawEventTail = eventTail(rawEventRef);
    let eventName = buildEventName(projectId, resolvedAppId, rawEventRef);
    const parent = buildAppParent(projectId, resolvedAppId);
    const query = new URLSearchParams();
    let resolvedBy = 'event_name_or_full_id';

    if (options.readMask) {
      query.set('readMask', String(options.readMask));
    }
    query.append('names', eventName);

    const suffix = query.toString() ? `?${query.toString()}` : '';
    let data;
    let events = [];
    let event = null;

    try {
      data = await requestFirebaseJson(`/${parent}/events:batchGet${suffix}`);
      events = Array.isArray(data.events) ? data.events : [];
      event = events[0] || null;
    } catch (error) {
      const shouldTryLooseLookup = error instanceof FirebaseCrashlyticsError
        && error.code === 'http_error'
        && /^[0-9]+$/.test(rawEventTail);

      if (!shouldTryLooseLookup) {
        throw error;
      }

      event = await findEventByLooseToken(projectId, resolvedAppId, rawEventTail, {
        pageSize: options.lookupPageSize || 100,
      });
      if (event) {
        resolvedBy = 'numeric_suffix_lookup';
        eventName = buildEventName(projectId, resolvedAppId, event.name || event.eventId || rawEventTail);
      }
    }

    if (!event) {
      throw new FirebaseCrashlyticsError('Firebase Crashlytics event not found', {
        code: 'not_found',
        statusCode: 404,
      });
    }

    const result = {
      status: 'ok',
      project_id: projectId,
      app_id: resolvedAppId,
      lookup: {
        input: {
          raw: rawEventRef || null,
          normalized_tail: rawEventTail || null,
        },
        resolved_by: resolvedBy,
        requested_event_name: eventName,
      },
      event: normalizeEvent(event),
    };

    if (options.spaceId) {
      const eventId = event.eventId || String(event.name || '').split('/').pop() || 'event';
      result.artifacts = writeArtifacts(options.userId, options.spaceId, `event-${eventId}`, result);
    }

    return result;
  }

  async function getCrashIssuesReport(projectId, appId, options = {}) {
    const resolvedAppId = await resolveFirebaseAppId(projectId, appId);
    const query = buildFilterQuery(options);
    const data = await requestFirebaseJson(`/${buildReportName(projectId, resolvedAppId, FIREBASE_TOP_ISSUES_REPORT_ID)}${query}`);
    const groups = Array.isArray(data.groups) ? data.groups : [];
    return {
      status: 'ok',
      project_id: projectId,
      app_id: resolvedAppId,
      report_id: FIREBASE_TOP_ISSUES_REPORT_ID,
      count: groups.length,
      next_page_token: data.nextPageToken || null,
      total_size: data.totalSize ?? null,
      display_name: data.displayName || null,
      usage: data.usage || null,
      items: groups.map((group, index) => normalizeIssueGroup(group, index)),
    };
  }

  async function listTopCrashIssues(projectId, appId, options = {}) {
    const limit = normalizePositiveInteger('limit', options.limit, 10) || 10;
    const days = normalizePositiveInteger('days', options.days, null);
    const startTime = normalizeOptionalText(options.startTime);
    const endTime = normalizeOptionalText(options.endTime);
    const pageSize = Math.min(limit, 100);
    const queryOptions = {
      pageSize,
      pageToken: options.pageToken || null,
      errorTypes: options.errorTypes,
      states: options.states,
      signals: options.signals,
      startTime,
      endTime,
    };

    if (days !== null && !startTime && !endTime) {
      queryOptions.startTime = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      queryOptions.endTime = new Date().toISOString();
    }

    const report = await getCrashIssuesReport(projectId, appId, queryOptions);
    const items = report.items.slice(0, limit).map((item, index) => ({
      ...item,
      rank: index + 1,
    }));

    if (options.includeNotes === true || options.include_notes === true) {
      const itemsWithNotes = await Promise.all(items.map(async (item) => {
        if (!item.issue_id) {
          return { ...item, notes: [] };
        }
        const notesResult = await listCrashIssueNotes(projectId, report.app_id, item.issue_id);
        return { ...item, notes: notesResult.notes };
      }));
      items.splice(0, items.length, ...itemsWithNotes);
    }

    const result = {
      status: 'ok',
      project_id: projectId,
      app_id: report.app_id,
      report_id: report.report_id,
      display_name: report.display_name,
      usage: report.usage,
      limit,
      query: {
        days: days ?? null,
        start_time: queryOptions.startTime || null,
        end_time: queryOptions.endTime || null,
        error_types: Array.isArray(options.errorTypes) ? options.errorTypes : [],
        states: Array.isArray(options.states) ? options.states : [],
        signals: Array.isArray(options.signals) ? options.signals : [],
      },
      count: items.length,
      next_page_token: report.next_page_token,
      items,
    };

    if (options.spaceId) {
      result.artifacts = writeArtifacts(options.userId, options.spaceId, `top-issues-${report.app_id.replace(/[^a-zA-Z0-9._-]+/g, '_')}`, result);
      result.latest_pointer_path = writeLatestArtifactPointer(options.userId, options.spaceId, 'latest-top-issues.json', {
        saved_at: new Date().toISOString(),
        project_id: projectId,
        app_id: report.app_id,
        report_id: report.report_id,
        query: result.query,
        count: result.count,
        artifacts: result.artifacts,
        items: result.items,
      });
    }

    return result;
  }

  async function getRankedCrashIssueDetails(rank, options = {}) {
    const normalizedRank = normalizePositiveInteger('rank', rank, null);
    if (normalizedRank === null) {
      throw new FirebaseCrashlyticsError('rank is required', {
        code: 'validation_error',
        statusCode: 400,
      });
    }

    const spaceId = normalizeRequiredText('space_id', options.spaceId);
    const userId = options.userId || null;
    const saved = readLatestArtifactPointer(userId, spaceId, 'latest-top-issues.json');
    const items = Array.isArray(saved.items) ? saved.items : [];
    const selected = items[normalizedRank - 1];

    if (!selected?.issue_id) {
      throw new FirebaseCrashlyticsError(`Crash issue rank ${normalizedRank} not found in saved ranking`, {
        code: 'not_found',
        statusCode: 404,
      });
    }

    const issueResult = await getCrashIssue(saved.project_id, saved.app_id, selected.issue_id, {});
    const sampleEventId = String(selected.sample_event || issueResult.issue?.sample_event || '').split('/').pop() || null;
    const sampleEventResult = sampleEventId
      ? await getCrashEvent(saved.project_id, saved.app_id, { eventId: sampleEventId })
      : null;
    const eventsResult = await listCrashEvents(saved.project_id, saved.app_id, {
      issueId: selected.issue_id,
      pageSize: normalizePositiveInteger('page_size', options.pageSize, 10) || 10,
      readMask: options.readMask || null,
    });

    const result = {
      status: 'ok',
      rank: normalizedRank,
      source_ranking: {
        saved_at: saved.saved_at || null,
        query: saved.query || null,
        count: saved.count || items.length,
      },
      selected_issue: selected,
      issue: issueResult.issue,
      sample_event: sampleEventResult ? sampleEventResult.event : null,
      related_events: eventsResult.events,
      related_events_count: eventsResult.count,
    };

    result.artifacts = writeArtifacts(userId, spaceId, `ranked-issue-${normalizedRank}-${selected.issue_id}`, result);
    return result;
  }

  async function getCrashIssueFromUrl(url, options = {}) {
    const parsed = parseCrashlyticsIssueUrl(url);
    const resolvedAppId = await resolveFirebaseAppId(parsed.project_id, parsed.app_id);
    const issueResult = await getCrashIssue(parsed.project_id, resolvedAppId, parsed.issue_id, {});
    const result = {
      status: 'ok',
      source: {
        ...parsed,
        resolved_app_id: resolvedAppId,
      },
      issue: issueResult.issue,
    };

    if (parsed.session_event_key) {
      const eventsResult = await listCrashEvents(parsed.project_id, resolvedAppId, {
        issueId: parsed.issue_id,
        pageSize: normalizePositiveInteger('page_size', options.pageSize, 25),
        readMask: options.readMask || null,
      });
      const matchedEvent = findMatchingEventBySessionEventKey(
        eventsResult.events.map((item) => item.raw),
        parsed.session_event_key,
      );

      result.event_lookup = {
        session_event_key: parsed.session_event_key,
        matched: Boolean(matchedEvent),
        looked_through_events: eventsResult.count,
      };
      result.events = eventsResult.events;
      result.matched_event = matchedEvent ? normalizeEvent(matchedEvent) : null;
    }

    if (options.spaceId) {
      result.artifacts = writeArtifacts(options.userId, options.spaceId, `issue-url-${parsed.issue_id}`, result);
    }

    return result;
  }

  async function createCrashIssueNote(projectId, appId, issueId, body, options = {}) {
    const resolvedAppId = await resolveFirebaseAppId(projectId, appId);
    const parent = buildIssueName(projectId, resolvedAppId, issueId);
    const noteBody = normalizeRequiredText('body', body);
    const note = await requestFirebaseJson(`/${parent}/notes`, {
      method: 'POST',
      body: { body: noteBody },
    });

    const result = {
      status: 'ok',
      project_id: projectId,
      app_id: resolvedAppId,
      issue_id: issueId,
      note: normalizeCrashIssueNote(note),
    };

    if (options.spaceId) {
      result.artifacts = writeArtifacts(options.userId, options.spaceId, `issue-note-${issueId}`, result);
    }

    return result;
  }

  function normalizeCrashIssueNote(note) {
    return {
      name: note.name || null,
      body: note.body || '',
      create_time: note.createTime || null,
    };
  }

  async function listCrashIssueNotes(projectId, appId, issueId, options = {}) {
    const resolvedAppId = await resolveFirebaseAppId(projectId, appId);
    const query = buildFilterQuery({ pageSize: options.pageSize, pageToken: options.pageToken });
    const data = await requestFirebaseJson(`/${buildIssueName(projectId, resolvedAppId, issueId)}/notes${query}`);
    const notes = Array.isArray(data.notes) ? data.notes.map(normalizeCrashIssueNote) : [];

    const result = {
      status: 'ok',
      project_id: projectId,
      app_id: resolvedAppId,
      issue_id: issueId,
      count: notes.length,
      notes,
      next_page_token: data.nextPageToken || null,
    };

    if (options.spaceId) {
      result.artifacts = writeArtifacts(options.userId, options.spaceId, `issue-notes-${issueId}`, result);
    }

    return result;
  }

  return {
    __private: {
      buildAppParent,
      buildEventName,
      buildFilterQuery,
      buildIssueName,
      findMatchingEventBySessionEventKey,
      getAccessToken,
      getConfig,
      getCrashIssuesReport,
      getRankedCrashIssueDetails,
      listTopCrashIssues,
      normalizeEvent,
      findEventByLooseToken,
      normalizeIssueGroup,
      normalizeIssue,
      normalizeMetric,
      parseCrashlyticsIssueUrl,
      readLatestArtifactPointer,
      requestFirebaseManagementJson,
      requestFirebaseJson,
      requestJson,
      requestText,
      resolveFirebaseAppId,
      signJwt,
      writeLatestArtifactPointer,
      writeArtifacts,
    },
    FirebaseCrashlyticsError,
    createCrashIssueNote,
    listCrashIssueNotes,
    getCrashEvent,
    getCrashIssue,
    getCrashIssueFromUrl,
    getRankedCrashIssueDetails,
    listTopCrashIssues,
    listCrashEvents,
  };
}

module.exports = { createCrashlytics };
