import http from 'node:http';
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataPath = path.join(root, 'data', 'new-hires.json');
const coursesPath = path.join(root, 'data', 'learning-courses.json');
const activityPath = path.join(root, 'data', 'agent-activity.jsonl');
const agentDir = path.join(root, 'onboarding-agent');
const agentVenv = path.join(agentDir, '.venv');

async function readLocalEnv() {
  const values = {};
  const envPath = path.join(root, '.env');
  if (!existsSync(envPath)) return values;
  const envText = await readFile(envPath, 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

async function runtimeConfig() {
  const local = await readLocalEnv();
  return {
    apiKey: process.env.OPENAI_API_KEY || local.OPENAI_API_KEY || '',
    model: process.env.OPENAI_MODEL || local.OPENAI_MODEL || 'gpt-6.2-astra',
    port: Number(process.env.PORT || local.PORT || 4174),
    uipCli: process.env.UIPATH_CLI || path.join(process.env.APPDATA || '', 'npm', 'uip.cmd'),
    cloudAgent: process.env.UIPATH_CLOUD_AGENT || local.UIPATH_CLOUD_AGENT || ''
  };
}

const initialConfig = await runtimeConfig();
const port = initialConfig.port;

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 40_000) throw new Error('Request is too large.');
  }
  return raw ? JSON.parse(raw) : {};
}

async function loadDirectory() {
  return JSON.parse(await readFile(dataPath, 'utf8'));
}

async function loadCourses() {
  return JSON.parse(await readFile(coursesPath, 'utf8'));
}

