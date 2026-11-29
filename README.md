# New Hire Onboarding Agent

A local People Ops workspace for coordinating onboarding across a team. It includes 100 fictional teammates, a searchable directory, a duplicate-aware “Add teammate” form, persistent checklists, and a tool-using AI copilot.

## Run the dashboard

Requires Node.js 20 or later.

```powershell
npm start
```

Open [http://127.0.0.1:4174](http://127.0.0.1:4174).

## Enable OpenAI

Set `OPENAI_API_KEY`, `OPENAI_MODEL`, and `PORT` in the root `.env`. The local server reads the key and passes it only to the agent process; the browser never receives it. `.env` is ignored by Git.

The assistant looks up people and checklists, answers onboarding questions, creates and assigns tasks, and searches and assigns courses from the company learning library. Teammates and course tasks are saved to `data/new-hires.json`; the editable sample course catalog is `data/learning-courses.json`. Activity and local trace spans are saved under `data/` and grouped by browser session. Add courses from the Learning section; the copilot can then assign them to an individual or a clearly named group.

## UiPath Cloud traces

Local `uip codedagent run` executions write local JSONL traces. UiPath Cloud traces are sent when the agent runs as an Orchestrator job; a local run does not upload spans. Cloud runs use UiPath LLM Gateway when the runtime has UiPath authentication and no `OPENAI_API_KEY`, so the local key does not need to be copied to UiPath. To switch the app to Cloud jobs:

1. Publish the project to the personal workspace with `uip codedagent deploy --my-workspace`.
2. For trace visibility without recording prompts or model responses, set these process environment variables on the published agent process:

   ```text
   OPENINFERENCE_HIDE_INPUTS=true
   OPENINFERENCE_HIDE_OUTPUTS=true
   UIPATH_TRACING_ENABLED=true
   ```

3. Add `UIPATH_CLOUD_AGENT=agent` to the root `.env` and restart the dashboard.

The Cloud path sends a compact snapshot of the current directory and course catalog with each chat job, then applies confirmed task changes back to the local directory. Each conversation keeps its session ID in the URL (`?sessionId=...`) so the activity panel and span flow can be reopened for review. With the process variables above enabled, trace tool names and session IDs remain available while model inputs and outputs are hidden. The assistant response includes the Cloud job and trace IDs when Cloud mode is enabled.

## Sample data and boundaries

All included teammate data is fictional. The agent does not contact employees or change external HR systems. Review any communication draft before sharing it. For real employee records, use your organization’s approved access and retention settings before enabling Cloud jobs.
