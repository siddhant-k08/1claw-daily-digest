# 1Claw Daily Digest

A GitHub Actions + Node.js 20+ (ESM) reference repository demonstrating how to run a daily AI news digest without storing long-lived third-party API keys in GitHub repository settings.

Instead of saving `NEWS_API_KEY` and `GEMINI_API_KEY` inside GitHub Secrets, the workflow stores only a single 1Claw agent credential (`ONECLAW_AGENT_API_KEY`) and fetches `api-keys/news` and `api-keys/gemini` from 1Claw at runtime with strict path-scoped policies, automatic log masking, and a second `leak-check` job that proves zero plaintext secrets appear in logs or committed outputs.

---

## What It Demonstrates

1. **Runtime Secret Injection via `1clawAI/1claw-action@v1`**:
   - `.github/workflows/digest.yml` runs on a daily cron (`0 8 * * *`) and `workflow_dispatch`.
   - Fetches `api-keys/news` and `api-keys/gemini` from 1Claw as masked environment variables (`NEWS_API_KEY`, `GEMINI_API_KEY`).
2. **Structured AI Summarization (`digest.mjs`)**:
   - Fetches the top 10 headlines on a configurable topic (default: `AI security`) from a free news API (`gnews` by default, with `newsapi` and `newsdata` options).
   - Calls Gemini (`gemini-3.1-flash-lite`) with `responseMimeType: "application/json"` to return `{ headline, three_bullets, why_it_matters }`.
   - Retries Gemini requests **only** on HTTP `500` or `503` (never on `429`).
   - Writes a formatted Markdown briefing to `$GITHUB_STEP_SUMMARY` and commits `digests/YYYY-MM-DD.md` back to the repository.
   - Supports local execution via `.env` containing only `ONECLAW_API_KEY`, `ONECLAW_AGENT_ID`, and `VAULT_ID` (plus non-secret config), caching the JWT and secrets in memory and printing the 1Claw API request counter at exit.
3. **Automated Leak Verification (`leak-check` job)**:
   - Runs after `digest`, downloads the `digest` job's GitHub Actions log and output files (`digest-run.log` and `digests/*.md`), and fails the workflow if any secret value appears unmasked.
4. **Deny-by-Default Policy Proof (`unauthorized.yml`)**:
   - `.github/workflows/unauthorized.yml` intentionally requests `api-keys/prod-db`, a path omitted from the agent's policy, and fails with an explicit 1Claw access denial in the workflow log.

---

## Secrets Stored in GitHub Settings vs. Fetched from 1Claw at Runtime

| Dimension | Secrets Stored in GitHub Settings | Fetched from 1Claw at Runtime |
| :--- | :--- | :--- |
| **Credential sprawl** | Every API key (`NEWS_API_KEY`, `GEMINI_API_KEY`, DB creds) lives permanently in GitHub repo/org settings | Only one agent key (`ONECLAW_AGENT_API_KEY`) is stored in GitHub; all downstream keys stay in 1Claw's HSM-backed vault |
| **Blast radius & scoping** | Any workflow in the repo/environment can read every secret assigned to that scope | Deny-by-default path policies grant read access strictly to `api-keys/news` and `api-keys/gemini` |
| **Token lifetime** | Long-lived static API keys remain active in CI until manually rotated | `1clawAI/1claw-action@v1` exchanges `ocv_...` for a short-TTL JWT per workflow run |
| **Rotation** | Must update secrets across every GitHub repo/environment manually | Rotate the key once in 1Claw (with version history); every repo picks up the new version on next run |
| **Instant revocation** | Must delete or overwrite individual GitHub secrets per repo | Revoke the agent policy or deactivate the agent in 1Claw to cut off access immediately |
| **Audit trail** | Basic GitHub Actions audit log shows workflow trigger, not per-secret reads | Every secret fetch and policy denial is recorded in 1Claw's tamper-evident audit log |
| **Least-privilege proof** | Hard to prove a workflow cannot read an unrelated key in the same repo | `unauthorized.yml` proves `api-keys/prod-db` is blocked at the vault boundary |

---

## Architecture Diagram