async function saveDirectory(data) {
  const temporary = `${dataPath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await writeFile(dataPath, await readFile(temporary));
  await unlink(temporary);
}

function currentReadiness(person) {
  const tasks = person?.tasks || [];
  const done = tasks.filter((task) => task.status === 'done').length;
  return { done, total: tasks.length, percent: tasks.length ? Math.round((done / tasks.length) * 100) : 0 };
}

function personSummary(person) {
  return {
    id: person.id,
    name: person.name,
    role: person.role,
    department: person.department,
    startDate: person.startDate,
    location: person.location,
    manager: person.manager,
    buddy: person.buddy,
    readiness: currentReadiness(person)
  };
}

async function stateFor(personId) {
  const data = await loadDirectory();
  const people = data.employees || [];
  const employee = people.find((person) => person.id === personId) || people[0];
  const config = await runtimeConfig();
  return {
    employee,
    tasks: employee?.tasks || [],
    learningCourses: await loadCourses(),
    readiness: currentReadiness(employee),
    people: people.map(personSummary),
    peopleCount: people.length,
    aiEnabled: Boolean((config.apiKey && config.apiKey !== 'your_api_key_here') || config.cloudAgent === 'agent'),
    model: config.cloudAgent === 'agent' ? 'GPT-4.1 via UiPath LLM Gateway' : config.model,
    agentMode: config.cloudAgent === 'agent' ? 'uipath-cloud' : config.apiKey ? 'uipath-local' : 'demo'
  };
}

async function appendActivity(event) {
  const line = {
    timestamp: new Date().toISOString(),
    sessionId: event.sessionId || 'workspace',
    event: event.event,
    personId: event.personId || '',
    count: event.count ?? 1,
    traceId: event.traceId || '',
    jobKey: event.jobKey || '',
    spanNames: Array.isArray(event.spanNames) ? event.spanNames.slice(0, 30) : []
  };
  await mkdir(path.dirname(activityPath), { recursive: true });
  await writeFile(activityPath, `${JSON.stringify(line)}\n`, { encoding: 'utf8', flag: 'a' });
  return line;
}

function extractAnswer(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (typeof value.result === 'string') return value.result;
  if (value.result && typeof value.result === 'object') return extractAnswer(value.result);
  if (typeof value.answer === 'string') return value.answer;
  if (typeof value.output_text === 'string') return value.output_text;
  if (value.output) return extractAnswer(value.output);
  if (value.final_output) return extractAnswer(value.final_output);
  return '';
}

function parseTraceFile(contents) {
  const spans = contents.split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const ids = spans.map((span) => span.trace_id || span.traceId || span.context?.trace_id || span.context?.traceId).filter(Boolean);
  const spanNames = [...new Set(spans.map((span) => span.name || span.Name || span.attributes?.['tool.name']).filter((name) => typeof name === 'string' && name))];
  return { spanCount: spans.length, traceId: ids[0] || '', spanNames };
}

async function runUiPathAgent({ sessionId, personId, message, history, config }) {
  const runId = randomUUID();
  const runDir = path.join(root, 'data', 'agent-runs');
  const traceDir = path.join(root, 'data', 'agent-traces');
  const inputPath = path.join(runDir, `${runId}.input.json`);
  const outputPath = path.join(runDir, `${runId}.output.json`);
  const tracePath = path.join(traceDir, `${sessionId}-${runId}.jsonl`);
  await mkdir(runDir, { recursive: true });
  await mkdir(traceDir, { recursive: true });

  const conversation = (Array.isArray(history) ? history : [])
    .filter((item) => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string')
    .slice(-12)
    .map((item) => ({ role: item.role, content: item.content }));
  conversation.push({ role: 'user', content: message });
  await writeFile(inputPath, JSON.stringify({
    messages: conversation,
    session_id: sessionId,
    selected_person_id: personId,
    learning_courses_json: JSON.stringify(await loadCourses())
  }), 'utf8');
  await appendActivity({ sessionId, event: 'uipath_agent_run_started', personId });

  const env = {
    ...process.env,
    OPENAI_API_KEY: config.apiKey,
    OPENAI_MODEL: config.model,
    UIPATH_CLI: config.uipCli,
    UIPATH_INPUT: inputPath,
    UIPATH_OUTPUT: outputPath,
    UIPATH_TRACE: tracePath,
    ONBOARDING_DATA_FILE: dataPath,
    VIRTUAL_ENV: agentVenv,
    PATH: `${path.join(agentVenv, 'Scripts')};${process.env.PATH || ''}`
  };
  const command = '& $env:UIPATH_CLI codedagent run agent --input-file $env:UIPATH_INPUT --output-file $env:UIPATH_OUTPUT --trace-file $env:UIPATH_TRACE';
  let stdout = '';
  let stderr = '';

  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
        cwd: agentDir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk.toString()}`.slice(-8_000); });
      child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk.toString()}`.slice(-8_000); });
      child.on('error', reject);
      child.on('close', resolve);
    });
    if (exitCode !== 0) {
      const details = `${stderr}\n${stdout}`.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').trim();
      throw new Error(`UiPath agent run exited with code ${exitCode}. ${details.slice(-900)}`);
    }

    const outputRaw = await readFile(outputPath, 'utf8');
    const output = JSON.parse(outputRaw);
    const traceContents = existsSync(tracePath) ? await readFile(tracePath, 'utf8') : '';
    const trace = parseTraceFile(traceContents);
    const answer = extractAnswer(output);
    if (!answer) throw new Error('UiPath agent completed without a readable result.');
    await appendActivity({ sessionId, event: 'uipath_agent_run_completed', personId, count: trace.spanCount, traceId: trace.traceId, spanNames: trace.spanNames });
    return { answer, traceId: trace.traceId, spanCount: trace.spanCount, spanNames: trace.spanNames, traceFile: path.basename(tracePath) };
  } catch (error) {
    await appendActivity({ sessionId, event: 'uipath_agent_run_failed', personId });
    throw error;
  } finally {
    await unlink(inputPath).catch(() => {});
    await unlink(outputPath).catch(() => {});
  }
}

function parseCliJson(stdout) {
  const cleaned = stdout.trim();
  try { return JSON.parse(cleaned); } catch {}
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(cleaned.slice(first, last + 1)); } catch {}
  }
  throw new Error('UiPath CLI returned an unreadable response.');
}

async function runUiPathCli(command, { cwd = agentDir, env = {}, timeoutMs = 300_000 } = {}) {
  const childEnv = { ...process.env, ...env, UIPATH_CLI: initialConfig.uipCli };
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      cwd, env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('UiPath Cloud agent timed out.')); }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk.toString()}`.slice(-100_000); });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk.toString()}`.slice(-16_000); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      if (exitCode !== 0) {
        const details = `${stderr}\n${stdout}`.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').trim();
        reject(new Error(`UiPath CLI exited with code ${exitCode}. ${details.slice(-1_000)}`));
      } else resolve(stdout);
    });
  });
}

function extractJobKey(response) {
  const data = response?.Data || response?.data || response;
  const candidates = [data?.JobKey, data?.Key, data?.jobKey, data?.jobId, data?.JobId];
  const key = candidates.find((value) => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value));
  if (!key) throw new Error('UiPath did not return a Cloud job key.');
  return key;
}

function extractInvokedJobKey(output) {
  try { return extractJobKey(parseCliJson(output)); } catch {}
  const match = output.match(/\/jobs\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:\/|\))/i);
  if (!match) throw new Error('UiPath did not return a Cloud job key.');
  return match[1];
}

function parseOutputArguments(data) {
  const raw = data?.OutputArguments ?? data?.outputArguments ?? data?.Output ?? data?.output;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try { return JSON.parse(raw); } catch {}
  }
  return null;
}

function packCloudSnapshot(directory, courses) {
  const employees = (directory.employees || []).map((person) => [
    person.id, person.name, person.role, person.department, person.startDate,
    person.location, person.manager, person.buddy,
    (person.tasks || []).map((task) => {
      const owner = task.owner || '';
      const assignee = task.assignee || (owner.includes(' · ') ? owner.split(' · ').slice(1).join(' · ') : owner) || 'Unassigned';
      return [task.title, task.description || '', task.category || 'General', assignee, task.due || '', task.status || 'pending', task.courseId || ''];
    })
  ]);
  const learningCourses = courses.map((course) => [
    course.id, course.title, course.category, course.provider, course.duration, course.description, course.level
  ]);
  return gzipSync(Buffer.from(JSON.stringify({ e: employees, c: learningCourses }), 'utf8')).toString('base64');
}

async function runUiPathCloudAgent({ sessionId, personId, message, history, config, directory }) {
  const runId = randomUUID();
  const runDir = path.join(root, 'data', 'agent-runs');
  const inputPath = path.join(runDir, `${runId}.cloud-input.json`);
  await mkdir(runDir, { recursive: true });
  const conversation = (Array.isArray(history) ? history : [])
    .filter((item) => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string')
    .slice(-8)
    .map((item) => ({ role: item.role, content: item.content.slice(0, 800) }));
  conversation.push({ role: 'user', content: message });
  const courses = await loadCourses();
  const payload = {
    messages: conversation,
    session_id: sessionId,
    selected_person_id: personId,
    snapshot_gzip_base64: packCloudSnapshot(directory, courses)
  };
  while (JSON.stringify(payload).length > 9_500 && conversation.length > 1) conversation.shift();
  if (JSON.stringify(payload).length > 9_500) throw new Error('This request is too large for a UiPath Cloud agent input. Start a new chat and try again.');
  await writeFile(inputPath, JSON.stringify(payload), 'utf8');
  await appendActivity({ sessionId, event: 'uipath_cloud_run_started', personId });

  const env = { UIPATH_INPUT: inputPath };
  try {
    const invokeOutput = await runUiPathCli('& $env:UIPATH_CLI codedagent invoke agent --file $env:UIPATH_INPUT --output json', { env, timeoutMs: 120_000 });
    const jobKey = extractInvokedJobKey(invokeOutput);
    let jobData;
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      const jobOutput = await runUiPathCli('& $env:UIPATH_CLI or jobs get $env:UIPATH_JOB_KEY --output json --no-download', {
        env: { UIPATH_JOB_KEY: jobKey }, timeoutMs: 30_000
      });
      const jobResponse = parseCliJson(jobOutput);
      jobData = jobResponse?.Data || jobResponse?.data || jobResponse;
      const state = String(jobData?.State || jobData?.Status || '').toLowerCase();
      if (['successful', 'succeeded', 'completed'].includes(state)) break;
      if (['faulted', 'failed', 'stopped', 'aborted'].includes(state)) {
        throw new Error(`UiPath Cloud job ${state}: ${jobData?.Error || jobData?.Info || 'No error details returned.'}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
    if (!jobData || !['successful', 'succeeded', 'completed'].includes(String(jobData.State || jobData.Status || '').toLowerCase())) {
      throw new Error('UiPath Cloud agent did not finish before the timeout.');
    }
    const output = parseOutputArguments(jobData);
    const answer = extractAnswer(output);
    if (!answer) throw new Error('UiPath Cloud agent completed without a readable result.');

    let traceId = '';
    let spanCount = 0;
    let spans = [];
    try {
      const traceOutput = await runUiPathCli('& $env:UIPATH_CLI traces spans get --job-key $env:UIPATH_JOB_KEY --output json', {
        env: { UIPATH_JOB_KEY: jobKey }, timeoutMs: 30_000
      });
      const traceResponse = parseCliJson(traceOutput);
      spans = traceResponse?.Data || traceResponse?.data || [];
      spanCount = Array.isArray(spans) ? spans.length : 0;
      traceId = Array.isArray(spans) ? spans.map((span) => span.TraceId || span.traceId || span.trace_id).find(Boolean) || '' : '';
    } catch { /* The job remains useful even if trace indexing is delayed. */ }

    const spanNames = Array.isArray(spans)
      ? [...new Set(spans.map((span) => span.Name || span.name || span.Attributes?.['tool.name'] || span.attributes?.['tool.name']).filter((name) => typeof name === 'string' && name))]
      : [];

    await appendActivity({ sessionId, event: 'uipath_cloud_run_completed', personId, count: spanCount, traceId, jobKey, spanNames });
    return { answer, changes: Array.isArray(output?.changes) ? output.changes : [], jobKey, traceId, spanCount, spanNames };
  } catch (error) {
    await appendActivity({ sessionId, event: 'uipath_cloud_run_failed', personId });
    throw error;
  } finally {
    await unlink(inputPath).catch(() => {});
  }
}

