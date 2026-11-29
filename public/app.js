const $ = (selector) => document.querySelector(selector);
let appState;
let chatHistory = JSON.parse(sessionStorage.getItem('onboarding.chatHistory') || '[]');
let showAllTasks = false;
let filterMode = 'all';
let toastTimer;
let selectedPersonId = sessionStorage.getItem('onboarding.personId') || '';
const requestedSessionId = new URLSearchParams(window.location.search).get('sessionId');
let sessionId = requestedSessionId || sessionStorage.getItem('onboarding.sessionId');
if (!sessionId) {
  sessionId = globalThis.crypto?.randomUUID?.() || `session-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  sessionStorage.setItem('onboarding.sessionId', sessionId);
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[character]));

function initials(name = '') {
  return name.split(/\s+/).filter(Boolean).map((part) => part[0]).slice(0, 2).join('').toUpperCase();
}

function prettyDate(value) {
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) return value || 'Not set';
  return new Intl.DateTimeFormat('en', { weekday: 'long', month: 'short', day: 'numeric' }).format(date);
}

function renderProfile() {
  const { employee, readiness } = appState;
  $('#crumb-name').textContent = employee.name;
  $('#hero-title').textContent = `${employee.name.split(' ')[0]} is almost ready`;
  $('#hero-copy').textContent = `A few thoughtful touches will make ${employee.name.split(' ')[0]}’s first day feel seamless.`;
  $('#hero-location').textContent = employee.location;
  $('#employee-avatar').textContent = initials(employee.name);
  $('#employee-name').textContent = employee.name;
  $('#employee-role').innerHTML = `${escapeHtml(employee.role)} <span>·</span> ${escapeHtml(employee.department)}`;
  $('#employee-start').textContent = prettyDate(employee.startDate);
  $('#employee-location').textContent = employee.location;
  $('#employee-manager').textContent = employee.manager;
  $('#employee-buddy').textContent = employee.buddy;
  $('#employee-id').textContent = employee.id;
  const daysUntil = Math.ceil((new Date(`${employee.startDate}T00:00:00`) - new Date()) / 86_400_000);
  $('#days-until').textContent = daysUntil <= 0 ? 'Start day' : `${daysUntil} days`;
  $('#readiness-percent').textContent = readiness.percent;
  $('#readiness-count').textContent = `${readiness.done} of ${readiness.total} tasks`;
  $('#readiness-bar').style.width = `${readiness.percent}%`;
  $('#task-summary-text').textContent = `${readiness.done} completed · ${readiness.total - readiness.done} to go`;
  $('#ai-status').textContent = appState.agentMode === 'uipath-cloud'
    ? `UiPath Cloud · ${appState.model}`
    : appState.aiEnabled ? `Local UiPath agent · OpenAI · ${appState.model}` : 'Demo mode · OpenAI not connected';
  $('#ai-status').classList.toggle('connected', appState.aiEnabled);
  $('#people-count').textContent = appState.peopleCount;
  $('#copilot-person').textContent = employee.name;
  $('#chat-input').placeholder = `Ask about ${employee.name} or the whole team…`;
  document.querySelectorAll('[data-person-prompt]').forEach((button) => {
    button.dataset.prompt = button.dataset.personPrompt.replaceAll('{person}', employee.name);
  });
}

function renderTasks() {
  const filtered = appState.tasks.filter((task) => filterMode === 'all' || (filterMode === 'open' ? task.status !== 'done' : task.status === 'done'));
  const visible = showAllTasks ? filtered : filtered.slice(0, 5);
  $('#task-list').innerHTML = visible.map((task) => `
    <div class="task-row ${task.status === 'done' ? 'done' : ''}">
      <button class="task-check" data-task-id="${escapeHtml(task.id)}" aria-label="${task.status === 'done' ? 'Mark incomplete' : 'Mark complete'}: ${escapeHtml(task.title)}">${task.status === 'done' ? '✓' : ''}</button>
      <div class="task-copy"><strong>${escapeHtml(task.title)}</strong><p>${escapeHtml(task.description)}</p><div class="task-meta"><span class="task-category">${escapeHtml(task.category)}</span><span>${escapeHtml(task.assignee || task.owner)}</span></div></div>
      <span class="task-due">${task.status === 'done' ? 'Complete' : escapeHtml(task.due)}</span>
    </div>`).join('') || '<div class="task-empty">No tasks in this view.</div>';
  $('#expand-tasks').innerHTML = showAllTasks ? 'Show less <span>⌃</span>' : 'Show all <span>⌄</span>';
  $('#expand-tasks').hidden = filtered.length <= 5;
  document.querySelectorAll('.task-check').forEach((button) => button.addEventListener('click', () => toggleTask(button.dataset.taskId)));
}

function renderLearningCourses() {
  if (!appState?.learningCourses) return;
  $('#learning-course-list').innerHTML = appState.learningCourses.map((course) => {
    const assigned = appState.tasks.find((task) => task.courseId === course.id);
    return `<div class="learning-course-row">
      <div class="learning-course-mark">✳</div>
      <div class="learning-course-copy"><strong>${escapeHtml(course.title)}</strong><span>${escapeHtml(course.category)} · ${escapeHtml(course.duration)} · ${escapeHtml(course.provider)}</span><small>${escapeHtml(course.description)}</small></div>
      <button class="learning-assign-button ${assigned ? 'assigned' : ''}" data-assign-course="${escapeHtml(course.id)}" ${assigned ? 'disabled' : ''}>${assigned ? (assigned.status === 'done' ? 'Completed' : 'Assigned') : 'Assign'}</button>
    </div>`;
  }).join('') || '<div class="task-empty">No courses in the learning library yet.</div>';
  document.querySelectorAll('[data-assign-course]').forEach((button) => button.addEventListener('click', () => assignLearningCourse(button.dataset.assignCourse)));
}

function addBubble(role, content, pending = false) {
  const bubble = document.createElement('div');
  bubble.className = `chat-bubble ${role}${pending ? ' pending' : ''}`;
  bubble.textContent = content;
  $('#chat-messages').appendChild(bubble);
  $('#chat-messages').scrollTop = $('#chat-messages').scrollHeight;
  return bubble;
}

function addTraceNote(container, traceId, spanCount, mode, jobKey, spanNames = []) {
  if (!traceId && !spanCount && !jobKey) return;
  const note = document.createElement('div');
  note.className = 'trace-note';
  const label = mode === 'uipath-cloud' ? 'UiPath Cloud trace' : 'Local trace file';
  note.textContent = `${label} · ${spanCount} spans${traceId ? ` · ${traceId}` : ''}${jobKey ? ` · job ${jobKey}` : ''}`;
  if (spanNames.length) {
    const flow = document.createElement('small');
    flow.className = 'trace-flow';
    flow.textContent = `Flow: ${spanNames.join(' → ')}`;
    note.appendChild(flow);
  }
  container.appendChild(note);
}

function notify(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

async function loadState(personId = selectedPersonId) {
  const query = personId ? `?personId=${encodeURIComponent(personId)}` : '';
  const response = await fetch(`/api/state${query}`);
  if (!response.ok) throw new Error('Could not load the onboarding workspace.');
  appState = await response.json();
  selectedPersonId = appState.employee?.id || '';
  sessionStorage.setItem('onboarding.personId', selectedPersonId);
  renderProfile();
  renderTasks();
  renderLearningCourses();
  renderPeopleList();
  await loadActivity();
}

async function loadActivity() {
  const response = await fetch(`/api/logs?sessionId=${encodeURIComponent(sessionId)}`);
  if (!response.ok) return;
  const result = await response.json();
  const events = result.events || [];
  $('#activity-count').textContent = events.length;
  $('#activity-list').innerHTML = events.length ? events.slice().reverse().map((item) => {
    const time = new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const person = appState?.people?.find((entry) => entry.id === item.personId)?.name || item.personId || 'Workspace';
    const detail = item.traceId
      ? `Trace ${item.traceId} · ${item.count} spans${item.jobKey ? ` · job ${item.jobKey}` : ''}`
      : item.jobKey ? `UiPath job ${item.jobKey} · ${item.count} spans` : person;
    return `<div class="activity-row"><span class="activity-dot ${item.event.includes('failed') ? 'failed' : ''}"></span><div><strong>${escapeHtml(formatEvent(item.event))}</strong><span>${escapeHtml(detail)}</span></div><time>${escapeHtml(time)}</time></div>`;
  }).join('') : '<div class="activity-empty">Agent actions for this browser session will appear here.</div>';
  const tracedRun = events.slice().reverse().find((item) => Array.isArray(item.spanNames) && item.spanNames.length);
  const flow = $('#flow-span-list');
  if (flow) {
    flow.innerHTML = tracedRun
      ? tracedRun.spanNames.map((name, index) => `${index ? '<span class="flow-arrow">›</span>' : ''}<span class="flow-span">${escapeHtml(name)}</span>`).join('')
      : '<span class="flow-empty">Run the copilot to capture trace spans for this session.</span>';
    $('#flow-run-type').textContent = tracedRun?.event === 'uipath_cloud_run_completed' ? 'CLOUD TRACE' : tracedRun ? 'LOCAL TRACE' : 'WAITING';
  }
}

function formatEvent(event) {
  const labels = {
    uipath_agent_run_started: 'UiPath agent started',
    uipath_agent_run_completed: 'UiPath agent finished',
    uipath_agent_run_failed: 'UiPath agent run failed',
    uipath_cloud_run_started: 'UiPath Cloud job started',
    uipath_cloud_run_completed: 'UiPath Cloud job finished',
    uipath_cloud_run_failed: 'UiPath Cloud job failed',
    teammate_lookup: 'Looked up teammates',
    task_status_lookup: 'Checked onboarding tasks',
    task_created: 'Created onboarding task',
    task_assigned: 'Assigned onboarding task',
    learning_courses_listed: 'Searched learning library',
    learning_course_assigned: 'Assigned learning course',
    learning_course_added: 'Added learning course',
    teammate_added: 'Added teammate',
    task_completed: 'Completed checklist task',
    task_reopened: 'Reopened checklist task',
    demo_response: 'Demo assistant replied'
  };
  return labels[event] || event.replaceAll('_', ' ');
}

function renderPeopleList(search = '') {
  if (!appState?.people) return;
  const needle = search.trim().toLocaleLowerCase();
  const people = appState.people.filter((person) => !needle || [person.name, person.id, person.role, person.department].some((value) => value.toLocaleLowerCase().includes(needle)));
  $('#directory-results').innerHTML = people.slice(0, 100).map((person) => `
    <button class="directory-person ${person.id === selectedPersonId ? 'selected' : ''}" data-select-person="${escapeHtml(person.id)}">
      <span class="avatar avatar-small">${escapeHtml(initials(person.name))}</span><span class="directory-person-copy"><strong>${escapeHtml(person.name)}</strong><small>${escapeHtml(person.role)} · ${escapeHtml(person.department)}</small></span><span class="directory-ready">${person.readiness.percent}%</span>
    </button>`).join('') || '<div class="activity-empty">No teammates match that search.</div>';
  document.querySelectorAll('[data-select-person]').forEach((button) => button.addEventListener('click', async () => {
    $('#directory-dialog').close();
    chatHistory = [];
    sessionStorage.setItem('onboarding.chatHistory', '[]');
    $('#chat-messages').replaceChildren();
    await loadState(button.dataset.selectPerson);
  }));
}

async function toggleTask(id) {
  const response = await fetch(`/api/people/${encodeURIComponent(appState.employee.id)}/tasks/${encodeURIComponent(id)}?sessionId=${encodeURIComponent(sessionId)}`, { method: 'PATCH' });
  if (!response.ok) return notify('Could not update this checklist item.');
  const result = await response.json();
  const task = appState.tasks.find((item) => item.id === id);
  task.status = result.task.status;
  appState.readiness = result.readiness;
  renderProfile();
  renderTasks();
  renderLearningCourses();
  await loadActivity();
  notify(task.status === 'done' ? 'Checklist item completed.' : 'Checklist item reopened.');
}

async function sendMessage(message) {
  const clean = message.trim();
  if (!clean) return;
  $('#suggestions').hidden = true;
  addBubble('user', clean);
  $('#chat-input').value = '';
  const pending = addBubble('assistant', 'Checking the directory and onboarding plan…', true);
  $('#chat-form').querySelector('button').disabled = true;
  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: clean, history: chatHistory, personId: selectedPersonId, sessionId })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'The assistant could not respond.');
    pending.textContent = result.answer;
    pending.classList.remove('pending');
    if (result.mode.startsWith('uipath')) addTraceNote(pending, result.traceId, result.spanCount, result.mode, result.cloudJobKey, result.spanNames || []);
    chatHistory.push({ role: 'user', content: clean }, { role: 'assistant', content: result.answer });
    chatHistory = chatHistory.slice(-16);
    sessionStorage.setItem('onboarding.chatHistory', JSON.stringify(chatHistory));
    appState = result;
    renderProfile();
    renderTasks();
    renderLearningCourses();
    renderPeopleList($('#directory-search').value);
    await loadActivity();
    if (result.mode === 'demo') notify('Demo response · add an OpenAI key to enable the UiPath agent.');
  } catch (error) {
    pending.textContent = error.message;
    pending.classList.remove('pending');
    pending.classList.add('error');
    await loadActivity();
  } finally {
    $('#chat-form').querySelector('button').disabled = false;
    $('#chat-input').focus();
  }
}

$('#chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  sendMessage($('#chat-input').value);
});
document.querySelectorAll('.suggestions button').forEach((button) => button.addEventListener('click', () => sendMessage(button.dataset.prompt)));
$('#expand-tasks').addEventListener('click', () => { showAllTasks = !showAllTasks; renderTasks(); });
$('#filter-button').addEventListener('click', () => {
  filterMode = filterMode === 'all' ? 'open' : filterMode === 'open' ? 'done' : 'all';
  $('#filter-button').innerHTML = `${filterMode === 'all' ? 'All tasks' : filterMode === 'open' ? 'Open tasks' : 'Completed'} <span>⌄</span>`;
  renderTasks();
});
$('#share-button').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(`${appState.employee.name} onboarding checklist · ${appState.readiness.done}/${appState.readiness.total} tasks complete`);
    notify('Checklist summary copied.');
  } catch { notify('Use your browser’s copy permission to share the checklist.'); }
});
$('#timeline-button').addEventListener('click', () => document.querySelector('.milestones-panel').scrollIntoView({ behavior: 'smooth', block: 'center' }));
$('#add-task-button').addEventListener('click', () => {
  $('#chat-input').value = `Create an onboarding task for ${appState.employee.name}: `;
  $('#chat-input').focus();
});
$('#browse-people-button').addEventListener('click', () => { renderPeopleList($('#directory-search').value); $('#directory-dialog').showModal(); });
$('#add-person-button').addEventListener('click', () => $('#add-person-dialog').showModal());
$('#add-course-button').addEventListener('click', () => $('#add-course-dialog').showModal());
$('#directory-search').addEventListener('input', () => renderPeopleList($('#directory-search').value));
$('#add-person-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  const values = Object.fromEntries(new FormData(form).entries());
  try {
    const response = await fetch('/api/people', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...values, sessionId }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not add teammate.');
    $('#add-person-dialog').close();
    form.reset();
    chatHistory = [];
    sessionStorage.setItem('onboarding.chatHistory', '[]');
    $('#chat-messages').replaceChildren();
    await loadState(result.person.id);
    notify(`${result.person.name} added with an onboarding checklist.`);
  } catch (error) {
    notify(error.message);
  } finally { submit.disabled = false; }
});

async function assignLearningCourse(courseId) {
  const button = document.querySelector(`[data-assign-course="${CSS.escape(courseId)}"]`);
  if (button) button.disabled = true;
  try {
    const response = await fetch(`/api/people/${encodeURIComponent(appState.employee.id)}/courses/${encodeURIComponent(courseId)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, due: 'Day 30' })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not assign the course.');
    await loadState(appState.employee.id);
    notify(result.alreadyAssigned ? 'This course is already assigned.' : `Assigned ${result.task.title} to ${appState.employee.name}.`);
  } catch (error) {
    if (button) button.disabled = false;
    notify(error.message);
  }
}

$('#add-course-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    const values = Object.fromEntries(new FormData(form).entries());
    const response = await fetch('/api/courses', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...values, sessionId })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not add course.');
    $('#add-course-dialog').close();
    form.reset();
    await loadState(appState.employee.id);
    notify(`${result.course.title} added to the learning library.`);
  } catch (error) {
    notify(error.message);
  } finally { submit.disabled = false; }
});

$('#refresh-activity').addEventListener('click', loadActivity);
$('#session-id-display').textContent = sessionId;
document.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => document.getElementById(button.dataset.close).close()));
$('#chat-clear-button').addEventListener('click', () => {
  chatHistory = [];
  sessionStorage.setItem('onboarding.chatHistory', '[]');
  $('#chat-messages').replaceChildren();
  $('#suggestions').hidden = false;
  notify('Conversation cleared.');
});

loadState().catch((error) => {
  $('#task-list').innerHTML = `<div class="task-empty">${escapeHtml(error.message)}</div>`;
  $('#ai-status').textContent = 'Workspace unavailable';
});