```mermaid
flowchart LR
    Cron["Daily Cron / workflow_dispatch"] --> Job1["Job 1: digest"]
    Job1 --> Action["1clawAI/1claw-action@v1"]
    Action -- "POST /v1/auth/agent-token (api-key)" --> ClawAuth["1Claw Auth"]
    ClawAuth -- "Short-TTL JWT" --> Action
    Action -- "GET api-keys/news, api-keys/gemini" --> ClawVault["1Claw HSM Vault + Policy Engine"]
    ClawVault -- "Masked Env Vars (::add-mask::)" --> Digest["node digest.mjs"]
    Digest -- "Top 10 Headlines" --> NewsAPI["Free News API (GNews)"]
    Digest -- "JSON Summary (gemini-3.1-flash-lite)" --> Gemini["Gemini API"]
    Digest --> Summary["$GITHUB_STEP_SUMMARY"]
    Digest --> RepoFile["digests/YYYY-MM-DD.md"]
    Job1 --> Job2["Job 2: leak-check"]
    Job2 -- "Scan job log + artifact + digests/*.md" --> Verdict["Pass if 0 plaintext secrets found"]
    ManualUnauth["workflow_dispatch: unauthorized.yml"] --> ActionDenied["1clawAI/1claw-action@v1"]
    ActionDenied -- "GET api-keys/prod-db" --> ClawVault
    ClawVault -- "403 Policy Denied" --> FailLog["Workflow fails with denial in log"]
```

---

## Required 1Claw Policy

1Claw enforces a strict **deny-by-default** model. Your CI/local agent can read **only** `api-keys/news` and `api-keys/gemini` and nothing else (including `api-keys/prod-db`).

### Secrets to Create in Your 1Claw Vault

Create these secrets inside your vault (for example via the 1Claw Dashboard under **Vaults & secrets**, or the Human API):