async function applyAgentChanges(directory, changes, sessionId) {
  const courses = await loadCourses();
  const allowedAssignees = new Set();
  for (const person of directory.employees || []) {
    for (const field of ['name', 'manager', 'buddy']) if (person[field]) allowedAssignees.add(normalize(person[field]));
    for (const task of person.tasks || []) {
      if (task.assignee) allowedAssignees.add(normalize(task.assignee));
      const value = task.owner?.split(' · ').slice(1).join(' · ');
      if (value) allowedAssignees.add(normalize(value));
    }
  }
  let applied = 0;
  for (const change of changes) {
    const person = directory.employees.find((entry) => entry.id === change.person_id);
    const title = typeof change.title === 'string' ? change.title.trim().slice(0, 120) : '';
    const assignee = typeof change.assignee === 'string' ? change.assignee.trim().slice(0, 80) : '';
    if (!person || !title) continue;
    if (change.action === 'assign_course') {
      const course = courses.find((entry) => entry.id === change.course_id && normalize(entry.title) === normalize(title));
      if (!course || person.tasks.some((task) => task.courseId === course.id)) continue;
      const category = 'Learning & development';
      const owner = person.name;
      person.tasks.push({
        id: `task-${randomUUID().slice(0, 10)}`, title: course.title,
        description: course.description || '', category,
        owner: `${category} · ${owner}`, assignee: owner,
        due: typeof change.due === 'string' ? change.due.slice(0, 40) : 'Day 30',
        status: 'pending', courseId: course.id
      });
      await appendActivity({ sessionId, event: 'learning_course_assigned', personId: person.id });
      applied += 1;
      continue;
    }
    if (!assignee || !allowedAssignees.has(normalize(assignee))) continue;
    if (change.action === 'create_task') {
      if (person.tasks.some((task) => normalize(task.title) === normalize(title))) continue;
      const category = (typeof change.category === 'string' ? change.category : 'General').trim().slice(0, 60) || 'General';
      person.tasks.push({
        id: `task-${randomUUID().slice(0, 10)}`, title,
        description: typeof change.description === 'string' ? change.description.slice(0, 500) : '',
        category, owner: `${category} · ${assignee}`, assignee,
        due: typeof change.due === 'string' ? change.due.slice(0, 40) : 'Before start', status: 'pending'
      });
      await appendActivity({ sessionId, event: 'task_created', personId: person.id });
      applied += 1;
    } else if (change.action === 'assign_task') {
      const tasks = person.tasks.filter((task) => normalize(task.title) === normalize(title));
      if (tasks.length !== 1) continue;
      const task = tasks[0];
      task.assignee = assignee;
      task.owner = `${task.owner?.split(' · ', 1)[0] || task.category || 'Assigned'} · ${assignee}`;
      await appendActivity({ sessionId, event: 'task_assigned', personId: person.id });
      applied += 1;
    }
  }
  return applied;
}

