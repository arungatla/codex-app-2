import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataFile = path.join(root, 'data', 'new-hires.json');
const source = JSON.parse(await readFile(dataFile, 'utf8'));
const firstEmployee = source.employees?.[0] ?? { ...source.employee, tasks: source.tasks };
const maya = {
  ...firstEmployee,
  tasks: firstEmployee.tasks.map((task) => ({
    ...task,
    assignee: task.assignee || task.owner.split(' · ').slice(1).join(' · ') || firstEmployee.manager
  }))
};

const firstNames = [
  'Maya', 'Ava', 'Aiden', 'Anika', 'Aria', 'Caleb', 'Camila', 'Daniel', 'Elena', 'Ethan',
  'Fatima', 'Gabriel', 'Hana', 'Ibrahim', 'Isla', 'Jamal', 'Jia', 'Kai', 'Layla', 'Leo',
  'Lina', 'Luca', 'Mina', 'Nadia', 'Nikhil', 'Noah', 'Olivia', 'Priya', 'Rafael', 'Samira'
];
const lastNames = [
  'Chen', 'Patel', 'Rossi', 'Okafor', 'Silva', 'Kim', 'Hassan', 'Morgan', 'Singh', 'Brooks',
  'Rivera', 'Shah', 'Murphy', 'Tanaka', 'Reed', 'Nair', 'Ali', 'Bennett', 'Lopez', 'Martin'
];
const roles = [
  { title: 'Software Engineer', department: 'Engineering' },
  { title: 'Product Designer', department: 'Product & Design' },
  { title: 'Data Analyst', department: 'Data & Analytics' },
  { title: 'Customer Success Manager', department: 'Customer Success' },
  { title: 'Finance Analyst', department: 'Finance' },
  { title: 'Talent Partner', department: 'People Operations' },
  { title: 'Product Marketing Manager', department: 'Marketing' },
  { title: 'Operations Associate', department: 'Operations' },
  { title: 'Sales Development Representative', department: 'Sales' },
  { title: 'Security Engineer', department: 'Security' }
];
const managers = ['Leila Hassan', 'Cameron Brooks', 'Nisha Rao', 'Oliver Martin', 'Fatima Khan', 'Mateo Silva', 'Emma Li'];
const buddies = ['Arjun Mehta', 'Sofia Patel', 'Luca Rossi', 'Noor Ali', 'Daniel Park', 'Asha Nair', 'Theo Morgan', 'Mina Kim', 'Ravi Shah', 'Amara Okafor'];
const locations = ['Bengaluru · Hybrid', 'London · Hybrid', 'Toronto · Remote', 'Singapore · Hybrid', 'New York · Hybrid'];
const taskTemplates = [
  { id: 'laptop', title: 'Laptop order confirmed', description: 'Standard workstation reserved with IT.', category: 'IT & access', owner: 'IT · Daniel Park', due: 'Before start' },
  { id: 'buddy', title: 'Onboarding buddy assigned', description: 'An onboarding buddy is ready to meet during the first week.', category: 'Team', owner: 'Buddy', due: 'Before start' },
  { id: 'calendar', title: 'First-day calendar sent', description: 'Welcome, team introductions, and setup time are on the calendar.', category: 'First day', owner: 'Manager', due: 'Before start' },
  { id: 'manager-intro', title: 'Manager introduction scheduled', description: 'A role and goals conversation is booked.', category: 'Team', owner: 'Manager', due: 'Before start' },
  { id: 'accounts', title: 'Provision workspace access', description: 'Create standard work-tool and shared-drive accounts.', category: 'IT & access', owner: 'IT · Daniel Park', due: 'Today' },
  { id: 'payroll', title: 'Share payroll and benefits orientation', description: 'Send self-service enrollment links and the HR contact.', category: 'People ops', owner: 'HR · Priya Nair', due: 'Before start' },
  { id: 'welcome-note', title: 'Send personal welcome note', description: 'Manager shares a brief welcome and first-day arrival details.', category: 'First day', owner: 'Manager', due: 'Before start' },
  { id: 'team-brief', title: 'Prepare team and product overview', description: 'Collect a short reading list and current product links.', category: 'Team', owner: 'Buddy', due: 'Day 1' }
];

function dateString(dayOffset) {
  const date = new Date(Date.UTC(2026, 11, 1 + dayOffset));
  return date.toISOString().slice(0, 10);
}

function buildTasks(index, manager, buddy) {
  const completeCount = 1 + (index % 8);
  return taskTemplates.map((task, taskIndex) => ({
    ...task,
    id: `sample-${index}-${task.id}`,
    owner: task.owner === 'Manager' ? `Manager · ${manager}` : task.owner === 'Buddy' ? `Buddy · ${buddy}` : task.owner,
    assignee: task.owner === 'Manager' ? manager : task.owner === 'Buddy' ? buddy : task.category === 'People ops' ? 'Priya Nair' : 'Daniel Park',
    status: taskIndex < completeCount ? 'done' : 'pending'
  }));
}

const candidates = lastNames.flatMap((lastName) => firstNames.map((firstName) => `${firstName} ${lastName}`))
  .filter((name) => name !== maya.name);
const employees = [maya];

for (let index = 1; index < 100; index += 1) {
  const name = candidates[index - 1];
  const manager = managers[index % managers.length];
  const buddy = buddies[index % buddies.length];
  const role = roles[index % roles.length];
  const idNumber = 1042 + index;
  employees.push({
    id: `NH-${idNumber}`,
    name,
    role: role.title,
    department: role.department,
    startDate: dateString(Math.floor((index - 1) / 4)),
    location: locations[index % locations.length],
    manager,
    managerTitle: 'People Manager',
    buddy,
    tasks: buildTasks(index, manager, buddy)
  });
}

await writeFile(dataFile, `${JSON.stringify({ employees }, null, 2)}\n`, 'utf8');
console.log(`Wrote ${employees.length} fictional teammate profiles to ${path.relative(root, dataFile)}.`);
