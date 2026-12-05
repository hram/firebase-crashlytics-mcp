# Firebase Crashlytics MCP

[Инструкция на русском](README.ru.md)

A standalone stdio MCP server for Firebase Crashlytics issue investigations. It supports ranked reports, Firebase Console links, crash events and developer notes.

## How it compares with the official Firebase MCP

- **Investigate a Console link in one call.** `firebase_get_crash_issue_from_url` opens the issue and uses `sessionEventKey`, when present, to look for the specific event referenced by the link.
- **Follow up on a ranked report.** After asking for the top issues, ask the agent to investigate issue #1. The server uses the saved ranking until a new report replaces it. Responses are saved locally for later review.
- **Check access during setup.** `crashlytics_setup` provides instructions before sign-in. Its optional read check reports whether the configured identity has access without including crash data.
- **Reuse existing meta-agent workflows.** The server preserves the existing tool names for issue, event, ranking and note operations.

The official Firebase MCP covers issues, events, reports and notes. It also supports updating issue status, deleting notes and signing in through the Firebase CLI. Choose it if those features matter more than the investigation workflows above. [Official Crashlytics MCP reference](https://firebase.google.com/docs/crashlytics/ai-assistance-mcp) · [Firebase MCP authentication](https://firebase.google.com/docs/ai-assistance/mcp-server)

## Setup

1. Install Node.js 22+, clone this repository, and run `npm ci`.
2. Find the Firebase project ID and app ID in Firebase Console. Ask for the Firebase Crashlytics Viewer role or equivalent access on the project.
3. Configure the MCP server and start a fresh session. Use a protected service account credential file, or supply a short-lived OAuth access token through `FIREBASE_CRASHLYTICS_TOKEN`.

```json
{
  "mcpServers": {
    "firebase-crashlytics-mcp": {
      "command": "node",
      "args": ["/absolute/path/firebase-crashlytics-mcp/src/mcp.mjs"],
      "env": {
        "FIREBASE_CRASHLYTICS_SERVICE_ACCOUNT_FILE": "/private/firebase-credentials.json",
        "FIREBASE_CRASHLYTICS_PROJECT_ID": "example-project",
        "FIREBASE_CRASHLYTICS_APP_ID": "android:com.example.demo"
      }
    }
  }
}
```

In meta-agent use a custom stdio entry with `id`, `command`, `args` and `env` or `envFrom`.

Call `crashlytics_setup` for the setup checklist. It works without credentials. Pass `check_access: true` to test read access using the configured app or explicit `project_id` and `app_id`. The probe does not return crash data.

| Tool | Purpose |
|---|---|
| `firebase_list_top_crash_issues` | Read and save an issue ranking |
| `firebase_get_ranked_crash_issue_details` | Investigate a position in the last saved ranking |
| `firebase_get_crash_issue_from_url` | Read an issue and match the event referenced by a Firebase Console URL |
| `firebase_get_crash_issue` | Read an issue by ID |
| `firebase_list_crash_events` | List events with filters and pagination |
| `firebase_get_crash_event` | Read one event |
| `firebase_list_crash_issue_notes` | Read developer notes |
| `firebase_create_crash_issue_note` | Publish a developer note with explicit confirmation |

Use `FIREBASE_CRASHLYTICS_ALLOW_WRITE=true` to enable notes. The tool also requires `confirmed: true` and an identity with permission to create notes.

The server stores rankings and query responses locally. Set `FIREBASE_CRASHLYTICS_STATE_DIR` to a private, dedicated directory. By default it uses `firebase-crashlytics-mcp` under `XDG_STATE_HOME` or `~/.local/state`. Separate state directories keep saved rankings and crash data isolated. Crash responses may contain user data.

`GOOGLE_APPLICATION_CREDENTIALS` can point to the service account file. `FIREBASE_CRASHLYTICS_REQUEST_TIMEOUT_MS` defaults to 30000 per HTTP request. Run `npm test` to test the client without live credentials.