function normalize(value) {
  return String(value || '').trim().toLocaleLowerCase();
}

function demoReply(message, person) {
  const text = normalize(message);
  const pending = (person?.tasks || []).filter((task) => task.status !== 'done');
  if (/welcome|email|note|draft/.test(text)) {
    return `Subject: Welcome to the team, ${person.name}!\n\nHi ${person.name},\n\nWe’re excited to welcome you as our new ${person.role} on ${person.startDate}. ${person.buddy}, your onboarding buddy, is looking forward to meeting you.\n\nWarmly,\n${person.manager}`;
  }
  const outstanding = pending.map((task) => `• ${task.title} — ${task.assignee || task.owner}; due ${task.due}`).join('\n');
  return `${person.name} is ${currentReadiness(person).percent}% ready (${currentReadiness(person).done}/${currentReadiness(person).total} items complete).\n\nStill open:\n${outstanding || 'Everything in this checklist is complete.'}`;
}

function buildNewPersonTasks(person, templates) {
  return templates.map((template, index) => {
    const ownerGroup = (template.owner || template.category || 'Assigned').split(' · ', 1)[0];
    let assignee = template.assignee || (template.owner || '').split(' · ').slice(1).join(' · ');
    if (ownerGroup === 'Manager') assignee = person.manager;
    if (ownerGroup === 'Buddy') assignee = person.buddy;
    if (!assignee) assignee = 'Unassigned';
    return {
      ...template,
      id: `new-${person.id.toLowerCase()}-${index + 1}`,
      owner: `${ownerGroup} · ${assignee}`,
      assignee,
      due: index === 4 ? 'Today' : index === 7 ? 'Day 1' : 'Before start',
      status: 'pending'
    };
  });
}

