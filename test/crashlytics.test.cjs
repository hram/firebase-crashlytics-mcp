const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

function createTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'firebase-crashlytics-test-'));
}

function withEnv(overrides, fn) {
  const previous = new Map();

  Object.keys(overrides).forEach((key) => {
    previous.set(key, process.env[key]);
    const value = overrides[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  });

  const result = Promise.resolve().then(fn);
  return result.finally(() => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

function withFreshModules(rootDir, fn) {
  const { createCrashlytics } = require('../src/crashlytics.cjs');
  const firebaseCrashlytics = createCrashlytics({
    artifactDirectory: (_, scope) => path.join(rootDir, scope, 'artifacts', 'firebase-crashlytics'),
  });
  return fn({ firebaseCrashlytics, userId: 'example-user' });
}

function withMockedRequests(handlers, fn) {
  const queue = [...handlers];
  const originalHttpRequest = http.request;
  const originalHttpsRequest = https.request;

  function installMock(client) {
    return function request(options, callback) {
      const req = new EventEmitter();
      req._chunks = [];
      req.setTimeout = (_ms, handler) => {
        req._timeoutHandler = handler;
      };
      req.write = (chunk) => {
        req._chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      };
      req.destroy = (error) => {
        process.nextTick(() => req.emit('error', error));
      };
      req.end = () => {
        const nextHandler = queue.shift();
        if (!nextHandler) {
          throw new Error(`Unexpected ${client} request: ${options.method || 'GET'} ${options.path}`);
        }

        nextHandler({ client, options, callback, req });
      };
      return req;
    };
  }

  http.request = installMock('http');
  https.request = installMock('https');

  const result = Promise.resolve().then(fn);
  return result.finally(() => {
    http.request = originalHttpRequest;
    https.request = originalHttpsRequest;
    assert.equal(queue.length, 0, `Unused mocked requests: ${queue.length}`);
  });
}

function respondJson({ statusCode = 200, headers = {}, body }) {
  return ({ callback }) => {
    const res = new EventEmitter();
    res.statusCode = statusCode;
    res.headers = headers;
    res.setEncoding = () => {};
    callback(res);
    process.nextTick(() => {
      if (body !== undefined) {
        res.emit('data', typeof body === 'string' ? body : JSON.stringify(body));
      }
      res.emit('end');
    });
  };
}

test('getConfig validates auth settings and parses timeout', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {
      await assert.rejects(
        () => withEnv({
          FIREBASE_CRASHLYTICS_TOKEN: undefined,
          FIREBASE_CRASHLYTICS_SERVICE_ACCOUNT_FILE: undefined,
          FIREBASE_CRASHLYTICS_SERVICE_ACCOUNT_JSON: undefined,
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
        }, () => firebaseCrashlytics.__private.getConfig()),
        (error) => error instanceof firebaseCrashlytics.FirebaseCrashlyticsError
          && error.code === 'config_error'
          && /FIREBASE_CRASHLYTICS_TOKEN/.test(error.message),
      );

      const config = await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: 'token-1',
        FIREBASE_CRASHLYTICS_REQUEST_TIMEOUT_MS: '4500',
      }, () => firebaseCrashlytics.__private.getConfig());

      assert.equal(config.token, 'token-1');
      assert.equal(config.requestTimeoutMs, 4500);

      const serviceAccountConfig = await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: undefined,
        FIREBASE_CRASHLYTICS_SERVICE_ACCOUNT_JSON: JSON.stringify({
          client_email: 'svc@example.iam.gserviceaccount.com',
          private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
        }),
      }, () => firebaseCrashlytics.__private.getConfig());

      assert.equal(serviceAccountConfig.serviceAccount.client_email, 'svc@example.iam.gserviceaccount.com');
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('parseCrashlyticsIssueUrl extracts ids and sessionEventKey from console link', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {
      const parsed = firebaseCrashlytics.__private.parseCrashlyticsIssueUrl(
        'https://console.firebase.google.com/u/0/project/example-project/crashlytics/app/android:com.example.demo/issues/90ce858e2f4035aa6713824134e55dcb?time=7d&types=crash&sessionEventKey=AAA_BBB',
      );

      assert.equal(parsed.project_id, 'example-project');
      assert.equal(parsed.app_id, 'android:com.example.demo');
      assert.equal(parsed.issue_id, '90ce858e2f4035aa6713824134e55dcb');
      assert.equal(parsed.time, '7d');
      assert.equal(parsed.types, 'crash');
      assert.equal(parsed.session_event_key, 'AAA_BBB');
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('buildEventName canonicalizes full Firebase event resource names to requested app parent', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {
      const name = firebaseCrashlytics.__private.buildEventName(
        'example-project',
        '1:123456789012:android:0123456789abcdef012345',
        'projects/123456789012/apps/1:123456789012:android:0123456789abcdef012345/events/6A60971F038A0001246BCC9FE8E57C8A_2243749991903254162',
      );

      assert.equal(
        name,
        'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/6A60971F038A0001246BCC9FE8E57C8A_2243749991903254162',
      );
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('getCrashIssueFromUrl resolves issue and matches event by sessionEventKey', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {

      await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: 'firebase-token',
      }, async () => {
        await withMockedRequests([
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1beta1\/projects\/example-project\/androidApps$/);
            assert.equal(options.headers.Authorization, 'Bearer firebase-token');
            respondJson({
              body: {
                apps: [
                  {
                    appId: '1:123456789012:android:0123456789abcdef012345',
                    packageName: 'com.example.demo',
                  },
                ],
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/issues\/issue-1$/);
            assert.equal(options.headers.Authorization, 'Bearer firebase-token');
            respondJson({
              body: {
                name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/issues/issue-1',
                id: 'issue-1',
                title: 'IllegalStateException',
                subtitle: 'Adapter position invalid',
                errorType: 'FATAL',
                state: 'OPEN',
                sampleEvent: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-1',
                uri: 'https://console.firebase.google.com/project/example-project/...',
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/events\?/);
            assert.match(options.path, /filter\.issue\.id=issue-1/);
            respondJson({
              body: {
                events: [
                  {
                    name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-1',
                    eventId: 'event-1',
                    sessionId: 'NO_MATCH',
                    issueTitle: 'IllegalStateException',
                    issueSubtitle: 'Adapter position invalid',
                  },
                  {
                    name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-2',
                    eventId: 'event-2',
                    sessionId: 'MATCH_SESSION',
                    issueTitle: 'IllegalStateException',
                    issueSubtitle: 'Adapter position invalid',
                  },
                ],
              },
            })({ callback });
          },
        ], async () => {
          const result = await firebaseCrashlytics.getCrashIssueFromUrl(
            'https://console.firebase.google.com/u/0/project/example-project/crashlytics/app/android:com.example.demo/issues/issue-1?sessionEventKey=MATCH_SESSION_event-2',
            {
              pageSize: 10,
              spaceId: 'mobile',
              userId,
            },
          );

          assert.equal(result.status, 'ok');
          assert.equal(result.issue.id, 'issue-1');
          assert.equal(result.event_lookup.matched, true);
          assert.equal(result.matched_event.event_id, 'event-2');
          assert.equal(fs.existsSync(result.artifacts.response_path), true);
        });
      });
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('getCrashIssueFromUrl resolves console app selector to Firebase app id', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {

      await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: 'firebase-token',
      }, async () => {
        await withMockedRequests([
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1beta1\/projects\/example-project\/androidApps$/);
            assert.equal(options.headers.Authorization, 'Bearer firebase-token');
            respondJson({
              body: {
                apps: [
                  {
                    appId: '1:123456789012:android:0123456789abcdef012345',
                    packageName: 'com.example.demo',
                  },
                ],
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/issues\/issue-1$/);
            respondJson({
              body: {
                name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/issues/issue-1',
                id: 'issue-1',
                title: 'IllegalStateException',
                subtitle: 'Adapter position invalid',
                errorType: 'FATAL',
                state: 'OPEN',
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/events\?/);
            assert.match(options.path, /filter\.issue\.id=issue-1/);
            respondJson({
              body: {
                events: [
                  {
                    name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-2',
                    eventId: 'event-2',
                    sessionId: 'MATCH_SESSION',
                    issueTitle: 'IllegalStateException',
                    issueSubtitle: 'Adapter position invalid',
                  },
                ],
              },
            })({ callback });
          },
        ], async () => {
          const result = await firebaseCrashlytics.getCrashIssueFromUrl(
            'https://console.firebase.google.com/u/0/project/example-project/crashlytics/app/android:com.example.demo/issues/issue-1?sessionEventKey=MATCH_SESSION_event-2',
            {
              pageSize: 10,
              spaceId: 'mobile',
              userId,
            },
          );

          assert.equal(result.status, 'ok');
          assert.equal(result.source.app_id, 'android:com.example.demo');
          assert.equal(result.source.resolved_app_id, '1:123456789012:android:0123456789abcdef012345');
          assert.equal(result.issue.id, 'issue-1');
          assert.equal(result.issue.sample_event_ref.preferred, null);
          assert.equal(result.event_lookup.matched, true);
          assert.equal(result.matched_event.event_id, 'event-2');
        });
      });
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('listTopCrashIssues returns ranked issues and saves latest pointer in space', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {

      await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: 'firebase-token',
      }, async () => {
        await withMockedRequests([
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1beta1\/projects\/example-project\/androidApps$/);
            respondJson({
              body: {
                apps: [
                  {
                    appId: '1:123456789012:android:0123456789abcdef012345',
                    packageName: 'com.example.demo',
                  },
                ],
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/reports\/topIssues\?/);
            assert.match(options.path, /pageSize=2/);
            respondJson({
              body: {
                groups: [
                  {
                    metrics: [{ startTime: '2026-07-16T00:00:00Z', endTime: '2026-07-23T00:00:00Z', eventsCount: '50', impactedUsersCount: '20', sessionsCount: '25' }],
                    issue: {
                      id: 'issue-1',
                      title: 'Crash One',
                      subtitle: 'First crash',
                      errorType: 'FATAL',
                      state: 'OPEN',
                      sampleEvent: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-1',
                      firstSeenVersion: '1.0.0',
                      lastSeenVersion: '1.1.0',
                    },
                  },
                  {
                    metrics: [{ startTime: '2026-07-16T00:00:00Z', endTime: '2026-07-23T00:00:00Z', eventsCount: '10', impactedUsersCount: '5', sessionsCount: '7' }],
                    issue: {
                      id: 'issue-2',
                      title: 'Crash Two',
                      subtitle: 'Second crash',
                      errorType: 'NON_FATAL',
                      state: 'OPEN',
                      sampleEvent: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-2',
                      firstSeenVersion: '1.0.0',
                      lastSeenVersion: '1.1.0',
                    },
                  },
                ],
                name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/reports/topIssues',
                displayName: 'Top Issues',
                usage: 'Counts events by issue',
                nextPageToken: 'next-1',
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/issues\/issue-1\/notes$/);
            respondJson({ body: { notes: [{ name: 'note-1', body: 'TBLT-1', createTime: '2026-07-23T00:00:00Z' }] } })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/issues\/issue-2\/notes$/);
            respondJson({ body: { notes: [] } })({ callback });
          },
        ], async () => {
          const result = await firebaseCrashlytics.listTopCrashIssues('example-project', 'android:com.example.demo', {
            limit: 2,
            days: 7,
            includeNotes: true,
            spaceId: 'mobile',
            userId,
          });

          assert.equal(result.status, 'ok');
          assert.equal(result.items.length, 2);
          assert.equal(result.items[0].rank, 1);
          assert.equal(result.items[0].issue_id, 'issue-1');
          assert.equal(result.items[0].events_count, 50);
          assert.deepEqual(result.items[0].notes, [{
            name: 'note-1',
            body: 'TBLT-1',
            create_time: '2026-07-23T00:00:00Z',
          }]);
          assert.deepEqual(result.items[1].notes, []);
          assert.equal(fs.existsSync(result.artifacts.response_path), true);
          assert.equal(fs.existsSync(result.latest_pointer_path), true);

          const pointer = firebaseCrashlytics.__private.readLatestArtifactPointer(userId, 'mobile', 'latest-top-issues.json');
          assert.equal(pointer.items[0].issue_id, 'issue-1');
          assert.equal(pointer.items[1].rank, 2);
        });
      });
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('getRankedCrashIssueDetails resolves saved rank into issue, sample event and related events', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {

      firebaseCrashlytics.__private.writeLatestArtifactPointer(userId, 'mobile', 'latest-top-issues.json', {
        saved_at: '2026-07-23T10:00:00.000Z',
        project_id: 'example-project',
        app_id: '1:123456789012:android:0123456789abcdef012345',
        query: { days: 7 },
        count: 2,
        items: [
          {
            rank: 1,
            issue_id: 'issue-1',
            sample_event: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-1',
          },
        ],
      });

      await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: 'firebase-token',
      }, async () => {
        await withMockedRequests([
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/issues\/issue-1$/);
            respondJson({
              body: {
                id: 'issue-1',
                title: 'Crash One',
                subtitle: 'First crash',
                errorType: 'FATAL',
                state: 'OPEN',
                sampleEvent: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-1',
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/events:batchGet\?/);
            assert.match(options.path, /names=projects%2Fexample-project%2Fapps%2F1%3A123456789012%3Aandroid%3A0123456789abcdef012345%2Fevents%2Fevent-1/);
            respondJson({
              body: {
                events: [
                  {
                    name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-1',
                    eventId: 'event-1',
                    issueTitle: 'Crash One',
                  },
                ],
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/events\?/);
            assert.match(options.path, /filter\.issue\.id=issue-1/);
            respondJson({
              body: {
                events: [
                  { name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-1', eventId: 'event-1' },
                  { name: 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-2', eventId: 'event-2' },
                ],
              },
            })({ callback });
          },
        ], async () => {
          const result = await firebaseCrashlytics.getRankedCrashIssueDetails(1, {
            spaceId: 'mobile',
            userId,
            pageSize: 2,
          });

          assert.equal(result.status, 'ok');
          assert.equal(result.rank, 1);
          assert.equal(result.issue.id, 'issue-1');
          assert.equal(result.sample_event.event_id, 'event-1');
          assert.equal(result.sample_event.event_ref.preferred, 'projects/example-project/apps/1:123456789012:android:0123456789abcdef012345/events/event-1');
          assert.equal(result.related_events.length, 2);
          assert.equal(fs.existsSync(result.artifacts.response_path), true);
        });
      });
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('getCrashEvent falls back from numeric suffix to recent events lookup', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {

      await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: 'firebase-token',
      }, async () => {
        await withMockedRequests([
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/events:batchGet\?/);
            assert.match(options.path, /events%2F2243749991903254162/);
            respondJson({
              statusCode: 400,
              body: {
                error: {
                  code: 400,
                  message: 'Request contains an invalid argument.',
                  status: 'INVALID_ARGUMENT',
                },
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/events\?/);
            assert.match(options.path, /pageSize=100/);
            respondJson({
              body: {
                events: [
                  {
                    name: 'projects/123456789012/apps/1:123456789012:android:0123456789abcdef012345/events/6A60971F038A0001246BCC9FE8E57C8A_2243749991903254162',
                    eventId: '6A60971F038A0001246BCC9FE8E57C8A_2243749991903254162',
                    issueTitle: 'Crash title',
                  },
                ],
              },
            })({ callback });
          },
        ], async () => {
          const result = await firebaseCrashlytics.getCrashEvent(
            'example-project',
            '1:123456789012:android:0123456789abcdef012345',
            {
              eventId: '2243749991903254162',
              spaceId: 'mobile',
              userId,
            },
          );

          assert.equal(result.status, 'ok');
          assert.equal(result.lookup.resolved_by, 'numeric_suffix_lookup');
          assert.equal(result.lookup.input.normalized_tail, '2243749991903254162');
          assert.equal(result.event.event_id, '6A60971F038A0001246BCC9FE8E57C8A_2243749991903254162');
          assert.equal(
            result.event.event_ref.preferred,
            'projects/123456789012/apps/1:123456789012:android:0123456789abcdef012345/events/6A60971F038A0001246BCC9FE8E57C8A_2243749991903254162',
          );
          assert.equal(result.event.event_ref.event_id_numeric_suffix, '2243749991903254162');
        });
      });
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('createCrashIssueNote resolves console app selector before posting the note', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {
      await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: 'firebase-token',
      }, async () => {
        await withMockedRequests([
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1beta1\/projects\/example-project\/androidApps$/);
            respondJson({
              body: {
                apps: [{ appId: '1:123456789012:android:0123456789abcdef012345', packageName: 'com.example.demo' }],
              },
            })({ callback });
          },
          ({ options, callback, req }) => {
            assert.equal(options.method, 'POST');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/issues\/issue-1\/notes$/);
            assert.deepEqual(JSON.parse(req._chunks.join('')), { body: 'TBLT-1234' });
            respondJson({
              body: { name: '.../notes/note-1', body: 'TBLT-1234', createTime: '2026-07-01T00:00:00Z' },
            })({ callback });
          },
        ], async () => {
          const result = await firebaseCrashlytics.createCrashIssueNote(
            'example-project',
            'android:com.example.demo',
            'issue-1',
            'TBLT-1234',
          );

          assert.equal(result.status, 'ok');
          assert.equal(result.app_id, '1:123456789012:android:0123456789abcdef012345');
          assert.equal(result.note.body, 'TBLT-1234');
          assert.equal(result.note.create_time, '2026-07-01T00:00:00Z');
        });
      });
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('listCrashIssueNotes resolves console app selector and normalizes notes', async () => {
  const rootDir = createTempRoot();

  try {
    await withFreshModules(rootDir, async ({ firebaseCrashlytics, userId }) => {

      await withEnv({
        FIREBASE_CRASHLYTICS_TOKEN: 'firebase-token',
      }, async () => {
        await withMockedRequests([
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1beta1\/projects\/example-project\/androidApps$/);
            respondJson({
              body: {
                apps: [{ appId: '1:123456789012:android:0123456789abcdef012345', packageName: 'com.example.demo' }],
              },
            })({ callback });
          },
          ({ options, callback }) => {
            assert.equal(options.method, 'GET');
            assert.match(options.path, /\/v1alpha\/projects\/example-project\/apps\/1:123456789012:android:0123456789abcdef012345\/issues\/issue-1\/notes\?pageSize=5$/);
            respondJson({
              body: {
                notes: [{ name: '.../notes/note-1', body: 'TBLT-1234 — known, tracked', createTime: '2026-07-01T00:00:00Z' }],
              },
            })({ callback });
          },
        ], async () => {
          const result = await firebaseCrashlytics.listCrashIssueNotes(
            'example-project',
            'android:com.example.demo',
            'issue-1',
            { pageSize: 5, spaceId: 'mobile', userId },
          );

          assert.equal(result.status, 'ok');
          assert.equal(result.count, 1);
          assert.equal(result.notes[0].body, 'TBLT-1234 — known, tracked');
          assert.equal(fs.existsSync(result.artifacts.response_path), true);
        });
      });
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
