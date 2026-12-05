#!/usr/bin/env node
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import crashlyticsModule from './crashlytics.cjs';

const stateDir = resolve(process.env.FIREBASE_CRASHLYTICS_STATE_DIR ||
  resolve(process.env.XDG_STATE_HOME || resolve(homedir(), '.local', 'state'), 'firebase-crashlytics-mcp'));
const allowNotes = process.env.FIREBASE_CRASHLYTICS_ALLOW_WRITE === 'true';
const configuredProject = process.env.FIREBASE_CRASHLYTICS_PROJECT_ID?.trim() || null;
const configuredApp = process.env.FIREBASE_CRASHLYTICS_APP_ID?.trim() || null;
const api = crashlyticsModule.createCrashlytics({ artifactDirectory: () => stateDir });
const server = new McpServer(
  { name: 'firebase-crashlytics-mcp', version: '0.1.0' },
  { instructions: 'Use crashlytics_setup when configuring or troubleshooting access. Issue notes require user confirmation and separate write access.' },
);

const text = z.string().trim().min(1);
const optionalText = text.optional();
const positiveInt = z.number().int().positive().optional();
const list = z.array(text).optional();
const app = {
  project_id: text.describe('Firebase project ID'),
  app_id: text.describe('Firebase app ID or console selector, e.g. android:com.example.demo'),
};
const issue = { ...app, issue_id: text };
const paging = { page_size: positiveInt, page_token: optionalText };
const times = { start_time: optionalText, end_time: optionalText };
const reportFilters = { ...times, error_types: list, states: list, signals: list };
const detail = { page_size: positiveInt, read_mask: optionalText };

function options(input) {
  const mapped = Object.fromEntries(Object.entries(input).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), value,
  ]));
  return { ...mapped, spaceId: 'local' };
}

function result(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

function register(name, description, inputSchema, handler, writes = false) {
  server.registerTool(name, {
    description, inputSchema,
    annotations: { readOnlyHint: !writes, openWorldHint: true },
  }, async (input) => {
    try {
      return result(await handler(input, options(input)));
    } catch (error) {
      const code = error.code || 'operation_failed';
      return { isError: true, content: [{ type: 'text', text: `${code}: ${error.message}` }] };
    }
  });
}

register('crashlytics_setup',
  'Помогает настроить Crashlytics MCP без авторизации. При check_access=true выполняет пробный запрос на чтение к выбранному Firebase-приложению.',
  { project_id: optionalText, app_id: optionalText, check_access: z.boolean().optional() },
  async ({ project_id: project, app_id: appId, check_access: checkAccess }) => {
    const guidance = {
      project_id: project ?? configuredProject,
      app_id: appId ?? configuredApp,
      state_directory: stateDir,
      write_enabled: allowNotes,
      steps: [
        'В Firebase Console откройте настройки проекта и найдите Project ID и App ID. Для Android также подойдёт селектор вида android:com.example.demo.',
        'Для чтения запросите Firebase Crashlytics Viewer или эквивалентные права на нужный проект. Для разрешения имён приложений может также потребоваться доступ к их метаданным.',
        'Для запуска под сервисной учётной записью задайте FIREBASE_CRASHLYTICS_SERVICE_ACCOUNT_FILE или GOOGLE_APPLICATION_CREDENTIALS. Альтернатива — короткоживущий OAuth access token в FIREBASE_CRASHLYTICS_TOKEN. Храните эти данные в защищённом окружении процесса.',
        'При желании задайте FIREBASE_CRASHLYTICS_PROJECT_ID и FIREBASE_CRASHLYTICS_APP_ID для диагностики и откройте новую MCP-сессию.',
        'Вызовите crashlytics_setup с check_access=true и обоими ID либо укажите их в настройках. Проверка запрашивает сводку по сбоям и возвращает только статус доступа.',
      ],
      troubleshooting: [
        'При ошибке конфигурации проверьте, что процесс MCP получил переменную авторизации и может прочитать файл.',
        'При 401 проверьте срок действия OAuth-токена. При 403 проверьте IAM и доступность API в нужном проекте.',
        'При 404 сверяйте ID с настройками приложения. После установки подключитесь в новой сессии, чтобы появились инструменты.',
      ],
    };
    try {
      const config = api.__private.getConfig();
      const credentials = config.serviceAccount;
      guidance.credentials = config.token ? 'oauth_token'
        : credentials?.client_email && credentials?.private_key ? 'service_account' : 'incomplete_service_account';
    } catch {
      guidance.credentials = 'missing_or_invalid';
    }
    if (checkAccess) {
      const target = project || appId ? [project, appId] : [configuredProject, configuredApp];
      if (!target[0] || !target[1]) {
        guidance.access = { status: 'invalid_target', message: 'Укажите одновременно project_id и app_id.' };
      } else {
        try {
          await api.listTopCrashIssues(...target, { limit: 1, days: 7 });
          guidance.access = { status: 'ok' };
        } catch (error) {
          guidance.access = { status: 'error', code: error.code || 'operation_failed' };
        }
      }
    }
    return guidance;
  });

register('firebase_list_top_crash_issues',
  'Rank frequent Crashlytics issues for an app and save the ranking for follow-up by rank.',
  { ...app, ...reportFilters, limit: positiveInt, days: positiveInt, page_token: optionalText, include_notes: z.boolean().optional() },
  ({ project_id, app_id }, opts) => api.listTopCrashIssues(project_id, app_id, opts));

register('firebase_get_ranked_crash_issue_details',
  'Investigate an issue by its position (starting at 1) in the last locally saved ranking.',
  { ...detail, rank: z.number().int().positive() },
  ({ rank }, opts) => api.getRankedCrashIssueDetails(rank, opts));

register('firebase_get_crash_issue_from_url',
  'Read an issue from its Firebase Console URL, including a matching session event when available.',
  { ...detail, url: text },
  ({ url }, opts) => api.getCrashIssueFromUrl(url, opts));

register('firebase_get_crash_issue', 'Read a Crashlytics issue by ID.', issue,
  ({ project_id, app_id, issue_id }, opts) => api.getCrashIssue(project_id, app_id, issue_id, opts));

register('firebase_list_crash_events',
  'List Crashlytics events with optional filters and pagination.',
  {
    ...app, ...reportFilters, ...paging,
    issue_id: optionalText, issue_variant_id: optionalText, issue_content: optionalText,
    version_display_names: list, device_display_names: list, device_form_factors: list,
    operating_system_display_names: list, browser_display_names: list, read_mask: optionalText,
  },
  ({ project_id, app_id }, opts) => api.listCrashEvents(project_id, app_id, opts));

register('firebase_get_crash_event', 'Read a Crashlytics event by ID or full resource name.',
  { ...app, event_id: optionalText, event_name: optionalText, read_mask: optionalText },
  ({ project_id, app_id }, opts) => api.getCrashEvent(project_id, app_id, opts));

register('firebase_list_crash_issue_notes', 'Read developer notes for a Crashlytics issue.',
  { ...issue, ...paging },
  ({ project_id, app_id, issue_id }, opts) => api.listCrashIssueNotes(project_id, app_id, issue_id, opts));

register('firebase_create_crash_issue_note',
  'Publish a developer note in Firebase. Requires explicit user confirmation and enabled writes.',
  { ...issue, body: text, confirmed: z.literal(true) },
  ({ project_id, app_id, issue_id, body }, opts) => {
    if (!allowNotes) throw new Error('Writing notes is disabled. See crashlytics_setup.');
    return api.createCrashIssueNote(project_id, app_id, issue_id, body, opts);
  }, true);

await server.connect(new StdioServerTransport());