async function serveStatic(req, res) {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const candidate = path.resolve(root, 'public', `.${safePath}`);
  const publicRoot = path.resolve(root, 'public') + path.sep;
  if (!candidate.startsWith(publicRoot)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  try {
    const body = await readFile(candidate);
    res.writeHead(200, { 'Content-Type': mimeTypes[path.extname(candidate)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/api/state' && req.method === 'GET') {
    const state = await stateFor(url.searchParams.get('personId') || '');
    return sendJson(res, 200, state);
  }

  if (url.pathname === '/api/courses' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const title = typeof body.title === 'string' ? body.title.trim().replace(/\s+/g, ' ') : '';
      const provider = typeof body.provider === 'string' ? body.provider.trim() : 'Horizon Learning';
      const category = typeof body.category === 'string' ? body.category.trim() : 'General';
      const duration = typeof body.duration === 'string' ? body.duration.trim() : '';
      const description = typeof body.description === 'string' ? body.description.trim() : '';
      const level = typeof body.level === 'string' ? body.level.trim() : 'Everyone';
      if (!title || title.length > 120) return sendJson(res, 400, { error: 'A course title under 120 characters is required.' });
      if (description.length > 500 || provider.length > 80 || category.length > 60 || duration.length > 40) {
        return sendJson(res, 400, { error: 'Course details are too long.' });
      }
      const courses = await loadCourses();
      if (courses.some((course) => normalize(course.title) === normalize(title))) return sendJson(res, 409, { error: 'A course with that title already exists.' });
      const course = {
        id: `LND-${String(Date.now()).slice(-8)}`, title, category: category || 'General',
        provider: provider || 'Horizon Learning', duration: duration || 'Self-paced',
        description, level: level || 'Everyone'
      };
      courses.push(course);
      await writeFile(coursesPath, `${JSON.stringify(courses, null, 2)}\n`, 'utf8');
      await appendActivity({ sessionId: body.sessionId || 'workspace', event: 'learning_course_added' });
      return sendJson(res, 201, { course, learningCourses: courses });
    } catch (error) {
      return sendJson(res, 400, { error: error.message || 'Could not add course.' });
    }
  }

  if (url.pathname === '/api/logs' && req.method === 'GET') {
    const sessionId = url.searchParams.get('sessionId') || '';
    if (!existsSync(activityPath)) return sendJson(res, 200, { events: [], sessionId });
    const contents = await readFile(activityPath, 'utf8');
    const events = contents.split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try {
        const entry = JSON.parse(line);
        return entry.sessionId === sessionId ? [entry] : [];
      } catch { return []; }
    }).slice(-60);
    return sendJson(res, 200, { events, sessionId });
  }

  if (url.pathname === '/api/people' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
      const role = typeof body.role === 'string' ? body.role.trim() : '';
      const department = typeof body.department === 'string' ? body.department.trim() : '';
      const startDate = typeof body.startDate === 'string' ? body.startDate.trim() : '';
      const manager = typeof body.manager === 'string' ? body.manager.trim() : '';
      const buddy = typeof body.buddy === 'string' ? body.buddy.trim() : '';
      const location = typeof body.location === 'string' ? body.location.trim() : 'Bengaluru · Hybrid';
      if (!name || name.length > 80 || !role || role.length > 100 || !department || department.length > 100 || !manager || manager.length > 80) {
        return sendJson(res, 400, { error: 'Name, role, department, and manager are required.' });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || Number.isNaN(Date.parse(`${startDate}T00:00:00Z`))) {
        return sendJson(res, 400, { error: 'Enter a valid start date.' });
      }
      const data = await loadDirectory();
      const existing = data.employees.find((person) => normalize(person.name) === normalize(name));
      if (existing) return sendJson(res, 409, { error: 'That teammate is already in the directory.', existingPersonId: existing.id });
      const highestId = data.employees.reduce((max, person) => Math.max(max, Number(String(person.id).replace(/^NH-/, '')) || 0), 1041);
      const person = {
        id: `NH-${highestId + 1}`,
        name,
        role,
        department,
        startDate,
        location: location.slice(0, 100) || 'Bengaluru · Hybrid',
        manager,
        managerTitle: 'People Manager',
        buddy: buddy || 'Unassigned',
        tasks: []
      };
      person.tasks = buildNewPersonTasks(person, data.employees[0]?.tasks || []);
      data.employees.push(person);
      await saveDirectory(data);
      await appendActivity({ sessionId: body.sessionId || 'workspace', event: 'teammate_added', personId: person.id });
      return sendJson(res, 201, { person: personSummary(person), peopleCount: data.employees.length });
    } catch (error) {
      return sendJson(res, 400, { error: error.message || 'Could not add teammate.' });
    }
  }

  const taskMatch = url.pathname.match(/^\/api\/people\/([A-Za-z0-9-]+)\/tasks\/([A-Za-z0-9-]+)$/);
  if (taskMatch && req.method === 'PATCH') {
    const [, personId, taskId] = taskMatch;
    const data = await loadDirectory();
    const person = data.employees.find((entry) => entry.id === personId);
    const task = person?.tasks.find((entry) => entry.id === taskId);
    if (!task) return sendJson(res, 404, { error: 'Checklist item not found.' });
    task.status = task.status === 'done' ? 'pending' : 'done';
    await saveDirectory(data);
    await appendActivity({ sessionId: url.searchParams.get('sessionId') || 'workspace', event: task.status === 'done' ? 'task_completed' : 'task_reopened', personId });
    return sendJson(res, 200, { task, readiness: currentReadiness(person) });
  }

  const courseAssignmentMatch = url.pathname.match(/^\/api\/people\/([A-Za-z0-9-]+)\/courses\/([A-Za-z0-9-]+)$/);
  if (courseAssignmentMatch && req.method === 'POST') {
    try {
      const [, personId, courseId] = courseAssignmentMatch;
      const body = await readBody(req);
      const data = await loadDirectory();
      const person = data.employees.find((entry) => entry.id === personId);
      const course = (await loadCourses()).find((entry) => entry.id === courseId);
      if (!person || !course) return sendJson(res, 404, { error: 'Teammate or course not found.' });
      const existing = person.tasks.find((task) => task.courseId === course.id);
      if (existing) return sendJson(res, 200, { alreadyAssigned: true, task: existing, readiness: currentReadiness(person) });
      const category = 'Learning & development';
      const task = {
        id: `task-${randomUUID().slice(0, 10)}`, title: course.title,
        description: course.description || '', category,
        owner: `${category} · ${person.name}`, assignee: person.name,
        due: typeof body.due === 'string' ? body.due.trim().slice(0, 40) || 'Day 30' : 'Day 30',
        status: 'pending', courseId: course.id
      };
      person.tasks.push(task);
      await saveDirectory(data);
      await appendActivity({ sessionId: body.sessionId || 'workspace', event: 'learning_course_assigned', personId });
      return sendJson(res, 201, { alreadyAssigned: false, task, readiness: currentReadiness(person) });
    } catch (error) {
      return sendJson(res, 400, { error: error.message || 'Could not assign course.' });
    }
  }

  if (url.pathname === '/api/chat' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.length < 100 ? body.sessionId : randomUUID();
      if (!message || message.length > 2_000) return sendJson(res, 400, { error: 'Enter a message under 2,000 characters.' });
      const data = await loadDirectory();
      const person = data.employees.find((entry) => entry.id === body.personId) || data.employees[0];
      if (!person) return sendJson(res, 404, { error: 'No teammates are in the directory yet.' });
      const config = await runtimeConfig();
      let answer;
      let mode = 'demo';
      let trace = { traceId: '', spanCount: 0, spanNames: [], traceFile: '' };
      let cloudJobKey = '';
      if (config.cloudAgent === 'agent') {
        const cloud = await runUiPathCloudAgent({
          sessionId,
          personId: person.id,
          message,
          history: body.history,
          config,
          directory: data
        });
        const applied = await applyAgentChanges(data, cloud.changes, sessionId);
        if (applied) await saveDirectory(data);
        answer = cloud.answer;
        mode = 'uipath-cloud';
        trace = { traceId: cloud.traceId, spanCount: cloud.spanCount, spanNames: cloud.spanNames, traceFile: '' };
        cloudJobKey = cloud.jobKey;
      } else if (config.apiKey && config.apiKey !== 'your_api_key_here') {
        trace = await runUiPathAgent({
          sessionId,
          personId: person.id,
          message,
          history: body.history,
          config
        });
        answer = trace.answer;
        mode = 'uipath';
      } else {
        answer = demoReply(message, person);
        await appendActivity({ sessionId, event: 'demo_response', personId: person.id });
      }
      const state = await stateFor(person.id);
      return sendJson(res, 200, { ...state, answer, mode, traceId: trace.traceId, spanCount: trace.spanCount, spanNames: trace.spanNames, traceFile: trace.traceFile, cloudJobKey, sessionId });
    } catch (error) {
      const errorText = String(error?.message || 'Unknown error');
      const safeError = errorText.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').slice(0, 900);
      return sendJson(res, 502, { error: safeError });
    }
  }

  if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'API route not found.' });
  return serveStatic(req, res);
});

server.listen(port, '127.0.0.1', () => {
  void runtimeConfig().then((config) => {
    console.log(`New Hire Onboarding Agent running at http://127.0.0.1:${port}`);
    console.log(config.cloudAgent === 'agent'
      ? `UiPath Cloud agent enabled (${config.model})`
      : config.apiKey && config.apiKey !== 'your_api_key_here'
        ? `Local UiPath coded agent enabled (${config.model}); local runs do not upload traces to Cloud`
      : 'Demo mode (copy .env.example to .env and add OPENAI_API_KEY to enable AI)');
  });
});