1. `api-keys/news`: your free news API key (GNews by default, from [gnews.io](https://gnews.io))
2. `api-keys/gemini`: your Google AI Studio Gemini API key
3. `api-keys/prod-db`: a dummy secret (e.g. `postgres://demo-only-never-allow`) used solely so `unauthorized.yml` has a real non-permitted path to attempt

### Grants (Policies) to Attach to the Agent

Create **two** read-only policies for your agent on that vault (do **not** grant `api-keys/*` or `api-keys/prod-db`):

```json
[
  {
    "principal_type": "agent",
    "principal_id": "<YOUR_AGENT_UUID>",
    "secret_path_pattern": "api-keys/news",
    "permissions": ["read"]
  },
  {
    "principal_type": "agent",
    "principal_id": "<YOUR_AGENT_UUID>",
    "secret_path_pattern": "api-keys/gemini",
    "permissions": ["read"]
  }
]
```

In the 1Claw Dashboard (**Agents & policies**):
1. Register a new agent (or use an existing free-tier agent) and copy its **Agent ID** and **Agent API Key** (`ocv_...`).
2. Add Grant 1: path pattern `api-keys/news`, permission `read`.
3. Add Grant 2: path pattern `api-keys/gemini`, permission `read`.
4. Verify `api-keys/prod-db` is **not** covered by any grant.

[SCREENSHOT: 1Claw Dashboard showing the agent with exactly two read grants for api-keys/news and api-keys/gemini]

---

## Setup Steps

### 1. Clone and Check Prerequisites

- **Node.js 20+** (uses built-in `fetch`, `node:test`, and ESM `.mjs` with zero external npm dependencies)
- A free **1Claw** account, 1 vault, and 1 agent
- A free **GNews** API key (or `newsapi` / `newsdata`)
- A **Google Gemini** API key (using `gemini-3.1-flash-lite`)

```bash
git clone https://github.com/<your-username>/1claw-daily-digest.git
cd 1claw-daily-digest
node -v
```

### 2. Configure Local `.env` (for Local Testing)

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Fill in only your 1Claw credentials and non-secret configuration:

```env
ONECLAW_API_KEY=ocv_your_agent_key_here
ONECLAW_AGENT_ID=your-agent-uuid-here
VAULT_ID=your-vault-uuid-here

ONECLAW_API_BASE=https://api.1claw.co
DIGEST_TOPIC=AI security
NEWS_API_PROVIDER=gnews
DRY_RUN=false
```

> **Free-tier quota note:** 1Claw's free tier has strict monthly request limits (100 API calls/month in the published Free tier spec; keep runs lean). `digest.mjs` caches both the short-lived JWT and fetched secrets in memory, refuses to re-poll auth faster than 60s, and prints the total 1Claw request count at exit. Each local run makes **3** 1Claw API calls (`1` token exchange + `2` secret reads).

Run locally:

```bash
# Preview without writing digests/YYYY-MM-DD.md
DRY_RUN=true node digest.mjs

# Full local run (writes digests/YYYY-MM-DD.md)
node digest.mjs
```

[SCREENSHOT: Terminal output showing the red "1" and white "Claw" ASCII banner, masked logs, and the 1Claw API request counter at exit]

Run the unit test suite:

```bash
npm test
```

### 3. Configure GitHub Repository Secrets

In your GitHub repository, open **Settings > Secrets and variables > Actions**:

1. Under **Repository secrets**, add:
   - `ONECLAW_AGENT_API_KEY`: your 1Claw agent key (`ocv_...`)
   - `ONECLAW_VAULT_ID`: your 1Claw vault UUID (or vault name; you may place `ONECLAW_VAULT_ID` under **Variables** instead if you prefer, as the workflows check `secrets.ONECLAW_VAULT_ID || vars.ONECLAW_VAULT_ID`)

Do **not** add `NEWS_API_KEY` or `GEMINI_API_KEY` to GitHub Secrets.

[SCREENSHOT: GitHub Repository Secrets page showing only ONECLAW_AGENT_API_KEY and ONECLAW_VAULT_ID configured]

### 4. Run the GitHub Actions Workflows

1. Open the **Actions** tab in GitHub.
2. Select **Daily AI Digest** and click **Run workflow** (optionally override `topic`).
3. Verify:
   - Job `digest` fetches masked secrets via `1clawAI/1claw-action@v1`, runs `digest.mjs`, publishes `$GITHUB_STEP_SUMMARY`, and commits `digests/YYYY-MM-DD.md`.
   - Job `leak-check` inspects both the `digest` runner log and repo output files and passes with zero secret exposures.
4. Select **Unauthorized Access Policy Check** (`unauthorized.yml`) and click **Run workflow**.
5. Verify it fails at the `1clawAI/1claw-action@v1` step with a 1Claw policy denial for `api-keys/prod-db`.

[SCREENSHOT: GitHub Actions summary showing Daily AI Digest passing both digest and leak-check jobs, plus the rendered Step Summary]

[SCREENSHOT: Unauthorized Access Policy Check workflow log showing the 1Claw denial when requesting api-keys/prod-db]

---

## How to Record the Demo

Follow this 2-to-3-minute sequence for a crisp walkthrough video or screen recording:

1. **Scene 1: Show GitHub Secrets & 1Claw Policy (20s)**
   - Show GitHub **Settings > Secrets and variables > Actions**: point out that neither `NEWS_API_KEY` nor `GEMINI_API_KEY` is stored in GitHub; only `ONECLAW_AGENT_API_KEY` (and `ONECLAW_VAULT_ID`) exists.
   - Switch to the 1Claw Dashboard: show the vault containing `api-keys/news`, `api-keys/gemini`, and `api-keys/prod-db`, and show the agent policy allowing `read` **only** on `api-keys/news` and `api-keys/gemini`.
2. **Scene 2: Local CLI Run with Banner & Request Counter (25s)**
   - Run `DRY_RUN=true node digest.mjs` in your terminal.
   - Highlight the red `1` / white `Claw` ASCII banner, `[OK]` status steps, and the `[1Claw Usage] 3 API request(s) made this run` footer.
3. **Scene 3: Trigger `Daily AI Digest` in GitHub Actions (45s)**
   - Trigger `digest.yml` via **Run workflow** (`topic: AI security`).
   - Open the live run showing `digest` and `leak-check` jobs.
   - Show the masked `***` values in the `digest` step logs, the formatted Markdown digest in the workflow **Summary**, the committed `digests/YYYY-MM-DD.md` file, and the green `leak-check` job output.
4. **Scene 4: Trigger `Unauthorized Access Policy Check` (30s)**
   - Trigger `unauthorized.yml` via **Run workflow**.
   - Open the failed step log showing 1Claw rejecting the read for `api-keys/prod-db` because the agent policy denies it by default.
5. **Scene 5: Verify 1Claw Audit Log (15s)**
   - Refresh the 1Claw Dashboard audit log to show the authorized reads (`api-keys/news`, `api-keys/gemini`) and the denied read (`api-keys/prod-db`) recorded with timestamps.
