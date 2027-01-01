"use strict";

/*
 * Tower East, KLIA 2
 * A local-first personal control tower for Obsidian.
 * Markdown files are the source of truth. No AI, network calls, external API,
 * external database, or periodic whole-vault scan.
 */

const {
  Plugin,
  ItemView,
  Modal,
  Notice,
  PluginSettingTab,
  Setting,
  FuzzySuggestModal,
  normalizePath,
  setIcon,
  debounce,
} = require("obsidian");

const VIEW_TYPE = "airtraffic1-control-tower";
const DAY_MS = 86400000;

const DEFAULT_SETTINGS = {
  rootFolder: "Tower East, KLIA",
  maxItems: 7,
  quietDays: 21,
  waitingDays: 5,
  upcomingDays: 14,
  maxActiveProjects: 7,
  reviewReminderDays: 7,
  showStatusBar: true,
  showOnStart: false,
  openAfterCreate: true,
  lastOpenedProjectPath: "",
  weeklyReviewState: null,
  territories: null,
};

const CLOSED_STATUSES = new Set([
  "done", "completed", "complete", "closed", "archived", "cancelled",
  "canceled", "dropped", "handed-over", "handed over", "inactive", "stopped", "fixed",
]);
const PAUSED_STATUSES = new Set(["paused", "on hold", "on-hold", "hold"]);
/* Notes that are not "work being looked after": they never count toward totals. */
const NON_WORK_TYPES = new Set([
  "portfolio", "capture", "daily_review", "weekly_review", "monthly_review",
  "after_action_review", "status_report", "dashboard_page", "template",
]);

/* Lowercase alphabetical folder hierarchy (a, b, c...) */
const FOLDERS = {
  controlTower: "a-control-tower",
  inbox: "b-inbox",
  portfolio: "c-portfolio",
  people: "d-people/a-people",
  roles: "d-people/b-roles",
  delegations: "d-people/c-delegations",
  responsibilities: "e-governance/a-responsibilities",
  standards: "e-governance/b-standards",
  policies: "e-governance/c-policies",
  operations: "f-operations/a-operations",
  procedures: "f-operations/b-procedures",
  readiness: "f-operations/c-readiness",
  projects: "g-execution/a-projects",
  tasks: "g-execution/b-tasks",
  commitments: "g-execution/c-commitments",
  events: "g-execution/d-events",
  decisions: "h-intelligence/a-decisions",
  issues: "h-intelligence/b-issues",
  risks: "h-intelligence/c-risks",
  opportunities: "h-intelligence/d-opportunities",
  meetings: "h-intelligence/e-meetings",
  signals: "h-intelligence/f-signals",
  research: "i-knowledge/a-research",
  concepts: "i-knowledge/b-concepts",
  references: "i-knowledge/c-references",
  thinking: "i-knowledge/d-thinking",
  doctrine: "j-doctrine",
  reviewsDaily: "k-reviews/a-daily",
  reviewsWeekly: "k-reviews/b-weekly",
  reviewsMonthly: "k-reviews/c-monthly",
  reviewsAar: "k-reviews/d-after-action",
  reviewsMisses: "k-reviews/e-misses",
  reviewsReports: "k-reviews/f-reports",
  resourcesFinances: "l-resources/a-finances",
  resourcesTime: "l-resources/b-time-and-capacity",
  resourcesTools: "l-resources/c-equipment-and-tools",
  system: "m-system",
  templates: "m-system/a-templates",
  archiveProjects: "n-archive/a-projects",
  archiveCommitments: "n-archive/b-commitments",
  archiveResponsibilities: "n-archive/c-responsibilities",
  archiveDecisions: "n-archive/d-decisions",
  archiveOther: "n-archive/e-other",
};

const DEFAULT_TERRITORIES = [
  {
    id: "personal-people",
    name: "Personal & People",
    folder: "a-personal-and-people",
    areas: ["Personal life", "People and relationships"],
    question: "How are my personal life and important relationships going?",
  },
  {
    id: "organizations-community",
    name: "Organizations & Community",
    folder: "b-organizations-and-community",
    areas: ["Organizations and community responsibilities", "Events and activities"],
    question: "Are the groups and activities I help with being looked after?",
  },
  {
    id: "ventures-career",
    name: "Ventures & Career",
    folder: "c-ventures-and-career",
    areas: ["Startup and business ventures", "Career and opportunities"],
    question: "Are my ventures and career moving in the right direction?",
  },
  {
    id: "development-creation",
    name: "Development & Creation",
    folder: "d-development-and-creation",
    areas: ["Projects and hobbies", "Learning and research"],
    question: "Am I learning, creating, and finishing meaningful work?",
  },
  {
    id: "resources",
    name: "Resources",
    folder: "e-resources",
    areas: ["Finances and resources", "Time, capacity, and tools"],
    question: "Do I have the time, money, tools, and capacity I need?",
  },
];

const MAX_TERRITORIES = 12;
const LIST_CAP = 25;

function cloneTerritory(t) {
  return {
    id: t.id,
    name: t.name,
    folder: t.folder,
    areas: [...(t.areas || [])],
    question: t.question || "",
    aliases: [...(t.aliases || [])],
  };
}

/* The live list of territories. It starts as the five defaults and is replaced
 * from the saved settings when the plugin loads, so added territories persist. */
let TERRITORIES = DEFAULT_TERRITORIES.map(cloneTerritory);

/* Shared dropdown options for every "which part of life" field. It is updated in
 * place so the note forms always show the current territories. */
const TERRITORY_OPTIONS = [];
function syncTerritoryOptions() {
  TERRITORY_OPTIONS.length = 0;
  TERRITORY_OPTIONS.push({ value: "", label: "Choose later" });
  for (const t of TERRITORIES) TERRITORY_OPTIONS.push({ value: t.name, label: t.name });
}

function parseList(value) {
  const parts = Array.isArray(value) ? value : String(value || "").split(/[\n,;]/);
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const text = String(part || "").trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out.slice(0, 12);
}

function nextFolderLetter(list) {
  const used = new Set(list.map((t) => String(t.folder || "").charAt(0).toLowerCase()));
  for (const letter of "abcdefghijklmnopqrstuvwxyz") if (!used.has(letter)) return letter;
  return "z";
}

function uniqueTerritoryId(list, name) {
  const base = slugify(name, "territory");
  const ids = new Set(list.map((t) => t.id));
  let id = base;
  let n = 2;
  while (ids.has(id)) { id = `${base}-${n}`; n += 1; }
  return id;
}

function normalizeTerritories(list) {
  const source = Array.isArray(list) && list.length ? list : DEFAULT_TERRITORIES;
  const out = [];
  const seenIds = new Set();
  const seenNames = new Set();
  for (const raw of source) {
    const name = String((raw && raw.name) || "").trim();
    const key = normalizeToken(name);
    if (!name || seenNames.has(key) || out.length >= MAX_TERRITORIES) continue;
    seenNames.add(key);
    let id = String(raw.id || "").trim() || slugify(name, "territory");
    while (seenIds.has(id)) id = `${id}-2`;
    seenIds.add(id);
    const folder = String(raw.folder || "").trim() || `${nextFolderLetter(out)}-${slugify(name, "territory")}`;
    out.push({
      id,
      name,
      folder,
      areas: parseList(raw.areas),
      question: String(raw.question || "").trim() || `Is "${name}" being looked after?`,
      aliases: parseList(raw.aliases),
    });
  }
  return out.length ? out : DEFAULT_TERRITORIES.map(cloneTerritory);
}

function makeTerritoryBucket(t) {
  return {
    id: t.id, name: t.name, folder: t.folder, areas: t.areas || [], question: t.question || "",
    total: 0, responsibilities: 0, projects: 0, people: 0, organizations: 0, tasks: 0, paused: 0,
    critical: 0, attention: 0, upcoming: 0, unreviewed: 0, overdue: 0,
    progressSum: 0, progressCount: 0,
  };
}

syncTerritoryOptions();
const STATUS_OPTIONS = [
  { value: "active", label: "Active" },
  { value: "waiting", label: "Waiting for someone or something" },
  { value: "delegated", label: "Someone else is handling it" },
  { value: "paused", label: "Paused for now" },
  { value: "inactive", label: "Not active right now" },
];
const PRIORITY_OPTIONS = [
  { value: "critical", label: "Critical" },
  { value: "high", label: "High" },
  { value: "normal", label: "Normal" },
  { value: "low", label: "Low" },
];
const RHYTHM_OPTIONS = [
  { value: "daily", label: "Every day" },
  { value: "weekly", label: "Every week" },
  { value: "monthly", label: "Every month" },
  { value: "quarterly", label: "Every 3 months" },
];
const URGENCY_OPTIONS = [
  { value: "high", label: "Urgent" },
  { value: "low", label: "Not urgent" },
];
const IMPORTANCE_OPTIONS = [
  { value: "high", label: "Important" },
  { value: "low", label: "Not important" },
];

function folderParts() {
  return [
    ...Object.values(FOLDERS),
    ...TERRITORIES.map((t) => `${FOLDERS.portfolio}/${t.folder}`),
    `${FOLDERS.doctrine}/a-prioritization`,
    `${FOLDERS.doctrine}/b-systems-thinking`,
    `${FOLDERS.doctrine}/c-decision-making`,
    `${FOLDERS.doctrine}/d-methods`,
  ];
}

const FIELD = (key, label, type = "text", extra = {}) => ({ key, label, type, ...extra });

const RECORD_TYPES = [
  {
    id: "capture", group: "Capture", label: "A quick thought", icon: "zap",
    hint: "Save what is on your mind. You can decide where it belongs later.",
    folder: FOLDERS.inbox, quick: true,
    fields: [FIELD("text", "What is on your mind?", "textarea", { required: true, rows: 5 })],
  },
  {
    id: "organization", group: "People and groups", label: "An organization or group", icon: "building-2",
    hint: "Keep one note for a group, team, company, or community you are involved with.",
    folder: `${FOLDERS.portfolio}/b-organizations-and-community`,
    fields: [
      FIELD("title", "What is the group called?", "text", { required: true }),
      FIELD("purpose", "What does this group do?", "textarea"),
      FIELD("portfolio", "Which part of life does it belong to?", "select", { options: TERRITORY_OPTIONS, defaultValue: "Organizations & Community" }),
      FIELD("owner", "Who makes sure this is looked after?", "text", { defaultValue: "Me" }),
      FIELD("status", "Is this group active right now?", "select", { options: STATUS_OPTIONS, defaultValue: "active" }),
      FIELD("related", "Which people or projects are connected?", "text", { help: "You can enter note names separated by commas." }),
    ],
  },
  {
    id: "person", group: "People and groups", label: "A person", icon: "user-round",
    hint: "Remember who they are, what they do, and what you need to follow up on.",
    folder: FOLDERS.people,
    fields: [
      FIELD("title", "What is their name?", "text", { required: true }),
      FIELD("role", "What do they do, or how do you work together?", "text"),
      FIELD("portfolio", "Which part of life are you connected through?", "select", { options: TERRITORY_OPTIONS, defaultValue: "Personal & People" }),
      FIELD("organization", "Which group or organization are they connected to?", "text"),
      FIELD("contact", "How can you contact them?", "text"),
      FIELD("related", "What other notes are connected to this person?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "role", group: "People and groups", label: "A role or position", icon: "badge-check",
    hint: "Describe a position, what it is responsible for, and who fills it.",
    folder: FOLDERS.roles,
    fields: [
      FIELD("title", "What is this role called?", "text", { required: true }),
      FIELD("purpose", "What should this role take care of?", "textarea"),
      FIELD("person", "Who currently has this role?", "text"),
      FIELD("organization", "Which group does this role belong to?", "text"),
      FIELD("owner", "Who is accountable for this role being covered?", "text", { defaultValue: "Me" }),
    ],
  },
  {
    id: "responsibility", group: "Work and responsibilities", label: "Something I am responsible for", icon: "shield-check",
    hint: "Keep it visible even when there is no task to do today.",
    folder: FOLDERS.responsibilities,
    fields: [
      FIELD("title", "What am I responsible for?", "text", { required: true }),
      FIELD("purpose", "What does this responsibility involve?", "textarea"),
      FIELD("success", "How will I know it is being handled well?", "textarea"),
      FIELD("portfolio", "Which part of life does it belong to?", "select", { options: TERRITORY_OPTIONS }),
      FIELD("owner", "Who is in charge of the day-to-day work?", "text", { defaultValue: "Me" }),
      FIELD("accountable", "Who makes sure it does not get forgotten?", "text", { defaultValue: "Me" }),
      FIELD("next_action", "What is the next step?", "text"),
      FIELD("review_rhythm", "How often should I check on it?", "select", { options: RHYTHM_OPTIONS, defaultValue: "weekly" }),
      FIELD("next_review", "When should I check on it next?", "date", { defaultTodayOffset: 7 }),
      FIELD("related", "Which people, groups, or projects are connected?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "project", group: "Work and responsibilities", label: "A project with a finish line", icon: "target",
    hint: "Say what finished looks like and write down the very next step.",
    folder: FOLDERS.projects,
    fields: [
      FIELD("title", "What is the project called?", "text", { required: true }),
      FIELD("outcome", "What will be true when this is finished?", "textarea"),
      FIELD("portfolio", "Which part of life does it belong to?", "select", { options: TERRITORY_OPTIONS }),
      FIELD("owner", "Who is leading this project?", "text", { defaultValue: "Me" }),
      FIELD("status", "Where does the project stand?", "select", { options: STATUS_OPTIONS, defaultValue: "active" }),
      FIELD("priority", "How important is this project right now?", "select", { options: PRIORITY_OPTIONS, defaultValue: "normal" }),
      FIELD("progress", "How much is finished? (0 to 100)", "number", { min: 0, max: 100, defaultValue: "0" }),
      FIELD("next_action", "What is the very next step?", "text", { required: true }),
      FIELD("next_milestone", "What is the next important result?", "text"),
      FIELD("due_date", "When should this be finished?", "date"),
      FIELD("next_review", "When should I check on progress?", "date", { defaultTodayOffset: 7 }),
      FIELD("related", "Which people, groups, or responsibilities are connected?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "task", group: "Work and responsibilities", label: "A task to complete", icon: "list-checks",
    hint: "Write one clear action, choose a date, and connect it to the work it supports.",
    folder: FOLDERS.tasks,
    fields: [
      FIELD("title", "What needs to be done?", "text", { required: true }),
      FIELD("owner", "Who will do it?", "text", { defaultValue: "Me" }),
      FIELD("portfolio", "Which part of life does it belong to?", "select", { options: TERRITORY_OPTIONS }),
      FIELD("due_date", "When should it be done?", "date"),
      FIELD("priority", "How important is it?", "select", { options: PRIORITY_OPTIONS, defaultValue: "normal" }),
      FIELD("urgency", "Does it need action soon?", "select", { options: URGENCY_OPTIONS, defaultValue: "low" }),
      FIELD("importance", "Does it make a meaningful difference?", "select", { options: IMPORTANCE_OPTIONS, defaultValue: "high" }),
      FIELD("status", "Where does it stand?", "select", { options: STATUS_OPTIONS, defaultValue: "active" }),
      FIELD("related", "Which project, person, or responsibility is this for?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "commitment", group: "Work and responsibilities", label: "A promise or commitment", icon: "handshake",
    hint: "Record what was promised, who is involved, and when you should follow up.",
    folder: FOLDERS.commitments,
    fields: [
      FIELD("title", "What was promised?", "text", { required: true }),
      FIELD("direction", "Who made the promise?", "select", { options: [
        { value: "i-owe", label: "I promised to do this" },
        { value: "owed-to-me", label: "Someone promised this to me" },
      ], defaultValue: "i-owe" }),
      FIELD("person", "Who is the promise with?", "text", { required: true }),
      FIELD("owner", "Who will make sure it is followed up?", "text", { defaultValue: "Me" }),
      FIELD("due_date", "When is it due?", "date"),
      FIELD("status", "Where does it stand?", "select", { options: [
        { value: "active", label: "Still open" },
        { value: "waiting", label: "Waiting for a response or delivery" },
        { value: "paused", label: "Paused for now" },
      ], defaultValue: "active" }),
      FIELD("next_action", "What should happen next?", "text"),
      FIELD("related", "Which meeting, project, or event is this connected to?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "event", group: "Work and responsibilities", label: "An event or activity", icon: "calendar-days",
    hint: "Keep the date, people, preparation, and next step together.",
    folder: FOLDERS.events,
    fields: [
      FIELD("title", "What is happening?", "text", { required: true }),
      FIELD("event_date", "When is it happening?", "date", { required: true }),
      FIELD("event_time", "What time does it start?", "text", { placeholder: "For example: 1:00 PM" }),
      FIELD("location", "Where will it happen?", "text"),
      FIELD("portfolio", "Which part of life does it belong to?", "select", { options: TERRITORY_OPTIONS, defaultValue: "Organizations & Community" }),
      FIELD("owner", "Who is making sure it is ready?", "text", { defaultValue: "Me" }),
      FIELD("readiness", "Is the preparation ready?", "select", { options: [
        { value: "not-checked", label: "Not checked yet" },
        { value: "in-progress", label: "Still being prepared" },
        { value: "ready", label: "Ready" },
      ], defaultValue: "not-checked" }),
      FIELD("next_action", "What still needs to happen?", "text"),
      FIELD("related", "Which people, groups, or projects are involved?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "operation", group: "Work and responsibilities", label: "An ongoing activity", icon: "repeat-2",
    hint: "Track something that continues or happens again and again.",
    folder: FOLDERS.operations,
    fields: [
      FIELD("title", "What is the ongoing activity?", "text", { required: true }),
      FIELD("purpose", "Why does it need to keep running?", "textarea"),
      FIELD("portfolio", "Which part of life does it belong to?", "select", { options: TERRITORY_OPTIONS }),
      FIELD("owner", "Who looks after it?", "text", { defaultValue: "Me" }),
      FIELD("review_rhythm", "How often should it be checked?", "select", { options: RHYTHM_OPTIONS, defaultValue: "weekly" }),
      FIELD("next_review", "When should it be checked next?", "date", { defaultTodayOffset: 7 }),
      FIELD("next_action", "What should happen next?", "text"),
      FIELD("related", "Which people, groups, or resources are involved?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "decision", group: "Plans and choices", label: "A decision to remember", icon: "scale",
    hint: "Write down what you chose, why you chose it, and when to look at it again.",
    folder: FOLDERS.decisions,
    fields: [
      FIELD("title", "What did you decide?", "text", { required: true }),
      FIELD("why", "Why did you choose this?", "textarea"),
      FIELD("owner", "Who is responsible for carrying it out?", "text", { defaultValue: "Me" }),
      FIELD("decision_date", "When was the decision made?", "date", { defaultToday: true }),
      FIELD("review_date", "When should you look at this decision again?", "date", { defaultTodayOffset: 30 }),
      FIELD("next_action", "What should happen because of this decision?", "text"),
      FIELD("related", "Which project, person, or issue does this affect?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "issue", group: "Plans and choices", label: "A problem that needs attention", icon: "alert-triangle",
    hint: "Describe what is wrong, how serious it is, and what you will do next.",
    folder: FOLDERS.issues,
    fields: [
      FIELD("title", "What is the problem?", "text", { required: true }),
      FIELD("details", "What happened?", "textarea"),
      FIELD("severity", "How serious is it?", "select", { options: PRIORITY_OPTIONS, defaultValue: "normal" }),
      FIELD("owner", "Who is handling it?", "text", { defaultValue: "Me" }),
      FIELD("next_action", "What is the next step to resolve it?", "text"),
      FIELD("due_date", "When should it be resolved or checked again?", "date"),
      FIELD("related", "Which people, projects, or groups are involved?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "risk", group: "Plans and choices", label: "Something that could go wrong", icon: "shield-alert",
    hint: "Think ahead, record what could happen, and decide how to reduce the risk.",
    folder: FOLDERS.risks,
    fields: [
      FIELD("title", "What could go wrong?", "text", { required: true }),
      FIELD("impact", "What would happen if it did?", "textarea"),
      FIELD("likelihood", "How likely is it?", "select", { options: [
        { value: "high", label: "Likely" }, { value: "medium", label: "Possible" }, { value: "low", label: "Unlikely" },
      ], defaultValue: "medium" }),
      FIELD("severity", "How serious would the result be?", "select", { options: PRIORITY_OPTIONS, defaultValue: "normal" }),
      FIELD("mitigation", "What can I do to reduce the risk?", "textarea"),
      FIELD("owner", "Who will keep an eye on it?", "text", { defaultValue: "Me" }),
      FIELD("next_review", "When should I check it again?", "date", { defaultTodayOffset: 7 }),
      FIELD("related", "Which project, event, or responsibility could be affected?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "resource", group: "Plans and choices", label: "A resource I need or have", icon: "wallet",
    hint: "Keep track of money, time, equipment, tools, or other useful resources.",
    folder: FOLDERS.resourcesFinances,
    fields: [
      FIELD("title", "What is this resource?", "text", { required: true }),
      FIELD("resource_kind", "What kind of resource is it?", "select", { options: [
        { value: "money", label: "Money" }, { value: "time", label: "Time" }, { value: "equipment", label: "Equipment or tools" },
        { value: "people", label: "People or skills" }, { value: "other", label: "Something else" },
      ], defaultValue: "other" }),
      FIELD("amount", "How much is available or needed?", "text"),
      FIELD("availability", "Is it available, needed, or limited?", "text"),
      FIELD("owner", "Who looks after it?", "text", { defaultValue: "Me" }),
      FIELD("portfolio", "Which part of life does it support?", "select", { options: TERRITORY_OPTIONS }),
      FIELD("related", "Which projects or responsibilities use it?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "goal", group: "Plans and choices", label: "A goal or outcome", icon: "flag",
    hint: "Describe the result you are working toward and how you will know you reached it.",
    folder: `${FOLDERS.portfolio}/d-development-and-creation`,
    fields: [
      FIELD("title", "What do I want to achieve?", "text", { required: true }),
      FIELD("outcome", "What will be different when I reach it?", "textarea"),
      FIELD("measure", "How will I measure progress?", "text"),
      FIELD("target_date", "When would I like to reach it?", "date"),
      FIELD("priority", "How important is this goal?", "select", { options: PRIORITY_OPTIONS, defaultValue: "normal" }),
      FIELD("portfolio", "Which part of life does it belong to?", "select", { options: TERRITORY_OPTIONS }),
      FIELD("next_action", "What is one step I can take?", "text"),
    ],
  },
  {
    id: "opportunity", group: "Plans and choices", label: "An opportunity to consider", icon: "lightbulb",
    hint: "Keep promising ideas visible without feeling that you must act on all of them.",
    folder: FOLDERS.opportunities,
    fields: [
      FIELD("title", "What is the opportunity?", "text", { required: true }),
      FIELD("potential", "Why might this be worth pursuing?", "textarea"),
      FIELD("source", "Where did it come from?", "text"),
      FIELD("portfolio", "Which part of life does it relate to?", "select", { options: TERRITORY_OPTIONS }),
      FIELD("owner", "Who will look into it?", "text", { defaultValue: "Me" }),
      FIELD("next_action", "What is the next small step?", "text"),
      FIELD("review_date", "When should I decide whether to pursue it?", "date", { defaultTodayOffset: 14 }),
    ],
  },
  {
    id: "meeting", group: "People and groups", label: "Meeting notes", icon: "messages-square",
    hint: "Record what was discussed, what people promised, and what was decided.",
    folder: FOLDERS.meetings,
    fields: [
      FIELD("title", "What was the meeting about?", "text", { required: true }),
      FIELD("meeting_date", "When did it happen?", "date", { defaultToday: true }),
      FIELD("attendees", "Who was there?", "text", { help: "Enter names separated by commas." }),
      FIELD("organization", "Which group or project was it for?", "text"),
      FIELD("related", "Which projects, events, or commitments came up?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "procedure", group: "Work and responsibilities", label: "A step-by-step guide", icon: "clipboard-list",
    hint: "Write down how a task or regular activity should be done.",
    folder: FOLDERS.procedures,
    fields: [
      FIELD("title", "What is this guide for?", "text", { required: true }),
      FIELD("purpose", "When should someone use it?", "textarea"),
      FIELD("owner", "Who keeps this guide up to date?", "text", { defaultValue: "Me" }),
      FIELD("steps", "What are the steps?", "textarea", { rows: 6 }),
      FIELD("related", "Which operation or responsibility uses this guide?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "thinking", group: "Knowledge and learning", label: "A note to think something through", icon: "brain",
    hint: "Give an idea room to develop. Write freely, without needing to organize it first.",
    folder: FOLDERS.thinking,
    fields: [
      FIELD("title", "What am I thinking about?", "text", { required: true }),
      FIELD("text", "Write your thoughts here", "textarea", { rows: 6 }),
      FIELD("related", "Which project, goal, or question does this connect to?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "reference", group: "Knowledge and learning", label: "A note to keep for later", icon: "bookmark",
    hint: "Keep information you may need to find again.",
    folder: FOLDERS.references,
    fields: [
      FIELD("title", "What is this information about?", "text", { required: true }),
      FIELD("text", "Write or paste the information here", "textarea", { rows: 6 }),
      FIELD("source", "Where did this information come from?", "text"),
      FIELD("related", "Which project or area could use it?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "research", group: "Knowledge and learning", label: "A research note", icon: "book-open-check",
    hint: "Save a question, what you learned, and where the information came from.",
    folder: FOLDERS.research,
    fields: [
      FIELD("title", "What are you researching?", "text", { required: true }),
      FIELD("question", "What question are you trying to answer?", "textarea"),
      FIELD("findings", "What have you learned so far?", "textarea"),
      FIELD("sources", "Where did the information come from?", "textarea"),
      FIELD("related", "Which project or goal could use this?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "strategy", group: "Knowledge and learning", label: "A strategy or plan", icon: "route",
    hint: "Describe the direction, why it matters, and how you plan to move forward.",
    folder: `${FOLDERS.doctrine}/a-prioritization`,
    fields: [
      FIELD("title", "What is this plan about?", "text", { required: true }),
      FIELD("direction", "What direction do you want to take?", "textarea"),
      FIELD("reason", "Why is this the right direction?", "textarea"),
      FIELD("next_action", "What is the next step?", "text"),
      FIELD("review_date", "When should you review this plan?", "date", { defaultTodayOffset: 30 }),
      FIELD("related", "Which goals, projects, or opportunities does this support?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "signal", group: "Knowledge and learning", label: "Something that changed", icon: "radio-tower",
    hint: "Record new information that may affect a decision, project, or responsibility.",
    folder: FOLDERS.signals,
    fields: [
      FIELD("title", "What changed?", "text", { required: true }),
      FIELD("details", "What happened or what did you learn?", "textarea"),
      FIELD("significance", "Why does this matter?", "textarea"),
      FIELD("next_action", "Does anything need to happen because of this?", "text"),
      FIELD("related", "Which part of your work could this affect?", "text", { help: "Enter note names separated by commas." }),
    ],
  },
  {
    id: "miss", group: "Reviews", label: "Something I overlooked", icon: "flag-triangle-right",
    hint: "Write down what slipped, why it happened, and the smallest change that could catch it next time.",
    folder: FOLDERS.reviewsMisses,
    fields: [
      FIELD("what", "What did I overlook?", "text", { required: true }),
      FIELD("why", "Why did nothing remind me or bring it to my attention?", "textarea"),
      FIELD("fix", "What small change would help catch this next time?", "textarea"),
    ],
  },
  {
    id: "daily_review", group: "Reviews", label: "Today's review", icon: "sunrise",
    hint: "Take a few minutes to decide what matters today and what you must not forget.",
    folder: FOLDERS.reviewsDaily, review: true,
    fields: [
      FIELD("focus", "What is the one result that matters most today?", "textarea"),
      FIELD("changes", "What has changed since my last review?", "textarea"),
      FIELD("watch", "What should I keep an eye on?", "textarea"),
      FIELD("next", "Where should I continue next?", "textarea"),
    ],
  },
  {
    id: "weekly_review", group: "Reviews", label: "Weekly review", icon: "calendar-check",
    hint: "Look across your responsibilities, promises, projects, people, and plans.",
    folder: FOLDERS.reviewsWeekly, review: true,
    fields: [
      FIELD("week_summary", "What happened this week?", "textarea"),
      FIELD("completed", "What moved forward or was completed?", "textarea"),
      FIELD("missed", "What did I overlook or leave unfinished?", "textarea"),
      FIELD("let_go", "What can I stop, pause, or hand over?", "textarea"),
      FIELD("next_week", "What matters most next week?", "textarea"),
    ],
  },
  {
    id: "monthly_review", group: "Reviews", label: "Monthly review", icon: "calendar-range",
    hint: "Check whether your time and effort are going to the right places.",
    folder: FOLDERS.reviewsMonthly, review: true,
    fields: [
      FIELD("wins", "What went well this month?", "textarea"),
      FIELD("drift", "Which responsibilities or projects drifted?", "textarea"),
      FIELD("resources", "What resources or support do I need?", "textarea"),
      FIELD("stop", "What should I stop, pause, or change?", "textarea"),
      FIELD("direction", "Am I moving toward the right goals?", "textarea"),
    ],
  },
  {
    id: "after_action_review", group: "Reviews", label: "Review after an event or project", icon: "clipboard-check",
    hint: "Keep the useful lessons from something you have just finished.",
    folder: FOLDERS.reviewsAar, review: true,
    fields: [
      FIELD("title", "What are you reviewing?", "text", { required: true }),
      FIELD("expected", "What did we expect to happen?", "textarea"),
      FIELD("actual", "What actually happened?", "textarea"),
      FIELD("worked", "What worked well?", "textarea"),
      FIELD("change", "What should we do differently next time?", "textarea"),
    ],
  },
];

const TYPE_BY_ID = Object.fromEntries(RECORD_TYPES.map((type) => [type.id, type]));

const DASHBOARD_PAGES = [
  ["Portfolio Radar", "See your territories and the responsibilities, projects, and people connected to each one."],
  ["Attention Radar", "See critical matters, overdue work, upcoming dates, and records that have not been checked."],
  ["Commitment Control", "See what you promised, what others promised you, and what needs a follow-up."],
  ["People & Coordination", "Keep people, roles, delegated work, and pending responses connected."],
  ["Execution Control", "See active projects, tasks, ongoing activities, and upcoming events."],
  ["Strategic Command", "Review goals, opportunities, important decisions, and the direction you are taking."],
  ["Resource Control", "Keep money, time, equipment, and other limits in view."],
  ["Context Recovery", "Resume a project with its latest progress, unresolved matters, and next step."],
  ["Status Report", "See the numbers behind everything, by territory, and save them as a report note."],
];

function starterNotes() {
  return [
  [`${FOLDERS.system}/start-here.md`, `# Welcome to Tower East, KLIA 2

Tower East, KLIA 2 is your personal control tower. It helps you see what you are responsible for, what is moving, what needs attention, and where to continue.

## Open the control tower

Use the **Open the Tower East, KLIA 2 control tower** command, or click the plane icon in the left ribbon.

## Start with three actions

1. **Capture a thought.** Save something quickly. You can sort it later.
2. **Make a record.** Create a person, responsibility, project, promise, event, decision, or another kind of note.
3. **Review the radar.** Check what is overdue, upcoming, waiting, or not yet reviewed.

## Your territories

${TERRITORIES.map((t) => `- [[../${FOLDERS.portfolio}/${t.folder}/${t.folder}|${t.name}]]`).join("\n")}
`],
  [`${FOLDERS.inbox}/read-this-first.md`, `# Your inbox

Put things here before deciding where they belong.

Use **Capture a thought** to save something quickly. During a review, turn useful captures into their own notes, connect them to the right project or responsibility, or remove them when they are no longer needed.
`],
  [`${FOLDERS.reviewsMisses}/read-this-first.md`, `# Misses Log

Record anything important that slipped through, why nothing caught it, and the smallest change that would help notice the same kind of thing next time.
`],
  ];
}

/* ------------------------------ Small helpers ------------------------------ */
function pad(value) { return String(value).padStart(2, "0"); }
function dateString(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function uniqueTimestampPrefix(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}`;
}
function today() { return dateString(new Date()); }
function addDays(dateText, amount) {
  const match = String(dateText || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dateString(new Date(Date.now() + amount * DAY_MS));
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setDate(date.getDate() + amount);
  return dateString(date);
}
function dayDifference(from, to) {
  const parse = (value) => {
    const m = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  };
  const a = parse(from), b = parse(to);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) / DAY_MS) : 0;
}
function cleanDate(value) {
  if (!value) return "";
  if (value instanceof Date) return dateString(value);
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : "";
}
function plural(count, word) { return `${count} ${word}${count === 1 ? "" : "s"}`; }

/* Lowercase unique-note-creator style filename slug */
function slugify(value, fallback = "note") {
  const clean = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return clean || fallback;
}
function stripWiki(value) {
  return String(value || "")
    .replace(/^\[\[|\]\]$/g, "")
    .split("|")
    .pop()
    .trim();
}
function normalizeToken(value) {
  return stripWiki(Array.isArray(value) ? value[0] : value)
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
function normalizeType(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}
function normalizeStatus(value) {
  const raw = String(value || "active").trim().toLowerCase();
  if (!raw) return "active";
  if (["in progress", "in-progress", "open", "ongoing", "current"].includes(raw)) return "active";
  if (["waiting for", "waiting-for", "pending"].includes(raw)) return "waiting";
  if (["delegated", "assigned", "handed off", "handed-off"].includes(raw)) return "delegated";
  return raw;
}
function displayTitle(item) {
  return String(item?.fm?.title || item?.fm?.name || item?.fm?.what || item?.file?.basename || "Untitled");
}
function yamlValue(value) {
  if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(String(item))).join(", ")}]`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  /* Plain dates are written unquoted so Obsidian treats them as real dates. */
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  if (value === null || value === undefined) return "\"\"";
  return JSON.stringify(String(value));
}
function makeFrontmatter(values) {
  const lines = Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${yamlValue(value)}`);
  return `---\n${lines.join("\n")}\n---\n`;
}
function splitNames(value) {
  if (Array.isArray(value)) return value.map((x) => stripWiki(x)).filter(Boolean);
  return String(value || "").split(/[,;\n]/).map((x) => stripWiki(x)).filter(Boolean);
}
function wikiLink(name) {
  const clean = stripWiki(name);
  if (!clean) return "";
  return `[[${clean.replace(/\|/g, "\\|")}]]`;
}
function friendlyDate(value) {
  const d = cleanDate(value);
  if (!d) return "No date set";
  const todayText = today();
  const days = dayDifference(todayText, d);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days === -1) return "Yesterday";
  return d;
}
function relativeDay(value) {
  const d = cleanDate(value);
  if (!d) return "Not checked yet";
  const diff = dayDifference(today(), d); /* positive means the date is still ahead */
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff === -1) return "yesterday";
  return diff > 0 ? `in ${diff} days` : `${Math.abs(diff)} days ago`;
}
function rhythmDays(value) {
  return ({ daily: 1, weekly: 7, monthly: 30, quarterly: 90 })[String(value || "weekly").toLowerCase()] || 7;
}
function statusIsClosed(status) { return CLOSED_STATUSES.has(normalizeStatus(status)); }
function statusIsPaused(status) { return PAUSED_STATUSES.has(normalizeStatus(status)); }
function element(parent, tag, text, cls) {
  const el = parent.createEl(tag, { cls });
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}
function safePath(root, child) { return normalizePath(`${root}/${child}`); }
function timeAgo(timestamp) {
  const days = Math.max(0, Math.floor((Date.now() - timestamp) / DAY_MS));
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}
function statusLabel(condition) {
  return ({
    healthy: "Healthy",
    attention: "Needs attention",
    critical: "Critical",
    upcoming: "Upcoming",
    unreviewed: "Unreviewed",
    waiting: "Waiting",
    inactive: "Inactive",
  })[condition] || "Unreviewed";
}

function progressOf(fm) {
  const n = parseFloat(String(fm && fm.progress !== undefined && fm.progress !== null ? fm.progress : "").replace("%", ""));
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
}

/* Each note belongs to exactly one territory (or to none yet).
 * The note's own "portfolio" / "territory" field wins. The folder is only a fallback,
 * so a note can never be counted in two territories. */
function buildTerritoryIndex(rootPath) {
  const byToken = new Map();
  const add = (token, territory) => {
    const key = normalizeToken(token);
    if (key && !byToken.has(key)) byToken.set(key, territory);
  };
  for (const t of TERRITORIES) for (const token of [t.name, t.id, t.folder, ...(t.aliases || [])]) add(token, t);
  for (const t of TERRITORIES) for (const area of t.areas || []) add(area, t);
  const folders = TERRITORIES.map((t) => [safePath(rootPath, `${FOLDERS.portfolio}/${t.folder}/`), t]);
  return { byToken, folders };
}

function territoryOf(item, index) {
  const fm = (item && item.fm) || {};
  const labels = [fm.portfolio, fm.territory, fm.area, fm.portfolios, fm.territories].flat().filter(Boolean);
  let stray = "";
  for (const label of labels) {
    const hit = index.byToken.get(normalizeToken(label));
    if (hit) return { territory: hit, stray: "" };
    if (!stray) stray = stripWiki(label);
  }
  const path = String((item && item.path) || "");
  for (const [prefix, t] of index.folders) if (path.startsWith(prefix)) return { territory: t, stray: "" };
  return { territory: null, stray };
}

/* ------------------------------- Main plugin ------------------------------- */
module.exports = class AirTraffic1Plugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.applyTerritories(this.settings.territories);
    this.currentMode = "radar";
    this.snapshot = null;
    this.fileIndex = new Map();
    this.indexRootPath = "";
    this.indexReady = false;
    this.renderViewsNow = () => {
      this.snapshot = null;
      this.updateStatusBar();
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        if (leaf.view && typeof leaf.view.render === "function") leaf.view.render(true);
      }
    };
    /* The snapshot is invalidated at once (cheap); the rebuild waits until things go quiet.
     * Vault events wait 1 second so typing in a note never makes the tower redraw on every save;
     * button presses wait only a moment so the screen answers quickly. */
    const settleSlow = debounce(() => this.renderViewsNow(), 1000, true);
    const settleFast = debounce(() => this.renderViewsNow(), 350, true);
    this.refreshViews = (quick = false) => {
      this.snapshot = null;
      (quick ? settleFast : settleSlow)();
    };

    this.registerView(VIEW_TYPE, (leaf) => new ControlTowerView(leaf, this));
    this.addRibbonIcon("plane", "Open the Tower East, KLIA 2 control tower", () => this.openControlTower());

    this.addCommand({ id: "open-control-tower", name: "Open the Tower East, KLIA 2 control tower", callback: () => this.openControlTower() });
    this.addCommand({ id: "quick-capture", name: "Capture a thought quickly", callback: () => new QuickCaptureModal(this.app, this).open() });
    this.addCommand({ id: "new-record", name: "Make a new record", callback: () => new NewRecordModal(this.app, this).open() });
    this.addCommand({ id: "show-inbox", name: "Show the notes in my inbox", callback: () => this.showInbox() });
    this.addCommand({ id: "daily-review", name: "Start today's review", callback: () => new RecordFormModal(this.app, this, TYPE_BY_ID.daily_review).open() });
    this.addCommand({ id: "weekly-review", name: "Start the weekly review", callback: () => new WeeklyReviewModal(this.app, this).open() });
    this.addCommand({ id: "new-mission", name: "Create a new mission or project", callback: () => new RecordFormModal(this.app, this, TYPE_BY_ID.project).open() });
    this.addCommand({ id: "log-a-miss", name: "Log something I overlooked", callback: () => new RecordFormModal(this.app, this, TYPE_BY_ID.miss).open() });
    this.addCommand({ id: "create-person", name: "Add a person I work with", callback: () => new RecordFormModal(this.app, this, TYPE_BY_ID.person).open() });
    this.addCommand({ id: "new-decision", name: "Record a decision", callback: () => new RecordFormModal(this.app, this, TYPE_BY_ID.decision).open() });
    this.addCommand({ id: "refresh-control-tower", name: "Refresh the control tower and check its folder", callback: () => this.forceRefresh(true) });
    this.addCommand({ id: "set-up-folders", name: "Create my Tower East, KLIA 2 folders and starter notes", callback: () => this.setupVault() });
    this.addCommand({ id: "add-territory", name: "Add a new territory", callback: () => new TerritoryModal(this.app, this, null, () => this.refreshViews(true)).open() });
    this.addCommand({ id: "save-status-report", name: "Save a status report note", callback: () => this.saveReport(true) });
    this.addCommand({ id: "resume-project", name: "Resume an active project", callback: () => this.chooseProjectToResume() });

    for (const type of RECORD_TYPES) {
      if (type.id === "capture" || type.review) continue;
      this.addCommand({
        id: `new-${type.id.replace(/_/g, "-")}`,
        name: `New record: ${type.label}`,
        callback: () => new RecordFormModal(this.app, this, type).open(),
      });
    }

    this.addCommand({
      id: "check-current-record",
      name: "I checked this record and set its next check date",
      checkCallback: (checking) => this.withCurrentRecord(checking, (file) => this.markChecked(file)),
    });
    this.addCommand({
      id: "complete-current-record",
      name: "Mark this record as finished",
      checkCallback: (checking) => this.withCurrentRecord(checking, (file) => this.completeRecord(file)),
    });
    this.addCommand({
      id: "fix-current-miss",
      name: "Mark this miss as fixed",
      checkCallback: (checking) => this.withCurrentRecord(checking, (file) => this.markMissFixed(file)),
    });

    this.addSettingTab(new AirTrafficSettingsTab(this.app, this));
    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass("at1-status-bar");
    this.statusBar.onclick = () => this.openControlTower();

    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      if (file && this.isInsideRoot(file.path)) {
        this.updateFileIndex(file, "modify");
        this.refreshViews();
      }
    }));
    /* "resolved" fires after every change anywhere in the vault, so only the first one is used. */
    this.registerEvent(this.app.metadataCache.on("resolved", () => {
      if (this.firstResolveDone) return;
      this.firstResolveDone = true;
      this.refreshViews();
    }));
    for (const eventName of ["create", "modify", "delete"]) {
      this.registerEvent(this.app.vault.on(eventName, (file) => {
        if (file && this.isInsideRoot(file.path)) {
          this.updateFileIndex(file, eventName);
          this.refreshViews();
        }
      }));
    }
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if ((file && this.isInsideRoot(file.path)) || this.isInsideRoot(oldPath || "")) {
        this.updateFileIndex(file, "rename", oldPath || "");
        this.refreshViews();
      }
    }));
    this.registerEvent(this.app.workspace.on("file-open", (file) => {
      if (!file || !this.isInsideRoot(file.path)) return;
      const type = normalizeType(this.app.metadataCache.getFileCache(file)?.frontmatter?.type);
      if (type === "project" && this.settings.lastOpenedProjectPath !== file.path) {
        this.settings.lastOpenedProjectPath = file.path;
        this.saveData(this.settings);
      }
    }));

    this.app.workspace.onLayoutReady(() => {
      this.rebuildFileIndex();
      this.updateStatusBar();
      if (this.settings.showOnStart) this.openControlTower();
    });
  }

  onunload() {
    this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => leaf.detach());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /* ------------------------------ Territories ------------------------------ */
  applyTerritories(list) {
    TERRITORIES = normalizeTerritories(list);
    syncTerritoryOptions();
  }

  currentTerritories() { return TERRITORIES.map(cloneTerritory); }

  async persistTerritories(list) {
    this.settings.territories = list.map(cloneTerritory);
    this.applyTerritories(this.settings.territories);
    await this.saveSettings();
    this.refreshViews(true);
  }

  validateTerritoryName(name, exceptId = "") {
    const key = normalizeToken(name);
    if (!key) return "Please give the territory a name.";
    for (const t of TERRITORIES) {
      if (t.id === exceptId) continue;
      if ([t.name, ...(t.aliases || [])].some((x) => normalizeToken(x) === key)) return `"${t.name}" already uses that name.`;
    }
    return "";
  }

  async ensureTerritoryFiles(territory) {
    const root = this.rootPath();
    const folder = safePath(root, `${FOLDERS.portfolio}/${territory.folder}`);
    await this.ensureFolder(folder);
    const frontmatter = {
      id: `at1-portfolio-${territory.id}`,
      type: "portfolio",
      status: "active",
      name: territory.name,
      territory: territory.name,
      areas: territory.areas,
      created: today(),
    };
    const areaLines = territory.areas.length ? `## Areas I oversee\n\n${territory.areas.map((area) => `- ${area}`).join("\n")}\n\n` : "";
    const body = `# ${territory.name}\n\n> ${territory.question}\n\n${areaLines}## What is happening here?\n\n## What needs attention?\n\n## Next review\n`;
    await this.ensureFile(safePath(folder, `${territory.folder}.md`), `${makeFrontmatter(frontmatter)}\n${body}`);
  }

  async addTerritory({ name, areas, question }) {
    const list = this.currentTerritories();
    if (list.length >= MAX_TERRITORIES) return { ok: false, message: `You can have up to ${MAX_TERRITORIES} territories.` };
    const error = this.validateTerritoryName(name);
    if (error) return { ok: false, message: error };
    const clean = String(name).trim();
    const territory = {
      id: uniqueTerritoryId(list, clean),
      name: clean,
      folder: `${nextFolderLetter(list)}-${slugify(clean, "territory")}`,
      areas: parseList(areas),
      question: String(question || "").trim() || `Is "${clean}" being looked after?`,
      aliases: [],
    };
    list.push(territory);
    await this.persistTerritories(list);
    if (this.app.vault.getAbstractFileByPath(this.rootPath())) {
      try { await this.ensureTerritoryFiles(territory); } catch (error2) { console.error("Tower East could not create the territory note:", error2); }
    }
    return { ok: true, territory };
  }

  async updateTerritory(id, { name, areas, question }) {
    const list = this.currentTerritories();
    const territory = list.find((t) => t.id === id);
    if (!territory) return { ok: false, message: "That territory no longer exists." };
    const error = this.validateTerritoryName(name, id);
    if (error) return { ok: false, message: error };
    const clean = String(name).trim();
    if (normalizeToken(clean) !== normalizeToken(territory.name)) {
      /* Keep the old name as an alias so notes that still use it keep being counted here. */
      if (!territory.aliases.some((x) => normalizeToken(x) === normalizeToken(territory.name))) territory.aliases.push(territory.name);
      territory.aliases = territory.aliases.filter((x) => normalizeToken(x) !== normalizeToken(clean));
      territory.name = clean;
    }
    territory.areas = parseList(areas);
    territory.question = String(question || "").trim() || `Is "${territory.name}" being looked after?`;
    await this.persistTerritories(list);
    const file = this.app.vault.getAbstractFileByPath(safePath(this.rootPath(), `${FOLDERS.portfolio}/${territory.folder}/${territory.folder}.md`));
    if (file && file.extension === "md") {
      try {
        await this.app.fileManager.processFrontMatter(file, (fm) => {
          fm.name = territory.name;
          fm.territory = territory.name;
          fm.areas = territory.areas;
        });
      } catch (error2) { console.error("Tower East could not update the territory note:", error2); }
    }
    return { ok: true, territory };
  }

  async removeTerritory(id) {
    const list = this.currentTerritories();
    if (list.length <= 1) return { ok: false, message: "Keep at least one territory." };
    const next = list.filter((t) => t.id !== id);
    if (next.length === list.length) return { ok: false, message: "That territory no longer exists." };
    await this.persistTerritories(next);
    return { ok: true };
  }

  async moveTerritory(id, delta) {
    const list = this.currentTerritories();
    const index = list.findIndex((t) => t.id === id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= list.length) return;
    [list[index], list[target]] = [list[target], list[index]];
    await this.persistTerritories(list);
  }

  /* -------------------------------- Reporting ------------------------------- */
  buildReportMarkdown(s) {
    const now = today();
    const clean = (value) => String(value === undefined || value === null ? "" : value).replace(/[\[\]|]/g, "").trim();
    const link = (item) => `[[${item.file.basename}|${clean(displayTitle(item))}]]`;
    const cell = (value) => String(value === undefined || value === null ? "" : value).replace(/\|/g, "\\|");
    const cap = 15;
    const bullets = (items, line) => {
      if (!items.length) return ["- Nothing here right now.", ""];
      const out = items.slice(0, cap).map(line);
      if (items.length > cap) out.push(`- …and ${items.length - cap} more.`);
      out.push("");
      return out;
    };
    const dueOf = (item) => cleanDate(item.fm.due_date || item.fm.due);
    const reason = (item) => (item.condition && item.condition.reasons[0]) || item.fm.next_action || "";
    const needs = [...s.alerts.critical, ...s.alerts.attention];
    const L = [`# Status report — ${now}`, ""];

    L.push("## The numbers", "");
    L.push(`- Notes being looked after: ${s.stats.activeRecords} (${s.stats.assigned} in a territory, ${s.stats.unassigned} not placed yet)`);
    L.push(`- Need attention now: ${s.stats.needsAttention} (${s.alerts.critical.length} critical, ${s.alerts.attention.length} other)`);
    L.push(`- Overdue: ${s.stats.overdue}`);
    L.push(`- Coming up in the next ${this.settings.upcomingDays} days: ${s.alerts.upcoming.length}`);
    L.push(`- Not checked yet (missing a date, owner, or readiness check): ${s.alerts.unreviewed.length}`);
    L.push(`- Open promises: ${s.openCommitments} (${s.commitments.iOwe.length} I made, ${s.commitments.owedToMe.length} made to me)`);
    L.push(`- Active projects: ${s.stats.activeProjects}${s.stats.avgProgress === null ? "" : ` · average progress ${s.stats.avgProgress}%`}`);
    L.push(`- Paused: ${s.stats.paused}`);
    L.push(`- Inbox notes waiting: ${s.inboxCount}`);
    L.push(`- Last weekly review: ${s.lastWeeklyReview ? `${s.lastWeeklyReview} (${relativeDay(s.lastWeeklyReview)})` : "none yet"}`);
    L.push("");

    L.push("## By territory", "");
    L.push("| Territory | Status | Notes | Need attention | Upcoming | Overdue | Projects | Average progress | Paused |");
    L.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    const sum = { total: 0, alerts: 0, upcoming: 0, overdue: 0, projects: 0, paused: 0 };
    for (const t of s.territoryStats) {
      L.push(`| [[${t.folder}\\|${cell(t.name)}]] | ${statusLabel(t.condition)} | ${t.total} | ${t.alerts} | ${t.upcoming} | ${t.overdue} | ${t.projects} | ${t.avgProgress === null ? "—" : `${t.avgProgress}%`} | ${t.paused} |`);
      sum.total += t.total; sum.alerts += t.alerts; sum.upcoming += t.upcoming; sum.overdue += t.overdue; sum.projects += t.projects; sum.paused += t.paused;
    }
    const un = s.unassigned;
    L.push(`| Not placed in a territory | — | ${un.total} | ${un.alerts} | ${un.upcoming} | ${un.overdue} | ${un.projects} | ${un.avgProgress === null ? "—" : `${un.avgProgress}%`} | ${un.paused} |`);
    L.push(`| **Total** | | **${sum.total + un.total}** | **${sum.alerts + un.alerts}** | **${sum.upcoming + un.upcoming}** | **${sum.overdue + un.overdue}** | **${sum.projects + un.projects}** | | **${sum.paused + un.paused}** |`);
    L.push("");
    if (un.strays.length) {
      L.push(`Notes that name a territory that does not exist (add it, or edit the note): ${un.strays.map(([label, count]) => `${clean(label)} (${count})`).join(", ")}`, "");
    }

    L.push("## Needs you now", "");
    L.push(...bullets(needs, (item) => `- ${link(item)} — ${reason(item)}`));
    L.push("## Coming up", "");
    L.push(...bullets(s.alerts.upcoming, (item) => `- ${link(item)} — ${reason(item)}`));
    L.push("## Promises I made", "");
    L.push(...bullets(s.commitments.iOwe, (item) => `- ${link(item)} — ${clean(item.fm.person || "someone")} · ${dueOf(item) || "no date"}`));
    L.push("## Promises made to me", "");
    L.push(...bullets(s.commitments.owedToMe, (item) => `- ${link(item)} — ${clean(item.fm.person || "someone")} · ${dueOf(item) || "no date"}`));
    L.push("## Active projects", "");
    L.push(...bullets(s.projects, (item) => `- ${link(item)} — ${progressOf(item.fm)}% · ${clean(item.fm.next_action || "no next step written")}`));
    if (s.dateClusters.length) {
      L.push("## Dates with several items", "");
      for (const cluster of s.dateClusters) L.push(`- ${cluster.date}: ${cluster.items.map(link).join(", ")}`);
      L.push("");
    }
    return L.join("\n");
  }

  async saveReport(open = true) {
    if (!this.app.vault.getAbstractFileByPath(this.rootPath())) {
      new Notice("Set up your folders first, then save a report.");
      return null;
    }
    const s = this.buildSnapshot(true);
    const now = today();
    const folder = safePath(this.rootPath(), FOLDERS.reviewsReports);
    await this.ensureFolder(folder);
    const title = `${now} Status Report`;
    const path = this.uniquePath(folder, title);
    const frontmatter = { id: `at1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, type: "status_report", title, created: now, updated: now };
    const file = await this.app.vault.create(path, `${makeFrontmatter(frontmatter)}\n${this.buildReportMarkdown(s)}\n`);
    this.updateFileIndex(file, "create");
    this.refreshViews(true);
    new Notice(`Saved "${title}".`);
    if (open) await this.openFile(file);
    return file;
  }


  rootPath() {
    const raw = String(this.settings.rootFolder || DEFAULT_SETTINGS.rootFolder).replace(/\\/g, "/").trim();
    const safe = raw.split("/").filter((part) => part && part !== "." && part !== "..").join("/");
    return normalizePath(safe || DEFAULT_SETTINGS.rootFolder);
  }

  isInsideRoot(path) {
    const root = this.rootPath();
    return !!root && (path === root || String(path || "").startsWith(`${root}/`));
  }

  rebuildFileIndex() {
    const rootPath = this.rootPath();
    const root = this.app.vault.getAbstractFileByPath(rootPath);
    const next = new Map();
    if (root && Array.isArray(root.children)) {
      const walk = (folder) => {
        for (const child of folder.children || []) {
          if (Array.isArray(child.children)) walk(child);
          else if (child.extension === "md" && this.isInsideRoot(child.path)) next.set(child.path, child);
        }
      };
      walk(root);
    }
    this.fileIndex = next;
    this.indexRootPath = rootPath;
    this.indexReady = true;
    return [...next.values()];
  }

  updateFileIndex(file, eventName, oldPath = "") {
    if (!this.indexReady || this.indexRootPath !== this.rootPath()) return;
    const removePath = (path) => {
      if (!path) return;
      this.fileIndex.delete(path);
      const prefix = `${path}/`;
      for (const indexedPath of this.fileIndex.keys()) {
        if (indexedPath.startsWith(prefix)) this.fileIndex.delete(indexedPath);
      }
    };
    if (eventName === "delete") {
      removePath(file?.path);
      return;
    }
    if (eventName === "rename") {
      removePath(oldPath);
      if (file && Array.isArray(file.children)) {
        this.rebuildFileIndex();
        return;
      }
    }
    if (file && Array.isArray(file.children)) {
      if (eventName === "rename") this.rebuildFileIndex();
      return;
    }
    if (file && file.extension === "md" && this.isInsideRoot(file.path)) this.fileIndex.set(file.path, file);
    else if (file?.path) this.fileIndex.delete(file.path);
  }

  async ensureFolder(path) {
    let current = "";
    for (const part of normalizePath(path).split("/")) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        try { await this.app.vault.createFolder(current); } catch (error) { /* ignore race */ }
      }
    }
  }

  async ensureFile(path, content) {
    const normalized = normalizePath(path);
    if (this.app.vault.getAbstractFileByPath(normalized)) return this.app.vault.getAbstractFileByPath(normalized);
    await this.ensureFolder(normalized.split("/").slice(0, -1).join("/"));
    try { return await this.app.vault.create(normalized, content); }
    catch (error) {
      const existing = this.app.vault.getAbstractFileByPath(normalized);
      if (existing) return existing;
      throw error;
    }
  }

  /* Unique Note Creator style: lowercase timestamp + hyphenated slug */
  uniquePath(folder, title) {
    const stamp = uniqueTimestampPrefix();
    const slug = slugify(title, "note");
    const base = `${stamp}-${slug}`;
    let path = safePath(folder, `${base}.md`);
    let index = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = safePath(folder, `${base}-${index}.md`);
      index += 1;
    }
    return path;
  }

  getFilesInConfiguredFolder(forceRebuild = false) {
    if (forceRebuild || !this.indexReady || this.indexRootPath !== this.rootPath()) return this.rebuildFileIndex();
    return [...this.fileIndex.values()];
  }

  getCachedRecords() {
    const root = this.rootPath();
    const archivePrefix = `${root}/n-archive/`;
    const systemPrefix = `${root}/${FOLDERS.system}/`;
    const inboxPrefix = `${root}/${FOLDERS.inbox}/`;
    const allFiles = this.getFilesInConfiguredFolder();
    const records = [];
    const inbox = [];
    let lastWeeklyReview = "";

    for (const file of allFiles) {
      if (file.path.startsWith(archivePrefix) || file.path.startsWith(systemPrefix)) continue;
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
      const type = frontmatter && frontmatter.type ? normalizeType(frontmatter.type) : "";
      const status = normalizeStatus(frontmatter && frontmatter.status);
      const base = { file, fm: frontmatter || {}, path: file.path, mtime: file.stat.mtime, ctime: file.stat.ctime };

      /* One definition of "inbox" for the status bar, the review, and the report. */
      if (file.path.startsWith(inboxPrefix) && file.basename !== "read-this-first" && !statusIsClosed(status)) {
        inbox.push({ ...base, type: type || "capture", status });
      }

      if (!frontmatter || !type) continue;
      if (type === "weekly_review") {
        const reviewDate = cleanDate(frontmatter.created || frontmatter.date || frontmatter.review_date);
        if (reviewDate && reviewDate > lastWeeklyReview) lastWeeklyReview = reviewDate;
      }
      if (type === "dashboard_page" || type === "template" || type === "status_report") continue;
      records.push({ ...base, type, status });
    }
    return { records, inbox, inboxCount: inbox.length, lastWeeklyReview, fileCount: allFiles.length };
  }

  buildSnapshot(force = false) {
    if (this.snapshot && !force) return this.snapshot;
    const root = this.rootPath();
    const cached = this.getCachedRecords();
    const now = today();
    const rank = { healthy: 0, upcoming: 1, unreviewed: 2, attention: 3, critical: 4 };
    const territoryIndex = buildTerritoryIndex(root);
    const buckets = new Map(TERRITORIES.map((t) => [t.id, makeTerritoryBucket(t)]));
    const unassigned = makeTerritoryBucket({ id: "", name: "Not placed", folder: "" });
    const strays = new Map();

    const alerts = { critical: [], attention: [], upcoming: [], unreviewed: [] };
    const commitments = { iOwe: [], owedToMe: [], delegated: [], waiting: [] };
    const projects = [], tasks = [], responsibilities = [], operations = [], events = [];
    const people = [], organizations = [], roles = [], meetings = [], signals = [], knowledge = [];
    const decisions = [], issues = [], risks = [], goals = [], opportunities = [], resources = [], misses = [];
    const portfolios = [];
    const active = [];
    let overdueCount = 0;
    let pausedCount = 0;

    for (const item of cached.records) {
      const fm = item.fm;
      const status = item.status;
      const isClosed = statusIsClosed(status);
      const isPaused = statusIsPaused(status);
      const isInactive = isClosed || isPaused || status === "inactive";
      const condition = { level: isInactive ? "inactive" : "healthy", reasons: [], score: 0, overdue: false };
      item.condition = condition;

      if (item.type === "portfolio") { portfolios.push(item); continue; }
      if (NON_WORK_TYPES.has(item.type)) continue;

      /* A snooze hides ordinary alerts until its date. Critical alerts are never hidden. */
      const snoozedUntil = cleanDate(fm.snoozed_until);
      const isSnoozed = !!snoozedUntil && snoozedUntil > now;
      const addAlert = (level, reason, score) => {
        if (isSnoozed && level !== "critical") return;
        if (rank[level] > rank[condition.level]) condition.level = level;
        condition.reasons.push(reason);
        condition.score = Math.max(condition.score, score || 0);
      };

      const due = cleanDate(fm.due_date || fm.due || fm.deadline);
      const review = cleanDate(fm.next_review || fm.review_date || fm.target_date);
      const owner = String(fm.owner || fm.accountable || fm.assignee || "").trim();
      const priority = String(fm.priority || fm.severity || "normal").trim().toLowerCase();
      const isExplicitCritical = priority === "critical";
      const soon = addDays(now, this.settings.upcomingDays);

      if (!isInactive) {
        if (item.type === "responsibility") responsibilities.push(item);

        if (["responsibility", "operation"].includes(item.type)) {
          if (!review) addAlert("unreviewed", "There is no next check date.", 24);
          else if (review <= now) {
            const overdue = Math.max(0, dayDifference(review, now));
            if (isExplicitCritical && overdue >= 3) {
              addAlert("critical", `Critical item: check was due ${plural(overdue, "day")} ago.`, 92 + overdue);
            } else {
              addAlert("attention", overdue > 0 ? `The next check was due ${plural(overdue, "day")} ago.` : "It is time to check this.", 55 + overdue);
            }
          }
          if (!owner) addAlert("unreviewed", "No one is named as the owner.", 20);
        }

        if (item.type === "project") {
          projects.push(item);
          if (!String(fm.next_action || "").trim()) addAlert("attention", "There is no next step written down.", 42);
          const quietDays = Math.floor((Date.now() - item.mtime) / DAY_MS);
          if (quietDays >= this.settings.quietDays) addAlert("attention", `Nothing has changed for ${plural(quietDays, "day")}.`, 30 + quietDays);
          if (!owner) addAlert("unreviewed", "No project owner is named.", 18);
          if (review && review <= now) addAlert("attention", "The project is due for a progress check.", 45);
          if (due && due < now) {
            const late = dayDifference(due, now);
            condition.overdue = true;
            if (isExplicitCritical || late >= 14) addAlert("critical", `Project deadline passed ${plural(late, "day")} ago.`, 88 + late);
            else addAlert("attention", `Project deadline passed ${plural(late, "day")} ago.`, 64 + late);
          } else if (due && due <= soon) {
            addAlert("upcoming", `The project is due ${friendlyDate(due).toLowerCase()}.`, 46);
          }
        }

        if (item.type === "task") {
          tasks.push(item);
          if (status === "waiting" || status === "delegated") {
            commitments.delegated.push(item);
            if (status === "waiting") commitments.waiting.push(item);
          }
          if (due && due < now) {
            const late = dayDifference(due, now);
            condition.overdue = true;
            if (isExplicitCritical) addAlert("critical", `Critical task is ${plural(late, "day")} overdue.`, 95 + late);
            else addAlert("attention", `This task is ${plural(late, "day")} overdue.`, 68 + late);
          } else if (due && due <= soon) {
            addAlert("upcoming", `This task is due ${friendlyDate(due).toLowerCase()}.`, 50 - Math.max(0, dayDifference(now, due)));
          }
          if (!owner) addAlert("unreviewed", "No one is named to do this task.", 16);
        }

        if (item.type === "commitment") {
          const direction = String(fm.direction || "i-owe").trim().toLowerCase();
          const person = String(fm.person || "someone").trim();
          if (due && due < now) condition.overdue = true;
          if (direction === "owed-to-me" || direction === "owed_to_me") {
            commitments.owedToMe.push(item);
            if (status === "waiting") commitments.waiting.push(item);
            if (due && due < now) {
              const late = dayDifference(due, now);
              addAlert("attention", `${person} said this would be done ${plural(late, "day")} ago.`, 70 + late);
            } else if (!due) {
              const age = Math.max(0, Math.floor((Date.now() - item.ctime) / DAY_MS));
              if (age >= this.settings.waitingDays) addAlert("attention", `You have been waiting on ${person} for ${plural(age, "day")}.`, 35 + age);
              else addAlert("unreviewed", "There is no agreed date for this promise.", 16);
            } else if (due <= soon) {
              addAlert("upcoming", `${person} is expected to do this ${friendlyDate(due).toLowerCase()}.`, 44);
            }
          } else {
            commitments.iOwe.push(item);
            if (due && due < now) {
              const late = dayDifference(due, now);
              addAlert("critical", `You promised ${person} this. It is ${plural(late, "day")} overdue.`, 100 + late);
            } else if (due && due <= addDays(now, 3)) {
              addAlert("upcoming", `You promised ${person} this. It is due ${friendlyDate(due).toLowerCase()}.`, 80);
            } else if (!due) {
              if (review && review <= now) addAlert("attention", "It is time to check on this promise.", 40);
              else addAlert("unreviewed", "This promise has no due date.", 22);
            }
          }
        }

        if (item.type === "event") {
          events.push(item);
          const eventDate = cleanDate(fm.event_date || fm.due_date || fm.date);
          if (eventDate && eventDate < now) {
            condition.overdue = true;
            addAlert("attention", "This event date has passed. Check whether it is finished.", 38);
          } else if (eventDate && eventDate <= soon) {
            addAlert("upcoming", `This event is ${friendlyDate(eventDate).toLowerCase()}.`, 48);
          }
          if (!fm.readiness || String(fm.readiness).toLowerCase() === "not-checked") {
            addAlert("unreviewed", "Preparation has not been checked yet.", 24);
          }
        }

        if (item.type === "miss") {
          misses.push(item);
          addAlert("attention", "This overlooked item still needs a system fix.", 58);
        }

        if (item.type === "issue") {
          issues.push(item);
          if (isExplicitCritical) addAlert("critical", "A critical problem is still open.", 96);
          else addAlert("attention", "This problem is still open.", priority === "high" ? 60 : 52);
        }

        if (item.type === "risk") {
          risks.push(item);
          const serious = isExplicitCritical || String(fm.likelihood || "").toLowerCase() === "high";
          if (serious && !String(fm.mitigation || "").trim()) {
            addAlert("attention", "This risk is likely or serious, but no plan to reduce it is written down.", 48);
          }
          if (!review) addAlert("unreviewed", "There is no date to review this risk again.", 18);
          else if (review <= now) addAlert("attention", "This risk is due for a review.", 50);
        }

        if (item.type === "decision") {
          decisions.push(item);
          const decisionReview = cleanDate(fm.review_date || fm.next_review);
          if (!decisionReview) addAlert("unreviewed", "There is no date to look at this decision again.", 18);
          else if (decisionReview <= now) addAlert("attention", "This decision is due to be looked at again.", 42);
        }

        if (item.type === "operation") operations.push(item);
        if (item.type === "person") people.push(item);
        if (item.type === "organization") organizations.push(item);
        if (item.type === "role") roles.push(item);
        if (item.type === "meeting") meetings.push(item);
        if (item.type === "signal") signals.push(item);
        if (["research", "thinking", "reference", "strategy", "procedure"].includes(item.type)) knowledge.push(item);
        if (item.type === "goal") goals.push(item);
        if (item.type === "opportunity") opportunities.push(item);
        if (item.type === "resource") resources.push(item);
      }

      if (!isInactive && condition.level !== "healthy") alerts[condition.level].push(item);

      /* Territory bookkeeping, in the same pass. Closed notes are not counted anywhere. */
      if (isClosed) continue;
      const { territory, stray } = territoryOf(item, territoryIndex);
      item.territoryId = territory ? territory.id : null;
      const bucket = territory ? buckets.get(territory.id) : unassigned;
      if (isInactive) {
        pausedCount += 1;
        bucket.paused += 1;
        continue;
      }
      active.push(item);
      if (!territory && stray) strays.set(stray, (strays.get(stray) || 0) + 1);
      bucket.total += 1;
      if (condition.overdue) { bucket.overdue += 1; overdueCount += 1; }
      if (condition.level === "critical") bucket.critical += 1;
      else if (condition.level === "attention") bucket.attention += 1;
      else if (condition.level === "upcoming") bucket.upcoming += 1;
      else if (condition.level === "unreviewed") bucket.unreviewed += 1;
      if (item.type === "responsibility") bucket.responsibilities += 1;
      else if (item.type === "project") { bucket.projects += 1; bucket.progressSum += progressOf(fm); bucket.progressCount += 1; }
      else if (item.type === "person") bucket.people += 1;
      else if (item.type === "organization") bucket.organizations += 1;
      else if (item.type === "task") bucket.tasks += 1;
    }

    const dueKey = (item) => cleanDate(item.fm.due_date || item.fm.due) || "9999-12-31";
    for (const key of Object.keys(alerts)) {
      alerts[key].sort((a, b) => b.condition.score - a.condition.score || a.mtime - b.mtime);
    }
    projects.sort((a, b) => b.mtime - a.mtime);
    tasks.sort((a, b) => dueKey(a).localeCompare(dueKey(b)));
    commitments.iOwe.sort((a, b) => dueKey(a).localeCompare(dueKey(b)));
    commitments.owedToMe.sort((a, b) => a.ctime - b.ctime);
    const reviewKey = (item) => cleanDate(item.fm.review_date || item.fm.next_review) || "9999-12-31";
    decisions.sort((a, b) => reviewKey(a).localeCompare(reviewKey(b)));

    /* Dates that carry several items */
    const horizon = addDays(now, this.settings.upcomingDays);
    const conflictMap = new Map();
    const pushDated = (item, date) => {
      if (!date || date < now || date > horizon) return;
      if (!conflictMap.has(date)) conflictMap.set(date, []);
      conflictMap.get(date).push(item);
    };
    for (const item of tasks) pushDated(item, cleanDate(item.fm.due_date || item.fm.due));
    for (const item of commitments.iOwe) pushDated(item, cleanDate(item.fm.due_date || item.fm.due));
    for (const item of commitments.owedToMe) pushDated(item, cleanDate(item.fm.due_date || item.fm.due));
    for (const item of events) pushDated(item, cleanDate(item.fm.event_date || item.fm.due_date || item.fm.date));
    for (const item of projects) pushDated(item, cleanDate(item.fm.due_date || item.fm.due));
    const dateClusters = [...conflictMap.entries()]
      .filter(([, items]) => items.length > 1)
      .map(([date, items]) => ({ date, items }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const finishBucket = (b) => {
      b.alerts = b.critical + b.attention;
      b.avgProgress = b.progressCount ? Math.round(b.progressSum / b.progressCount) : null;
      if (!b.total) b.condition = "unreviewed";
      else if (b.critical) b.condition = "critical";
      else if (b.attention) b.condition = "attention";
      else if (b.unreviewed) b.condition = "unreviewed";
      else if (b.upcoming) b.condition = "upcoming";
      else b.condition = "healthy";
      return b;
    };
    const territoryStats = TERRITORIES.map((t) => finishBucket(buckets.get(t.id)));
    finishBucket(unassigned);
    unassigned.strays = [...strays.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

    const openCommitments = commitments.iOwe.length + commitments.owedToMe.length;
    const progressTotal = projects.reduce((sum, item) => sum + progressOf(item.fm), 0);
    this.snapshot = {
      records: cached.records,
      activeRecords: active,
      inbox: cached.inbox,
      inboxCount: cached.inboxCount,
      lastWeeklyReview: cached.lastWeeklyReview,
      fileCount: cached.fileCount,
      alerts,
      commitments,
      projects,
      tasks,
      responsibilities,
      operations,
      events,
      people,
      organizations,
      roles,
      meetings,
      signals,
      knowledge,
      decisions,
      issues,
      risks,
      misses,
      goals,
      opportunities,
      resources,
      portfolios,
      territoryStats,
      unassigned,
      dateClusters,
      openCommitments,
      stats: {
        territories: TERRITORIES.length,
        responsibilities: responsibilities.length,
        activeProjects: projects.length,
        avgProgress: projects.length ? Math.round(progressTotal / projects.length) : null,
        openCommitments,
        activeRecords: active.length,
        assigned: active.length - unassigned.total,
        unassigned: unassigned.total,
        needsAttention: alerts.critical.length + alerts.attention.length,
        overdue: overdueCount,
        paused: pausedCount,
      },
    };
    return this.snapshot;
  }

  updateStatusBar() {
    if (!this.statusBar) return;
    if (!this.settings.showStatusBar) {
      this.statusBar.setText("");
      return;
    }
    const root = this.app.vault.getAbstractFileByPath(this.rootPath());
    if (!root) {
      this.statusBar.setText("Tower East, KLIA 2 · Set up folders");
      this.statusBar.setAttr("title", "Click to open the control tower and create your folders.");
      return;
    }
    const snapshot = this.buildSnapshot();
    const flagged = snapshot.alerts.critical.length + snapshot.alerts.attention.length;
    const pieces = [flagged ? `${flagged} to check` : "No urgent alerts"];
    if (snapshot.inboxCount) pieces.push(`Inbox ${snapshot.inboxCount}`);
    const review = snapshot.lastWeeklyReview;
    if (!review || dayDifference(review, today()) >= this.settings.reviewReminderDays) pieces.push("Review due");
    this.statusBar.setText(`Tower East, KLIA 2 · ${pieces.join(" · ")}`);
    this.statusBar.setAttr("title", "Click to open your control tower.");
  }

  async openControlTower() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false) || this.app.workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    if (leaf.view && typeof leaf.view.render === "function") leaf.view.render(true);
  }

  async openFile(file) {
    if (!file) return;
    await this.app.workspace.getLeaf(false).openFile(file);
  }

  forceRefresh(rebuildIndex = false) {
    if (rebuildIndex) this.rebuildFileIndex();
    this.snapshot = null;
    this.updateStatusBar();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view && typeof leaf.view.render === "function") leaf.view.render(true);
    }
    new Notice("The control tower has been refreshed.");
  }

  async createRecord(typeId, values = {}, options = {}) {
    const type = TYPE_BY_ID[typeId];
    if (!type) throw new Error(`Unknown record type: ${typeId}`);
    const now = today();
    const title = typeId === "capture"
      ? String(values.text || "").split("\n")[0].slice(0, 65).trim() || "Quick thought"
      : typeId === "daily_review" ? `${now} Daily Review`
        : typeId === "weekly_review" ? `${now} Weekly Review`
          : typeId === "monthly_review" ? `${now.slice(0, 7)} Monthly Review`
            : typeId === "miss" ? String(values.what || "Overlooked item").trim()
              : String(values.title || type.label).trim();

    let folderPart = type.folder;
    if (type.id === "resource") {
      const kind = String(values.resource_kind || "other");
      folderPart = kind === "time" ? FOLDERS.resourcesTime
        : kind === "equipment" ? FOLDERS.resourcesTools : FOLDERS.resourcesFinances;
    }
    const folder = safePath(this.rootPath(), folderPart);
    await this.ensureFolder(folder);

    const frontmatter = {
      id: `at1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      type: type.id,
      title,
      created: now,
      updated: now,
    };

    for (const field of type.fields) {
      const value = values[field.key];
      if (value === undefined || value === null || value === "") continue;
      if (field.key === "related" || field.key === "attendees") frontmatter[field.key] = splitNames(value);
      else frontmatter[field.key] = String(value).trim();
    }

    if (type.id === "capture") frontmatter.status = "inbox";
    if (type.id === "miss") frontmatter.status = "open";
    if (["responsibility", "project", "task", "operation", "event", "organization", "opportunity", "goal", "issue", "risk", "commitment"].includes(type.id)) {
      frontmatter.status = frontmatter.status || "active";
    }
    if (type.id === "commitment") {
      frontmatter.direction = frontmatter.direction || "i-owe";
      if (frontmatter.direction === "owed-to-me" && (!values.status || values.status === "active")) frontmatter.status = "waiting";
    }
    if (type.id === "person" || type.id === "role" || type.id === "resource") {
      frontmatter.status = frontmatter.status || "active";
    }
    if (frontmatter.progress !== undefined) {
      const progress = Number(frontmatter.progress);
      frontmatter.progress = Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : 0;
    }
    if (frontmatter.portfolio) frontmatter.territory = frontmatter.portfolio;

    const body = this.buildRecordBody(type, title, values, frontmatter);
    const path = this.uniquePath(folder, title);
    const file = await this.app.vault.create(path, `${makeFrontmatter(frontmatter)}\n${body}`);
    this.updateFileIndex(file, "create");
    this.snapshot = null;
    this.updateStatusBar();
    this.refreshViews();
    if (!options.quiet) new Notice(`Created "${title}".`);
    const shouldOpen = options.open !== undefined ? options.open : (type.id !== "capture" && this.settings.openAfterCreate);
    if (shouldOpen) await this.openFile(file);
    return file;
  }

  buildRecordBody(type, title, values, frontmatter) {
    if (type.id === "capture") return `# ${title}\n\n${String(values.text || "").trim()}\n`;
    const lines = [`# ${title}`, ""];
    const skip = new Set(["title", "related", "attendees"]);
    for (const field of type.fields) {
      if (skip.has(field.key)) continue;
      const value = values[field.key];
      if (value === undefined || value === null || String(value).trim() === "") continue;
      lines.push(`## ${field.label}`, "", String(value).trim(), "");
    }
    const related = [
      ...splitNames(values.related),
      ...splitNames(values.attendees),
      ...splitNames(values.organization),
      ...splitNames(values.person),
    ];
    if (frontmatter.portfolio) related.unshift(frontmatter.portfolio);
    const uniqueRelated = [...new Set(related.map((name) => name.trim()).filter(Boolean))];
    if (uniqueRelated.length) {
      lines.push("## Related notes", "");
      for (const name of uniqueRelated) lines.push(`- ${wikiLink(name)}`);
      lines.push("");
    }
    lines.push("## Notes", "", "");
    return lines.join("\n");
  }

  async markChecked(file) {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
    const next = addDays(today(), rhythmDays(fm.review_rhythm));
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      frontmatter.last_checked = today();
      delete frontmatter.snoozed_until;
      if (normalizeType(frontmatter.type) === "decision") frontmatter.review_date = next;
      else frontmatter.next_review = next;
      frontmatter.updated = today();
    });
    new Notice(`Checked. The next check is ${next}.`);
    this.refreshViews(true);
  }

  async snooze(file, days = 3) {
    const next = addDays(today(), days);
    /* A snooze only hides ordinary alerts. It no longer touches the review schedule. */
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      frontmatter.snoozed_until = next;
      frontmatter.updated = today();
    });
    new Notice(`Okay. I will bring this back after ${next}.`);
    this.refreshViews(true);
  }

  async completeRecord(file) {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
    const type = normalizeType(fm.type);
    const archiveFolder = type === "project" ? FOLDERS.archiveProjects
      : type === "commitment" ? FOLDERS.archiveCommitments
        : type === "responsibility" ? FOLDERS.archiveResponsibilities
          : type === "decision" ? FOLDERS.archiveDecisions : FOLDERS.archiveOther;
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      frontmatter.status = "completed";
      frontmatter.completed = today();
      frontmatter.updated = today();
    });
    const destination = safePath(this.rootPath(), archiveFolder);
    await this.ensureFolder(destination);
    /* Keep the note's own name so links and its creation stamp stay recognisable. */
    let path = safePath(destination, file.name);
    for (let n = 2; this.app.vault.getAbstractFileByPath(path); n += 1) {
      path = safePath(destination, `${file.basename}-${n}.${file.extension}`);
    }
    await this.app.fileManager.renameFile(file, path);
    new Notice(`Archived "${fm.title || file.basename}".`);
    this.refreshViews(true);
  }

  async pauseRecord(file) {
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      frontmatter.status = "paused";
      frontmatter.updated = today();
    });
    new Notice("Paused. It will stay in your notes but leave the active lists.");
    this.refreshViews(true);
  }

  async markMissFixed(file) {
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      frontmatter.status = "fixed";
      frontmatter.fixed = today();
      frontmatter.updated = today();
    });
    new Notice("Marked as fixed. The lesson stays in your Misses Log.");
    this.refreshViews(true);
  }

  withCurrentRecord(checking, action) {
    const file = this.app.workspace.getActiveFile();
    if (!file || !this.isInsideRoot(file.path)) return false;
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!frontmatter || !["responsibility", "project", "operation", "decision", "commitment", "task", "miss", "event", "issue", "risk"].includes(normalizeType(frontmatter.type))) return false;
    if (!checking) action(file);
    return true;
  }

  async setupVault() {
    const root = this.rootPath();
    if (!root) {
      new Notice("Please choose a folder name in Tower East, KLIA 2 settings first.");
      return;
    }
    await this.ensureFolder(root);
    for (const part of folderParts()) await this.ensureFolder(safePath(root, part));

    for (const territory of TERRITORIES) await this.ensureTerritoryFiles(territory);

    for (const [name, description] of DASHBOARD_PAGES) {
      const slug = slugify(name);
      const path = safePath(root, `${FOLDERS.controlTower}/${slug}.md`);
      const body = `# ${name}\n\n${description}\n\nOpen the **Tower East, KLIA 2 control tower** to see the live view for this part of your work.\n`;
      await this.ensureFile(path, `${makeFrontmatter({ type: "dashboard_page", title: name, view: slug })}\n\n${body}`);
    }

    for (const [relativePath, content] of starterNotes()) {
      await this.ensureFile(safePath(root, relativePath), content);
    }

    for (const type of RECORD_TYPES) {
      if (type.id === "capture") continue;
      const sample = this.templateFor(type);
      const path = safePath(root, `${FOLDERS.templates}/${type.id.replace(/_/g, "-")}.md`);
      await this.ensureFile(path, sample);
    }

    this.snapshot = null;
    this.forceRefresh(true);
    new Notice("Tower East, KLIA 2 is ready. Open Start Here to begin.", 6000);
    const start = this.app.vault.getAbstractFileByPath(safePath(root, `${FOLDERS.system}/start-here.md`));
    if (start) await this.openFile(start);
  }

  templateFor(type) {
    const lines = ["---", `type: ${type.id}`, "status: active", "created: {{date:YYYY-MM-DD}}", "---", "", `# ${type.label}`, ""];
    for (const field of type.fields) {
      if (field.key === "title") continue;
      lines.push(`## ${field.label}`, "", "", "");
    }
    lines.push("## Related notes", "", "", "## Notes", "");
    return lines.join("\n");
  }

  showInbox() {
    const prefix = `${this.rootPath()}/${FOLDERS.inbox}/`;
    const files = this.getFilesInConfiguredFolder().filter((file) => file.path.startsWith(prefix) && file.basename !== "read-this-first");
    if (!files.length) {
      new Notice("Your Tower East, KLIA 2 inbox is empty.");
      return;
    }
    new RecordFilePicker(this.app, files, "Choose an inbox note to open").open();
  }

  async chooseProjectToResume() {
    const projects = this.buildSnapshot(true).projects;
    if (!projects.length) {
      new Notice("There are no active projects yet. Create one from the control tower.");
      return;
    }
    new RecordFilePicker(this.app, projects.map((item) => item.file), "Choose a project to resume", (file) => {
      new ResumeProjectModal(this.app, this, file).open();
    }).open();
  }
};

/* ------------------------------- Control tower ------------------------------ */
class ControlTowerView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.mode = plugin.currentMode || "radar";
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "Tower East, KLIA 2 — Control Tower"; }
  getIcon() { return "plane"; }
  async onOpen() { this.render(true); }

  render(forceSnapshot = false) {
    const p = this.plugin;
    const root = p.app.vault.getAbstractFileByPath(p.rootPath());
    const el = this.contentEl;
    const scrollTop = el.scrollTop;
    el.empty();
    el.addClass("at1-view");

    if (!root) {
      this.renderSetupScreen(el);
      return;
    }

    const snapshot = p.buildSnapshot(forceSnapshot);
    p.updateStatusBar();
    this.renderHeader(el, snapshot);
    this.renderQuickActions(el);
    this.renderModes(el);

    if (this.mode === "radar") this.renderRadar(el, snapshot);
    else if (this.mode === "priority") this.renderPriority(el, snapshot);
    else if (this.mode === "coordination") this.renderCoordination(el, snapshot);
    else if (this.mode === "strategy") this.renderStrategy(el, snapshot);
    else if (this.mode === "operations") this.renderOperations(el, snapshot);
    else if (this.mode === "recovery") this.renderRecovery(el, snapshot);
    else if (this.mode === "report") this.renderReport(el, snapshot);

    this.renderFooter(el);
    el.scrollTop = scrollTop;
  }

  renderSetupScreen(parent) {
    const wrap = element(parent, "div", undefined, "at1-setup-screen");
    const mark = wrap.createDiv({ cls: "at1-setup-mark" });
    setIcon(mark, "plane");
    element(wrap, "div", "Tower East, KLIA 2", "at1-eyebrow");
    element(wrap, "h2", "Your control tower is ready to set up.", "at1-setup-title");
    element(wrap, "p", "Create the lowercase alphabetical folders and starter notes that will hold your people, responsibilities, projects, commitments, and plans.", "at1-muted");
    const list = wrap.createDiv({ cls: "at1-setup-list" });
    [
      `Create your ${TERRITORIES.length} territories and the areas inside them.`,
      "Create alphabetical folders (a through n) for people, responsibilities, projects, events, and decisions.",
      "Name every new note with a unique timestamp and lowercase filename.",
      "Leave your existing notes and folders untouched.",
    ].forEach((line) => element(list, "div", line, "at1-setup-item"));
    const button = element(wrap, "button", "Create my Tower East, KLIA 2 folders", "at1-button at1-button-primary");
    button.onclick = () => this.plugin.setupVault();
    element(wrap, "p", `The system will be created inside: ${this.plugin.rootPath()}/`, "at1-small-muted");
  }

  renderHeader(parent, snapshot) {
    const header = parent.createDiv({ cls: "at1-header" });
    const titleRow = header.createDiv({ cls: "at1-header-top" });
    const left = titleRow.createDiv({ cls: "at1-header-title" });
    element(left, "div", "PERSONAL CONTROL TOWER", "at1-eyebrow");
    element(left, "h2", "Tower East, KLIA 2", "at1-title");
    element(left, "p", "See the whole operation. Pay attention to what needs you.", "at1-subtitle");
    const right = titleRow.createDiv({ cls: "at1-header-actions" });
    const refresh = element(right, "button", undefined, "at1-button at1-button-quiet");
    setIcon(refresh.createSpan({ cls: "at1-button-icon" }), "refresh-cw");
    element(refresh, "span", "Refresh", "at1-button-label");
    refresh.title = "Refresh the note list and update this view.";
    refresh.onclick = () => this.plugin.forceRefresh(true);
    element(header, "div", `${new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })} · LOCAL VAULT`, "at1-date-line");

    const stats = header.createDiv({ cls: "at1-stats" });
    this.stat(stats, String(snapshot.stats.territories).padStart(2, "0"), "Territories");
    this.stat(stats, String(snapshot.stats.responsibilities).padStart(2, "0"), "Responsibilities");
    this.stat(stats, String(snapshot.stats.activeProjects).padStart(2, "0"), "Active projects");
    this.stat(stats, String(snapshot.stats.openCommitments).padStart(2, "0"), "Open promises");
  }

  stat(parent, value, label) {
    const box = parent.createDiv({ cls: "at1-stat" });
    element(box, "div", value, "at1-stat-value");
    element(box, "div", label, "at1-stat-label");
  }

  renderQuickActions(parent) {
    const section = parent.createDiv({ cls: "at1-quick-actions" });
    element(section, "div", "QUICK ACTIONS", "at1-section-kicker");
    const row = section.createDiv({ cls: "at1-action-row" });
    this.actionButton(row, "Capture a thought", "zap", () => new QuickCaptureModal(this.app, this.plugin).open(), true);
    this.actionButton(row, "Create a mission", "target", () => new RecordFormModal(this.app, this.plugin, TYPE_BY_ID.project).open());
    this.actionButton(row, "Add a person", "user-round", () => new RecordFormModal(this.app, this.plugin, TYPE_BY_ID.person).open());
    this.actionButton(row, "Record a decision", "scale", () => new RecordFormModal(this.app, this.plugin, TYPE_BY_ID.decision).open());
    this.actionButton(row, "Make another kind of note", "plus", () => new NewRecordModal(this.app, this.plugin).open());
    this.actionButton(row, "Start a review", "calendar-check", () => new WeeklyReviewModal(this.app, this.plugin).open());
  }

  actionButton(parent, label, icon, callback, primary = false) {
    const button = element(parent, "button", undefined, primary ? "at1-button at1-button-primary" : "at1-button");
    setIcon(button.createSpan({ cls: "at1-button-icon" }), icon);
    element(button, "span", label, "at1-button-label");
    button.onclick = callback;
  }

  renderModes(parent) {
    const section = parent.createDiv({ cls: "at1-mode-bar" });
    const modes = [
      ["radar", "See everything", "radar"],
      ["priority", "What needs me", "list-filter"],
      ["coordination", "People & promises", "users"],
      ["strategy", "Long-term direction", "compass"],
      ["operations", "Work in progress", "settings-2"],
      ["recovery", "Pick up where I left off", "history"],
      ["report", "Numbers & report", "clipboard-list"],
    ];
    for (const [id, label, icon] of modes) {
      const button = element(section, "button", undefined, this.mode === id ? "at1-mode at1-mode-active" : "at1-mode");
      setIcon(button.createSpan({ cls: "at1-mode-icon" }), icon);
      element(button, "span", label);
      button.onclick = () => {
        this.mode = id;
        this.plugin.currentMode = id;
        this.render(false);
      };
    }
  }

  renderRadar(parent, s) {
    const layout = parent.createDiv({ cls: "at1-dashboard-grid" });
    const portfolio = this.panel(layout, "02", `The ${s.territoryStats.length} territories I oversee`, "What am I looking after?", "at1-panel-wide");
    const territoryGrid = portfolio.createDiv({ cls: "at1-territory-grid" });
    for (const territory of s.territoryStats) this.territoryCard(territoryGrid, territory);
    if (s.unassigned.total) {
      element(portfolio, "div", `${plural(s.unassigned.total, "note")} not placed in any territory yet. Open "Numbers & report" to see which names were not recognised.`, "at1-attention-note");
    }
    this.actionButton(portfolio, "Add a territory", "plus", () => new TerritoryModal(this.app, this.plugin, null, () => this.render(true)).open());
    this.linkLine(portfolio, "See the numbers behind this", "Status Report");

    const attention = this.panel(layout, "03", "What needs attention", "What needs me to step in?", "at1-panel-wide");
    const alertGrid = attention.createDiv({ cls: "at1-alert-grid" });
    this.alertSummary(alertGrid, "Critical", s.alerts.critical, "critical");
    this.alertSummary(alertGrid, "Needs attention", s.alerts.attention, "attention");
    this.alertSummary(alertGrid, "Upcoming", s.alerts.upcoming, "upcoming");
    this.alertSummary(alertGrid, "Unreviewed", s.alerts.unreviewed, "unreviewed");
    this.linkLine(attention, "Open the full attention list", "Attention Radar");

    const briefing = this.panel(layout, "04", "Executive briefing", "What should I focus on?");
    const priorities = [...s.alerts.critical, ...s.alerts.attention]
      .filter((item, index, arr) => arr.findIndex((other) => other.path === item.path) === index)
      .slice(0, 5);
    if (!priorities.length) this.emptyState(briefing, "No critical or attention items right now. Check upcoming or unreviewed items.");
    else for (const item of priorities) this.recordLine(briefing, item, item.condition?.reasons?.[0] || item.fm.next_action || "Open this note to choose the next step.");

    const coordination = this.panel(layout, "05", "People and follow-ups", "Who is involved, and who am I waiting for?");
    this.metricLine(coordination, "Waiting for", s.commitments.waiting.length, "Promises or tasks waiting for a response.");
    this.metricLine(coordination, "Delegated work", s.commitments.delegated.length, "Tasks assigned to someone else or waiting.");
    this.metricLine(coordination, "People in your records", s.people.length, "People connected to your work and commitments.");
    this.linkLine(coordination, "Open people and follow-ups", "People & Coordination");

    const projects = this.panel(layout, "06", "Active projects", "What is moving toward completion?");
    if (s.projects.length > this.plugin.settings.maxActiveProjects) {
      element(projects, "div", `You have ${s.projects.length} active projects. Consider pausing one so fewer things compete for your attention.`, "at1-attention-note");
    }
    if (!s.projects.length) this.emptyState(projects, "No active projects yet. Create a project when you have a result to work toward.");
    else for (const item of s.projects.slice(0, 7)) this.projectLine(projects, item);
    this.linkLine(projects, "Open execution control", "Execution Control");

    const recovery = this.panel(layout, "07", "Context recovery", "Where did I leave off?");
    const latest = s.projects.find((item) => item.path === this.plugin.settings.lastOpenedProjectPath) || s.projects[0];
    if (latest) {
      element(recovery, "div", "Continue where you left off", "at1-highlight-label");
      this.recordLine(recovery, latest, latest.fm.next_action || "Open the project and write down the next step.");
      element(recovery, "div", `Last changed ${timeAgo(latest.mtime)} · ${progressOf(latest.fm)}% complete`, "at1-muted-line");
    } else this.emptyState(recovery, "Your active projects will appear here with their latest progress and next step.");

    const resource = this.panel(layout, "08", "Resources I have and need", "Do I have the capacity to do this?");
    if (!s.resources.length) this.emptyState(resource, "Add a resource note when money, time, equipment, or support needs to be tracked.");
    else for (const item of s.resources.slice(0, 4)) this.recordLine(resource, item, item.fm.availability || item.fm.amount || "Open this note to see the details.");
    this.linkLine(resource, "Open resource control", "Resource Control");

    const strategy = this.panel(layout, "09", "Long-term direction", "Am I heading in the right direction?");
    const strategic = [...s.goals, ...s.opportunities, ...s.decisions].slice(0, 5);
    if (!strategic.length) this.emptyState(strategy, "Goals, opportunities, and important decisions will appear here.");
    else for (const item of strategic) this.recordLine(strategy, item, item.fm.next_action || item.fm.outcome || item.fm.potential || "Open this note to review it.");
    this.linkLine(strategy, "Open strategic command", "Strategic Command");

    const nav = this.panel(layout, "10", "Go straight to the part you need", "Open the view that answers your question.", "at1-panel-full");
    const navGrid = nav.createDiv({ cls: "at1-navigation-grid" });
    for (const [name, description] of DASHBOARD_PAGES) {
      const link = element(navGrid, "button", undefined, "at1-nav-item");
      element(link, "span", name, "at1-nav-title");
      element(link, "span", description, "at1-nav-description");
      link.onclick = () => this.setModeForPage(name);
    }
  }

  setModeForPage(name) {
    const map = {
      "Portfolio Radar": "radar", "Attention Radar": "priority", "Commitment Control": "coordination",
      "People & Coordination": "coordination", "Execution Control": "operations", "Strategic Command": "strategy",
      "Resource Control": "operations", "Context Recovery": "recovery", "Status Report": "report",
    };
    this.mode = map[name] || "radar";
    this.plugin.currentMode = this.mode;
    this.render(false);
  }

  renderPriority(parent, s) {
    const layout = parent.createDiv({ cls: "at1-dashboard-grid" });
    this.renderAlertPanel(layout, "Critical", s.alerts.critical, "critical", "Critical items, overdue promises you owe, or high-severity problems.");
    this.renderAlertPanel(layout, "Needs attention", s.alerts.attention, "attention", "These items need a decision, a follow-up, or a next step.");
    this.renderAlertPanel(layout, "Upcoming", s.alerts.upcoming, "upcoming", `Dates coming up in the next ${this.plugin.settings.upcomingDays} days.`);
    this.renderAlertPanel(layout, "Unreviewed", s.alerts.unreviewed, "unreviewed", "Missing an owner, check date, due date, or readiness check.");
    const dates = this.panel(layout, "", "Dates with several items", "Several important things share a date. Check whether the timing is realistic.", "at1-panel-full");
    if (!s.dateClusters.length) this.emptyState(dates, "No dates with several recorded items were found in the next few days.");
    else for (const cluster of s.dateClusters) {
      element(dates, "div", `${cluster.date} · ${cluster.items.length} items`, "at1-highlight-label");
      for (const item of cluster.items) this.recordLine(dates, item, item.fm.next_action || item.fm.person || item.fm.owner || item.type);
    }
    const matrix = this.panel(layout, "", "Choose what to do with your tasks", "Sort tasks by urgency and importance before deciding where your time should go.", "at1-panel-full");
    const matrixGrid = matrix.createDiv({ cls: "at1-matrix-grid" });
    const urgentBy = addDays(today(), 3);
    const dueOf = (item) => cleanDate(item.fm.due_date || item.fm.due);
    const isUrgent = (item) => String(item.fm.urgency || "").toLowerCase() === "high" || (!!dueOf(item) && dueOf(item) <= urgentBy);
    const isImportant = (item) => String(item.fm.importance || "").toLowerCase() === "high";
    const quadrants = [
      ["Do", "Urgent and important", (item) => isUrgent(item) && isImportant(item)],
      ["Schedule", "Important, but not urgent", (item) => !isUrgent(item) && isImportant(item)],
      ["Delegate", "Urgent, but less important", (item) => isUrgent(item) && !isImportant(item)],
      ["Remove or rethink", "Neither urgent nor important", (item) => !isUrgent(item) && !isImportant(item)],
    ];
    for (const [name, description, test] of quadrants) {
      const matches = s.tasks.filter(test);
      const box = matrixGrid.createDiv({ cls: "at1-matrix-quadrant" });
      element(box, "div", `${name} · ${matches.length}`, "at1-matrix-title");
      element(box, "div", description, "at1-matrix-description");
      if (!matches.length) element(box, "div", "No tasks here right now.", "at1-empty-state");
      else this.capped(box, matches, (item) => this.recordLine(box, item, dueOf(item) ? `Due ${friendlyDate(dueOf(item))}` : "No date set"), 5);
    }
    element(matrix, "div", "A task counts as urgent when it is marked urgent, or when it is overdue or due within 3 days.", "at1-muted-line");
    const misses = this.panel(layout, "", "Things I overlooked", "What happened, why it slipped, and what change could prevent it next time.", "at1-panel-full");
    if (!s.misses.length) this.emptyState(misses, "No unresolved misses are recorded. When something important slips, log it so the system can improve.");
    else for (const item of s.misses) this.alertRecord(misses, item, "attention");
  }

  renderAlertPanel(parent, title, items, kind, help) {
    const panel = this.panel(parent, "", title, help);
    if (!items.length) this.emptyState(panel, "Nothing is listed here right now.");
    else for (const item of items.slice(0, this.plugin.settings.maxItems)) this.alertRecord(panel, item, kind);
    if (items.length > this.plugin.settings.maxItems) element(panel, "div", `Showing ${this.plugin.settings.maxItems} of ${items.length}.`, "at1-muted-line");
  }

  renderCoordination(parent, s) {
    const layout = parent.createDiv({ cls: "at1-dashboard-grid" });
    const owed = this.panel(layout, "01", "Promises I made", "What have I told someone I will do?");
    if (!s.commitments.iOwe.length) this.emptyState(owed, "You have no open promises recorded here.");
    else this.capped(owed, s.commitments.iOwe, (item) => this.recordLine(owed, item, `${item.fm.person || "Someone"} · ${friendlyDate(item.fm.due_date || item.fm.due)}`));

    const waiting = this.panel(layout, "02", "Promises made to me", "What am I waiting for from someone else?");
    if (!s.commitments.owedToMe.length) this.emptyState(waiting, "You are not waiting on any recorded promises.");
    else this.capped(waiting, s.commitments.owedToMe, (item) => this.recordLine(waiting, item, `${item.fm.person || "Someone"} · ${friendlyDate(item.fm.due_date || item.fm.due)}`));

    const people = this.panel(layout, "03", "People", "Who is involved in the work I oversee?");
    if (!s.people.length) this.emptyState(people, "Create a person note to keep their role and the work you share in one place.");
    else this.capped(people, s.people, (item) => this.recordLine(people, item, item.fm.role || item.fm.organization || "Person in your network"), 12);

    const delegated = this.panel(layout, "04", "Work assigned to others", "What needs a check-in or a reply?");
    if (!s.commitments.delegated.length) this.emptyState(delegated, "No delegated or waiting tasks are showing.");
    else this.capped(delegated, s.commitments.delegated, (item) => this.recordLine(delegated, item, `Owner: ${item.fm.owner || "Not named"} · ${item.fm.next_action || "Follow up on progress."}`));

    const groups = this.panel(layout, "05", "Organizations and groups", "Which teams, companies, and communities are part of your work?");
    if (!s.organizations.length) this.emptyState(groups, "Add an organization or group to connect its people, events, and responsibilities.");
    else this.capped(groups, s.organizations, (item) => this.recordLine(groups, item, item.fm.purpose || item.fm.portfolio || "Open this note for the group details."));

    const roles = this.panel(layout, "06", "Roles and positions", "Who is responsible for each part of the work?");
    if (!s.roles.length) this.emptyState(roles, "Add a role when a position needs clear duties and an assigned person.");
    else this.capped(roles, s.roles, (item) => this.recordLine(roles, item, `${item.fm.person || "No person named"} · ${item.fm.organization || "No group linked"}`));

    const respons = this.panel(layout, "07", "Responsibilities and owners", "Is it clear who is looking after each one?", "at1-panel-full");
    if (!s.responsibilities.length) this.emptyState(respons, "Create a responsibility note for anything you need to keep an eye on over time.");
    else this.capped(respons, s.responsibilities, (item) => this.recordLine(respons, item, `Owner: ${item.fm.owner || "Not named"} · Accountable: ${item.fm.accountable || "Not named"}`));

    const meetings = this.panel(layout, "08", "Meeting notes", "What was discussed, promised, or decided?");
    if (!s.meetings.length) this.emptyState(meetings, "Meeting notes will appear here when you create them.");
    else this.capped(meetings, s.meetings, (item) => this.recordLine(meetings, item, `${friendlyDate(item.fm.meeting_date)} · ${item.fm.organization || "No group linked"}`), 8);
  }

  renderStrategy(parent, s) {
    const layout = parent.createDiv({ cls: "at1-dashboard-grid" });
    const goals = this.panel(layout, "01", "Goals and outcomes", "What results am I working toward?");
    if (!s.goals.length) this.emptyState(goals, "Add a goal when you have an outcome worth working toward.");
    else this.capped(goals, s.goals, (item) => this.recordLine(goals, item, item.fm.outcome || item.fm.measure || "Open the goal to review its target."));

    const opportunities = this.panel(layout, "02", "Opportunities", "What might be worth pursuing?");
    if (!s.opportunities.length) this.emptyState(opportunities, "Keep promising opportunities here without committing to all of them.");
    else this.capped(opportunities, s.opportunities, (item) => this.recordLine(opportunities, item, item.fm.potential || item.fm.next_action || "Needs a closer look."));

    const decisions = this.panel(layout, "03", "Decisions to revisit", "Which choices need another look? The ones due soonest come first.");
    if (!s.decisions.length) this.emptyState(decisions, "Record important choices and set a date to review them.");
    else this.capped(decisions, s.decisions, (item) => this.recordLine(decisions, item, `Review ${friendlyDate(item.fm.review_date || item.fm.next_review)}`));

    const changes = this.panel(layout, "04", "Problems, risks, and new information", "What could affect the work you are doing?");
    const watchItems = [...s.issues, ...s.risks, ...s.signals];
    if (!watchItems.length) this.emptyState(changes, "Problems, possible risks, and important changes will appear here.");
    else this.capped(changes, watchItems, (item) => this.recordLine(changes, item, item.fm.next_action || item.fm.mitigation || item.fm.significance || item.fm.details || "Open this note to decide whether anything needs to change."), 12);

    const knowledge = this.panel(layout, "05", "Research and notes to keep", "What have you learned, and what might help later?");
    if (!s.knowledge.length) this.emptyState(knowledge, "Research, thinking notes, reference notes, and written guides will appear here.");
    else this.capped(knowledge, s.knowledge, (item) => this.recordLine(knowledge, item, item.fm.question || item.fm.purpose || item.fm.direction || item.fm.source || "Open this note to read or add to it."), 12);

    const plans = this.panel(layout, "06", "Longer-term direction", "Are the different parts of life moving together?", "at1-panel-full");
    for (const territory of s.territoryStats) {
      const line = plans.createDiv({ cls: "at1-territory-line" });
      element(line, "div", territory.name, "at1-territory-name");
      element(line, "div", territory.question, "at1-territory-question");
    }
  }

  renderOperations(parent, s) {
    const layout = parent.createDiv({ cls: "at1-dashboard-grid" });
    const projects = this.panel(layout, "01", "Projects", "What has a clear finish line?");
    if (!s.projects.length) this.emptyState(projects, "Create a project when you are working toward a specific result.");
    else this.capped(projects, s.projects, (item) => this.projectLine(projects, item));

    const tasks = this.panel(layout, "02", "Tasks", "What actions need to be completed?");
    if (!s.tasks.length) this.emptyState(tasks, "No active tasks are recorded yet.");
    else this.capped(tasks, s.tasks, (item) => this.recordLine(tasks, item, `${item.fm.owner || "Owner not named"} · ${friendlyDate(item.fm.due_date || item.fm.due)}`), 20);

    const operations = this.panel(layout, "03", "Ongoing activities", "What needs to keep running?");
    if (!s.operations.length) this.emptyState(operations, "Create an ongoing activity for work that continues or repeats.");
    else this.capped(operations, s.operations, (item) => this.recordLine(operations, item, `Next check: ${friendlyDate(item.fm.next_review)} · ${item.fm.next_action || "No next step written."}`));

    const events = this.panel(layout, "04", "Events and activities", "What is coming up and is it ready?");
    if (!s.events.length) this.emptyState(events, "Add an event when a date, place, people, or preparation needs to be coordinated.");
    else this.capped(events, s.events, (item) => this.recordLine(events, item, `${friendlyDate(item.fm.event_date || item.fm.due_date)} · ${item.fm.readiness || "Not checked"}`));

    const resources = this.panel(layout, "05", "Resources and capacity", "What do I have, and what do I still need?", "at1-panel-full");
    if (!s.resources.length) this.emptyState(resources, "Track money, time, equipment, tools, or support as resource notes.");
    else this.capped(resources, s.resources, (item) => this.recordLine(resources, item, item.fm.availability || item.fm.amount || item.fm.resource_kind || "Open to see details."));
  }

  renderRecovery(parent, s) {
    const layout = parent.createDiv({ cls: "at1-dashboard-grid" });
    const latest = this.panel(layout, "01", "Pick up where you left off", "Open the last project you visited, or the one that changed most recently.", "at1-panel-full");
    if (!s.projects.length) this.emptyState(latest, "There are no active projects to resume.");
    else {
      const item = s.projects.find((project) => project.path === this.plugin.settings.lastOpenedProjectPath) || s.projects[0];
      this.recordLine(latest, item, item.fm.next_action || "Open the project and write down the next step.");
      this.metricLine(latest, "Last changed", timeAgo(item.mtime), "Based on the note's last saved time.");
      this.metricLine(latest, "Progress", `${progressOf(item.fm)}%`, "Update the progress field in the project note.");
      const button = element(latest, "button", "Open this project", "at1-button at1-button-primary");
      button.onclick = () => new ResumeProjectModal(this.app, this.plugin, item.file).open();
    }

    const open = this.panel(layout, "02", "Still open", "What remains unfinished?");
    const openItems = [...s.alerts.critical, ...s.alerts.attention]
      .filter((item, index, arr) => arr.findIndex((x) => x.path === item.path) === index).slice(0, 10);
    if (!openItems.length) this.emptyState(open, "No critical or attention items are open.");
    else for (const item of openItems) this.recordLine(open, item, item.condition?.reasons?.[0] || item.fm.next_action || "Open to check the current situation.");

    const reviews = this.panel(layout, "03", "Last review", "When did I last step back and look at the whole picture?");
    const lastReview = s.lastWeeklyReview;
    this.metricLine(reviews, "Weekly review", lastReview ? `${lastReview} · ${relativeDay(lastReview)}` : "No weekly review yet", "A regular review helps catch work that has drifted.");
    const reviewButton = element(reviews, "button", "Start the weekly review", "at1-button at1-button-primary");
    reviewButton.onclick = () => new WeeklyReviewModal(this.app, this.plugin).open();

    const inbox = this.panel(layout, "04", "Inbox", "What have I captured but not sorted yet?");
    this.metricLine(inbox, "Waiting to be sorted", s.inboxCount, "Quick thoughts stay here until you decide where they belong.");
    const inboxButton = element(inbox, "button", "Open my inbox", "at1-button");
    inboxButton.onclick = () => this.plugin.showInbox();
  }

  capped(panel, items, render, cap = LIST_CAP) {
    for (const item of items.slice(0, cap)) render(item);
    if (items.length > cap) element(panel, "div", `Showing ${cap} of ${items.length}. Open the notes themselves to see the rest.`, "at1-muted-line");
  }

  renderReport(parent, s) {
    const layout = parent.createDiv({ cls: "at1-dashboard-grid" });
    const st = s.stats;

    const nums = this.panel(layout, "01", "The numbers", "Counted from your notes right now. Every figure below adds up to these.");
    this.metricLine(nums, "Notes being looked after", st.activeRecords, `${st.assigned} in a territory · ${st.unassigned} not placed yet.`);
    this.metricLine(nums, "Need attention now", st.needsAttention, `${s.alerts.critical.length} critical · ${s.alerts.attention.length} other.`);
    this.metricLine(nums, "Overdue", st.overdue, "Past their due date, including snoozed items.");
    this.metricLine(nums, "Coming up", s.alerts.upcoming.length, `Within the next ${this.plugin.settings.upcomingDays} days.`);
    this.metricLine(nums, "Not checked yet", s.alerts.unreviewed.length, "Missing a date, an owner, or a readiness check.");
    this.metricLine(nums, "Open promises", s.openCommitments, `${s.commitments.iOwe.length} I made · ${s.commitments.owedToMe.length} made to me.`);
    this.metricLine(nums, "Active projects", st.activeProjects, st.avgProgress === null ? "No projects yet." : `Average progress ${st.avgProgress}%.`);
    this.metricLine(nums, "Paused", st.paused, "Kept in your notes, left out of the active counts.");
    this.metricLine(nums, "Inbox", s.inboxCount, "Captured thoughts not sorted yet.");
    this.metricLine(nums, "Last weekly review", s.lastWeeklyReview ? `${s.lastWeeklyReview} · ${relativeDay(s.lastWeeklyReview)}` : "None yet", "");

    const terr = this.panel(layout, "02", "By territory", "How each part of life is doing.", "at1-panel-wide");
    for (const t of s.territoryStats) {
      const progress = t.avgProgress === null ? "" : ` · ${t.avgProgress}% average progress`;
      this.metricLine(terr, t.name, statusLabel(t.condition), `${t.total} notes · ${t.alerts} need attention · ${t.overdue} overdue · ${t.projects} projects${progress} · ${t.paused} paused`);
    }
    if (s.unassigned.total || s.unassigned.paused) {
      const named = s.unassigned.strays.length ? ` Named but not found: ${s.unassigned.strays.map(([label, count]) => `${label} (${count})`).join(", ")}.` : "";
      this.metricLine(terr, "Not placed in a territory", s.unassigned.total, `${s.unassigned.alerts} need attention · ${s.unassigned.overdue} overdue.${named}`);
    }
    const save = element(terr, "button", "Save this as a report note", "at1-button at1-button-primary");
    save.onclick = () => this.plugin.saveReport(true);

    const top = this.panel(layout, "03", "Needs you most", "The highest-scoring critical and attention items.", "at1-panel-full");
    const needs = [...s.alerts.critical, ...s.alerts.attention].sort((a, b) => b.condition.score - a.condition.score).slice(0, this.plugin.settings.maxItems);
    if (!needs.length) this.emptyState(top, "Nothing is critical or needs attention right now.");
    else for (const item of needs) this.recordLine(top, item, item.condition.reasons[0] || item.fm.next_action || "Open this note.");
  }

  territoryCard(parent, territory) {
    const card = parent.createDiv({ cls: `at1-territory-card at1-state-${territory.condition}` });
    const top = card.createDiv({ cls: "at1-territory-card-top" });
    element(top, "div", territory.name, "at1-territory-name");
    element(top, "span", statusLabel(territory.condition), `at1-state-label at1-state-label-${territory.condition}`);
    if (territory.areas.length) element(card, "div", territory.areas.join(" · "), "at1-territory-areas");
    const counts = card.createDiv({ cls: "at1-territory-counts" });
    element(counts, "span", `${territory.total} notes`);
    element(counts, "span", `${territory.responsibilities} responsibilities`);
    element(counts, "span", `${territory.projects} projects`);
    element(counts, "span", `${territory.people} people`);
    if (territory.alerts) element(counts, "span", `${territory.alerts} need attention`);
  }

  alertRecord(parent, item, kind) {
    const row = parent.createDiv({ cls: `at1-record-row at1-record-${kind}` });
    const main = row.createDiv({ cls: "at1-record-main" });
    const link = element(main, "button", displayTitle(item), "at1-record-title");
    link.onclick = () => this.plugin.openFile(item.file);
    element(main, "div", item.condition.reasons.join(" "), "at1-record-description");
    const actions = row.createDiv({ cls: "at1-record-actions" });
    const mini = (label, run) => {
      const button = element(actions, "button", label, "at1-mini-button");
      button.onclick = async (event) => { event.stopPropagation(); await run(); };
    };
    const type = item.type;
    const file = item.file;
    if (type === "miss") mini("Mark fixed", () => this.plugin.markMissFixed(file));
    else if (["responsibility", "operation", "project", "decision", "risk"].includes(type)) mini("I checked this", () => this.plugin.markChecked(file));
    if (["task", "event", "commitment"].includes(type)) mini("Mark finished", () => this.plugin.completeRecord(file));
    if (type === "issue") mini("Mark solved", () => this.plugin.completeRecord(file));
    /* Critical items cannot be snoozed: they stay visible until the real problem is dealt with. */
    const snoozable = ["responsibility", "operation", "project", "decision", "commitment", "risk", "task", "event", "issue"].includes(type);
    if (snoozable && item.condition.level !== "critical") mini("Snooze 3d", () => this.plugin.snooze(file, 3));
    mini("Open", () => this.plugin.openFile(file));
  }

  panel(parent, number, title, question, extraClass = "") {
    const panel = parent.createDiv({ cls: ["at1-panel", extraClass].filter(Boolean) });
    const top = panel.createDiv({ cls: "at1-panel-heading" });
    if (number) element(top, "span", number, "at1-panel-number");
    const textWrap = top.createDiv({ cls: "at1-panel-title-wrap" });
    element(textWrap, "h3", title, "at1-panel-title");
    if (question) element(textWrap, "p", question, "at1-panel-question");
    return panel;
  }

  alertSummary(parent, title, items, kind) {
    const box = parent.createDiv({ cls: `at1-alert-summary at1-alert-${kind}` });
    const top = box.createDiv({ cls: "at1-alert-summary-top" });
    element(top, "div", title, "at1-alert-title");
    element(top, "div", String(items.length).padStart(2, "0"), "at1-alert-count");
    const text = items[0]
      ? `${displayTitle(items[0])}: ${items[0].condition.reasons[0] || "Open this note to review."}`
      : "Nothing listed right now.";
    element(box, "div", text, "at1-alert-text");
    box.onclick = () => {
      if (items[0]) this.plugin.openFile(items[0].file);
      else { this.mode = "priority"; this.render(false); }
    };
  }

  recordLine(parent, item, description) {
    const row = parent.createDiv({ cls: "at1-record-line" });
    const top = row.createDiv({ cls: "at1-record-line-top" });
    const link = element(top, "button", displayTitle(item), "at1-record-title");
    link.onclick = () => this.plugin.openFile(item.file);
    if (item.condition && item.condition.level && item.condition.level !== "healthy" && item.condition.level !== "inactive") {
      element(top, "span", statusLabel(item.condition.level), `at1-state-label at1-state-label-${item.condition.level}`);
    }
    if (description) element(row, "div", description, "at1-record-description");
  }

  projectLine(parent, item) {
    const row = parent.createDiv({ cls: "at1-project-line" });
    const top = row.createDiv({ cls: "at1-record-line-top" });
    const link = element(top, "button", displayTitle(item), "at1-record-title");
    link.onclick = () => new ResumeProjectModal(this.app, this.plugin, item.file).open();
    const progress = Math.max(0, Math.min(100, progressOf(item.fm)));
    element(top, "span", `${progress}%`, "at1-progress-number");
    const track = row.createDiv({ cls: "at1-progress-track" });
    const fill = track.createDiv({ cls: "at1-progress-fill" });
    fill.style.width = `${progress}%`;
    element(row, "div", item.fm.next_action || "No next step written yet.", "at1-record-description");
  }

  metricLine(parent, label, value, description) {
    const line = parent.createDiv({ cls: "at1-metric-line" });
    const text = line.createDiv({ cls: "at1-metric-text" });
    element(text, "div", label, "at1-metric-label");
    if (description) element(text, "div", description, "at1-metric-description");
    element(line, "div", value, "at1-metric-value");
  }

  emptyState(parent, text) { element(parent, "div", text, "at1-empty-state"); }

  linkLine(parent, label, page) {
    const button = element(parent, "button", `${label}  →`, "at1-text-link");
    button.onclick = () => this.setModeForPage(page);
  }

  renderFooter(parent) {
    const footer = parent.createDiv({ cls: "at1-footer" });
    element(footer, "span", "Markdown is the source of truth.", "at1-footer-strong");
    element(footer, "span", "Only the configured Tower East, KLIA 2 folder is used.", "at1-footer-note");
  }
}

/* --------------------------------- Modals ---------------------------------- */
class QuickCaptureModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; this.modalEl.addClass("at1-modal"); }
  onOpen() {
    const el = this.contentEl;
    this.titleEl.setText("Capture a thought");
    element(el, "p", "Write it down now. You can decide where it belongs later.", "at1-modal-help");
    const textarea = element(el, "textarea", undefined, "at1-textarea at1-capture-area");
    textarea.rows = 6;
    textarea.placeholder = "What is on your mind?";
    window.setTimeout(() => textarea.focus(), 20);
    const save = async (again) => {
      const text = textarea.value.trim();
      if (!text) { new Notice("Write something first."); return; }
      await this.plugin.createRecord("capture", { text }, { open: false, quiet: true });
      if (again) {
        textarea.value = "";
        textarea.focus();
        new Notice("Saved. Write the next thought.");
      } else {
        new Notice("Saved to your inbox.");
        this.close();
      }
    };
    textarea.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        save(false);
      }
    });
    const buttons = el.createDiv({ cls: "at1-modal-buttons" });
    const another = element(buttons, "button", "Save and add another", "at1-button");
    another.onclick = () => save(true);
    const submit = element(buttons, "button", "Save to my inbox", "at1-button at1-button-primary");
    submit.onclick = () => save(false);
    element(el, "p", "You can press Ctrl + Enter (or Cmd + Enter on a Mac) to save.", "at1-small-muted");
  }
  onClose() { this.contentEl.empty(); }
}

class NewRecordModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; this.modalEl.addClass("at1-modal at1-modal-wide"); }
  onOpen() { this.renderPicker(); }
  onClose() { this.contentEl.empty(); }

  renderPicker(filterText = "") {
    const el = this.contentEl;
    el.empty();
    this.titleEl.setText("What would you like to make?");
    element(el, "p", "Choose the kind of note that best describes what you are looking after.", "at1-modal-help");
    const search = element(el, "input", undefined, "at1-input at1-type-search");
    search.placeholder = "Find a kind of note...";
    search.value = filterText;
    const groups = [...new Set(RECORD_TYPES.filter((type) => type.id !== "capture").map((type) => type.group))];
    const list = el.createDiv({ cls: "at1-type-groups" });
    const render = () => {
      list.empty();
      const query = search.value.trim().toLowerCase();
      for (const group of groups) {
        const types = RECORD_TYPES.filter((type) => type.group === group && type.id !== "capture" && `${type.label} ${type.hint}`.toLowerCase().includes(query));
        if (!types.length) continue;
        const section = list.createDiv({ cls: "at1-type-group" });
        element(section, "h3", group, "at1-type-group-title");
        const grid = section.createDiv({ cls: "at1-type-grid" });
        for (const type of types) {
          const button = element(grid, "button", undefined, "at1-type-choice");
          setIcon(button.createSpan({ cls: "at1-type-icon" }), type.icon);
          const textWrap = button.createDiv({ cls: "at1-type-copy" });
          element(textWrap, "div", type.label, "at1-type-name");
          element(textWrap, "div", type.hint, "at1-type-hint");
          button.onclick = () => { this.close(); new RecordFormModal(this.app, this.plugin, type).open(); };
        }
      }
      if (!list.children.length) element(list, "div", "No note types match that search.", "at1-empty-state");
    };
    search.addEventListener("input", render);
    render();
    const capture = element(el, "button", "Or capture a quick thought →", "at1-text-link");
    capture.onclick = () => { this.close(); new QuickCaptureModal(this.app, this.plugin).open(); };
    window.setTimeout(() => search.focus(), 20);
  }
}

class RecordFormModal extends Modal {
  constructor(app, plugin, type) {
    super(app);
    this.plugin = plugin;
    this.type = type;
    this.modalEl.addClass("at1-modal", "at1-modal-wide");
    this.values = {};
  }

  onOpen() { this.renderForm(); }
  onClose() { this.contentEl.empty(); }

  getDefault(field) {
    if (field.defaultValue !== undefined) return String(field.defaultValue);
    if (field.defaultToday) return today();
    if (field.defaultTodayOffset !== undefined) return addDays(today(), field.defaultTodayOffset);
    return "";
  }

  renderForm() {
    const el = this.contentEl;
    el.empty();
    this.titleEl.setText(this.type.label);
    element(el, "p", this.type.hint, "at1-modal-help");
    const form = el.createDiv({ cls: "at1-record-form" });
    let firstInput = null;

    for (const field of this.type.fields) {
      const wrap = form.createDiv({ cls: field.type === "textarea" ? "at1-field at1-field-wide" : "at1-field" });
      const label = element(wrap, "label", field.label, "at1-field-label");
      if (field.required) element(label, "span", "Required", "at1-required");
      let control;
      let current = this.values[field.key] !== undefined ? this.values[field.key] : this.getDefault(field);
      /* A default such as a renamed or removed territory falls back to "Choose later". */
      if (field.type === "select" && !(field.options || []).some((o) => o.value === current)) current = "";
      if (field.type === "textarea") {
        control = element(wrap, "textarea", undefined, "at1-input at1-textarea");
        control.rows = field.rows || 3;
        control.value = current;
        control.placeholder = field.placeholder || "Write here...";
      } else if (field.type === "select") {
        control = element(wrap, "select", undefined, "at1-input at1-select");
        for (const option of field.options || []) {
          const opt = element(control, "option", option.label);
          opt.value = option.value;
        }
        control.value = current;
      } else {
        control = element(wrap, "input", undefined, "at1-input");
        control.type = field.type === "date" ? "date" : field.type === "number" ? "number" : "text";
        control.value = current;
        control.placeholder = field.placeholder || "";
        if (field.min !== undefined) control.min = String(field.min);
        if (field.max !== undefined) control.max = String(field.max);
      }
      control.addEventListener("input", () => { this.values[field.key] = control.value; });
      control.addEventListener("change", () => { this.values[field.key] = control.value; });
      if (field.help) element(wrap, "div", field.help, "at1-field-help");
      if (!firstInput && field.type !== "select") firstInput = control;
      this.values[field.key] = current;
    }

    const buttons = el.createDiv({ cls: "at1-modal-buttons" });
    const cancel = element(buttons, "button", "Cancel", "at1-button");
    cancel.onclick = () => this.close();
    const save = element(buttons, "button", "Create this note", "at1-button at1-button-primary");
    save.onclick = () => this.submit();
    if (firstInput) window.setTimeout(() => firstInput.focus(), 20);
  }

  async submit() {
    const values = { ...this.values };
    for (const field of this.type.fields) {
      if (field.required && !String(values[field.key] || "").trim()) {
        new Notice(`Please answer: ${field.label}`);
        return;
      }
    }
    this.close();
    try { await this.plugin.createRecord(this.type.id, values); }
    catch (error) { console.error("Tower East, KLIA 2 could not create the note:", error); new Notice("The note could not be created."); }
  }
}

class WeeklyReviewModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.finished = false;
    this.modalEl.addClass("at1-modal", "at1-modal-wide");
    const saved = plugin.settings.weeklyReviewState || {};
    this.state = {
      step: Number(saved.step || 0),
      handled: Array.isArray(saved.handled) ? [...saved.handled] : [],
      letGo: Array.isArray(saved.letGo) ? [...saved.letGo] : [],
      weekSummary: saved.weekSummary || "",
      completed: saved.completed || "",
      missed: saved.missed || "",
      letGoNotes: saved.letGoNotes || "",
      nextWeek: saved.nextWeek || "",
    };
  }

  onOpen() { this.render(); }
  onClose() {
    this.contentEl.empty();
    if (!this.finished) this.saveState();
  }

  saveState() {
    this.plugin.settings.weeklyReviewState = {
      ...this.state,
      handled: [...this.state.handled],
      letGo: [...this.state.letGo],
    };
    this.plugin.saveData(this.plugin.settings).catch(() => {});
  }

  getSteps(snapshot) {
    const inboxPrefix = `${this.plugin.rootPath()}/${FOLDERS.inbox}/`;
    const captures = snapshot.inbox;
    return [
      {
        title: "Sort the notes in your inbox",
        help: "Open each thought and decide where it belongs. Turn promises, tasks, and decisions into their own notes.",
        empty: "Your inbox is empty. There is nothing waiting to be sorted.",
        items: captures,
        detail: (item) => `Saved ${timeAgo(item.ctime)} · Click to open and sort.`,
        actions: [],
        openOnly: true,
      },
      {
        title: "Check what you look after",
        help: "Look at each ongoing responsibility and activity. Ask whether it is healthy and when it should be checked again.",
        empty: "There are no ongoing responsibilities or activities recorded yet.",
        items: [...snapshot.responsibilities, ...snapshot.operations],
        detail: (item) => `${item.fm.owner || item.fm.accountable || "No owner named"} · Next check: ${friendlyDate(item.fm.next_review)}`,
        actions: [
          { label: "I checked this", run: (item) => this.plugin.markChecked(item.file), primary: true },
          { label: "Snooze 7d", run: (item) => this.plugin.snooze(item.file, 7) },
        ],
      },
      {
        title: "Review the promises you made",
        help: "Check what you promised other people. Finish what is done, or open the note and write a clear next step.",
        empty: "You have no open promises recorded here.",
        items: snapshot.commitments.iOwe,
        detail: (item) => `${item.fm.person || "Someone"} · ${friendlyDate(item.fm.due_date || item.fm.due)}`,
        actions: [
          { label: "Mark finished", run: (item) => this.plugin.completeRecord(item.file), primary: true },
          { label: "Snooze 3d", run: (item) => this.plugin.snooze(item.file, 3), when: (item) => !cleanDate(item.fm.due_date || item.fm.due) },
        ],
      },
      {
        title: "Review the promises made to you",
        help: "Check what other people said they would do. Follow up when needed.",
        empty: "You are not waiting on any recorded promises.",
        items: snapshot.commitments.owedToMe,
        detail: (item) => `${item.fm.person || "Someone"} · ${friendlyDate(item.fm.due_date || item.fm.due)}`,
        actions: [
          { label: "I received it", run: (item) => this.plugin.completeRecord(item.file), primary: true },
          { label: "Snooze 3d", run: (item) => this.plugin.snooze(item.file, 3) },
        ],
      },
      {
        title: "Look at your active projects",
        help: "Every active project needs a clear next step. Update its progress and check whether it still matters.",
        empty: "You have no active projects right now.",
        items: snapshot.projects,
        detail: (item) => `${progressOf(item.fm)}% finished · ${item.fm.next_action || "No next step written yet"}`,
        actions: [
          { label: "I checked this", run: (item) => this.plugin.markChecked(item.file) },
          { label: "Pause project", run: (item) => this.pauseForReview(item) },
        ],
      },
      {
        title: "Check tasks and upcoming activities",
        help: "Look at the next actions and dates.",
        empty: "There are no active tasks or upcoming activities recorded here.",
        items: [...snapshot.tasks, ...snapshot.events],
        detail: (item) => item.type === "event"
          ? `${friendlyDate(item.fm.event_date || item.fm.due_date)} · Preparation: ${item.fm.readiness || "Not checked"}`
          : `${item.fm.owner || "No owner named"} · ${friendlyDate(item.fm.due_date || item.fm.due)}`,
        actions: [{ label: "Mark finished", run: (item) => this.plugin.completeRecord(item.file), primary: true }],
      },
      {
        title: "Learn from anything you overlooked",
        help: "Look for a small change that would make the same kind of miss easier to catch next time.",
        empty: "There are no unresolved items in your Misses Log.",
        items: snapshot.misses,
        detail: (item) => item.fm.fix || item.fm.why || "Write down what would help catch this next time.",
        actions: [{ label: "Mark fixed", run: (item) => this.plugin.markMissFixed(item.file), primary: true }],
      },
      {
        title: "Choose what you can let go of",
        help: "Pick a project to pause or stop pursuing for now. You can skip this step.",
        empty: "There are no active projects to pause.",
        items: snapshot.projects,
        detail: (item) => item.fm.next_action || "No next step written yet.",
        actions: [{ label: "Pause it", run: (item) => this.pauseForReview(item), primary: true }],
        letGoOnly: true,
      },
    ];
  }

  async pauseForReview(item) {
    await this.plugin.pauseRecord(item.file);
    const title = displayTitle(item);
    if (!this.state.letGo.includes(title)) this.state.letGo.push(title);
  }

  async runAction(item, action) {
    const key = item.path || item.file.path;
    if (this.state.handled.includes(key)) return;
    this.state.handled.push(key);
    this.saveState();
    try {
      await action.run(item);
      this.plugin.snapshot = null;
      this.render();
    } catch (error) {
      this.state.handled = this.state.handled.filter((path) => path !== key);
      this.saveState();
      new Notice("That change could not be saved.");
      this.render();
    }
  }

  renderItem(parent, item, step) {
    const path = item.path || item.file.path;
    const title = displayTitle(item);
    const handled = step.letGoOnly ? this.state.letGo.includes(title) : this.state.handled.includes(path);
    const row = parent.createDiv({ cls: handled ? "at1-review-row at1-review-row-done" : "at1-review-row" });
    const main = row.createDiv({ cls: "at1-review-row-main" });
    const open = element(main, "button", title, "at1-record-title");
    open.onclick = () => {
      this.saveState();
      this.close();
      this.plugin.openFile(item.file);
    };
    const detail = step.detail ? step.detail(item) : "";
    if (detail) element(main, "div", detail, "at1-record-description");
    const actions = row.createDiv({ cls: "at1-review-actions" });
    if (handled) {
      element(actions, "span", step.letGoOnly ? "Paused" : "Done", "at1-review-done-label");
      return;
    }
    for (const action of step.actions || []) {
      if (action.when && !action.when(item)) continue;
      const button = element(actions, "button", action.label, action.primary ? "at1-mini-button at1-mini-button-primary" : "at1-mini-button");
      button.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.runAction(item, action);
      };
    }
  }

  renderFinish(parent, snapshot) {
    const field = (labelText, key, placeholder) => {
      const wrap = parent.createDiv({ cls: "at1-review-field" });
      element(wrap, "label", labelText, "at1-field-label");
      const input = element(wrap, "textarea", undefined, "at1-input at1-textarea");
      input.rows = 2;
      input.placeholder = placeholder || "Write a few words...";
      input.value = this.state[key] || "";
      input.addEventListener("input", () => { this.state[key] = input.value; });
    };
    element(parent, "h3", "Finish this week's review", "at1-review-heading");
    element(parent, "p", "Take a final look at what happened, what you learned, and what deserves your attention next week.", "at1-modal-help");
    const left = (items) => items.filter((item) => !this.state.handled.includes(item.path || item.file.path)).length;
    const summary = parent.createDiv({ cls: "at1-review-summary" });
    const inboxPrefix = `${this.plugin.rootPath()}/${FOLDERS.inbox}/`;
    element(summary, "div", `Inbox notes still waiting: ${left(snapshot.inbox)}`, "at1-review-summary-line");
    element(summary, "div", `Promises I made still open: ${left(snapshot.commitments.iOwe)}`, "at1-review-summary-line");
    element(summary, "div", `Promises made to me still open: ${left(snapshot.commitments.owedToMe)}`, "at1-review-summary-line");
    element(summary, "div", `Active projects: ${snapshot.projects.length}`, "at1-review-summary-line");
    field("What happened this week?", "weekSummary", "The main things that happened...");
    field("What moved forward or was completed?", "completed", "Wins, progress, and finished work...");
    field("What did I overlook or leave unfinished?", "missed", "Anything I need to remember or fix...");
    field("What should I stop, pause, or hand over?", "letGoNotes", "A responsibility, project, or commitment to change...");
    field("What matters most next week?", "nextWeek", "The result I most want to move forward...");
  }

  render() {
    const snapshot = this.plugin.buildSnapshot(true);
    const steps = this.getSteps(snapshot);
    const total = steps.length + 1;
    this.state.step = Math.max(0, Math.min(Number(this.state.step || 0), total - 1));
    const el = this.contentEl;
    el.empty();
    this.titleEl.setText("Weekly review");

    const progress = el.createDiv({ cls: "at1-review-progress-wrap" });
    element(progress, "div", `Step ${this.state.step + 1} of ${total}`, "at1-review-progress-text");
    const track = progress.createDiv({ cls: "at1-review-progress-track" });
    const fill = track.createDiv({ cls: "at1-review-progress-fill" });
    fill.style.width = `${((this.state.step + 1) / total) * 100}%`;

    if (this.state.step < steps.length) {
      const step = steps[this.state.step];
      element(el, "h3", step.title, "at1-review-heading");
      element(el, "p", step.help, "at1-modal-help");
      const list = el.createDiv({ cls: "at1-review-list" });
      if (!step.items.length) element(list, "div", step.empty, "at1-empty-state");
      for (const item of step.items) this.renderItem(list, item, step);
    } else {
      this.renderFinish(el, snapshot);
    }

    const buttons = el.createDiv({ cls: "at1-modal-buttons at1-review-navigation" });
    if (this.state.step > 0) {
      const back = element(buttons, "button", "Go back", "at1-button");
      back.onclick = () => { this.state.step -= 1; this.saveState(); this.render(); };
    }
    if (this.state.step < total - 1) {
      const next = element(buttons, "button", "Next step", "at1-button at1-button-primary");
      next.onclick = () => { this.state.step += 1; this.saveState(); this.render(); };
    } else {
      const finish = element(buttons, "button", "Save this weekly review", "at1-button at1-button-primary");
      finish.onclick = () => this.completeReview(snapshot);
    }
  }

  async completeReview(snapshot) {
    const left = (items) => items.filter((item) => !this.state.handled.includes(item.path || item.file.path)).length;
    const inboxPrefix = `${this.plugin.rootPath()}/${FOLDERS.inbox}/`;
    const stillOpen = [
      `Inbox notes still waiting: ${left(snapshot.inbox)}`,
      `Promises I made still open: ${left(snapshot.commitments.iOwe)}`,
      `Promises made to me still open: ${left(snapshot.commitments.owedToMe)}`,
      `Active projects: ${snapshot.projects.length}`,
      `Unresolved items in the Misses Log: ${snapshot.misses.length}`,
    ].join("\n");
    const paused = this.state.letGo.map((name) => `- Paused: ${name}`).join("\n");
    const letGoText = [this.state.letGoNotes, paused].filter(Boolean).join("\n\n");
    try {
      await this.plugin.createRecord("weekly_review", {
        week_summary: [this.state.weekSummary, "What is still open after this review:", stillOpen].filter(Boolean).join("\n\n"),
        completed: this.state.completed,
        missed: this.state.missed,
        let_go: letGoText,
        next_week: this.state.nextWeek,
      }, { open: false, quiet: true });
      this.finished = true;
      this.plugin.settings.weeklyReviewState = null;
      await this.plugin.saveSettings();
      this.close();
      this.plugin.refreshViews(true);
      new Notice("Weekly review saved.");
    } catch (error) {
      console.error("Tower East, KLIA 2 could not save the weekly review:", error);
      new Notice("The weekly review could not be saved. Please try again.");
    }
  }
}

class RecordFilePicker extends FuzzySuggestModal {
  constructor(app, files, placeholder, onChoose) {
    super(app);
    this.files = files || [];
    this.onChoose = onChoose;
    this.setPlaceholder(placeholder);
  }
  getItems() { return this.files; }
  getItemText(file) {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return fm?.title ? `${fm.title} (${file.basename})` : file.basename;
  }
  onChooseItem(file) {
    if (this.onChoose) this.onChoose(file);
    else this.app.workspace.getLeaf(false).openFile(file);
  }
}

class ResumeProjectModal extends Modal {
  constructor(app, plugin, file) { super(app); this.plugin = plugin; this.file = file; this.modalEl.addClass("at1-modal"); }
  onOpen() {
    const fm = this.app.metadataCache.getFileCache(this.file)?.frontmatter || {};
    const el = this.contentEl;
    this.titleEl.setText(fm.title || this.file.basename);
    element(el, "p", "Here is the latest information saved in this project note.", "at1-modal-help");
    const fact = (label, value) => {
      const row = el.createDiv({ cls: "at1-resume-fact" });
      element(row, "div", label, "at1-resume-label");
      element(row, "div", value || "Not written yet", "at1-resume-value");
    };
    fact("What finished looks like", fm.outcome || fm.done_looks_like || "Not written yet");
    fact("Next step", fm.next_action);
    fact("Next important result", fm.next_milestone);
    fact("Progress", `${progressOf(fm)}%`);
    fact("Last changed", timeAgo(this.file.stat.mtime));
    fact("Next review", friendlyDate(fm.next_review));
    const buttons = el.createDiv({ cls: "at1-modal-buttons" });
    const check = element(buttons, "button", "I checked this", "at1-button");
    check.onclick = async () => { await this.plugin.markChecked(this.file); this.close(); };
    const open = element(buttons, "button", "Open project note", "at1-button at1-button-primary");
    open.onclick = () => { this.close(); this.plugin.openFile(this.file); };
  }
  onClose() { this.contentEl.empty(); }
}

class ConfirmModal extends Modal {
  constructor(app, message, confirmLabel, onConfirm) {
    super(app);
    this.message = message;
    this.confirmLabel = confirmLabel;
    this.onConfirm = onConfirm;
    this.modalEl.addClass("at1-modal");
  }
  onOpen() {
    const el = this.contentEl;
    this.titleEl.setText("Are you sure?");
    element(el, "p", this.message, "at1-modal-help");
    const buttons = el.createDiv({ cls: "at1-modal-buttons" });
    const cancel = element(buttons, "button", "Cancel", "at1-button");
    cancel.onclick = () => this.close();
    const ok = element(buttons, "button", this.confirmLabel, "at1-button at1-button-primary");
    ok.onclick = async () => { this.close(); await this.onConfirm(); };
  }
  onClose() { this.contentEl.empty(); }
}

class TerritoryModal extends Modal {
  constructor(app, plugin, existing, onDone) {
    super(app);
    this.plugin = plugin;
    this.existing = existing;
    this.onDone = onDone;
    this.modalEl.addClass("at1-modal", "at1-modal-wide");
    this.values = {
      name: existing ? existing.name : "",
      areas: existing ? existing.areas.join(", ") : "",
      question: existing ? existing.question : "",
    };
  }

  onOpen() {
    const el = this.contentEl;
    this.titleEl.setText(this.existing ? "Edit this territory" : "Add a territory");
    element(el, "p", "A territory is a big part of your life or work that you want to keep an eye on.", "at1-modal-help");
    const form = el.createDiv({ cls: "at1-record-form" });
    const add = (label, key, tag, help, placeholder) => {
      const wrap = form.createDiv({ cls: tag === "textarea" ? "at1-field at1-field-wide" : "at1-field" });
      element(wrap, "label", label, "at1-field-label");
      const control = element(wrap, tag, undefined, tag === "textarea" ? "at1-input at1-textarea" : "at1-input");
      if (tag === "textarea") control.rows = 2;
      else control.type = "text";
      control.value = this.values[key];
      control.placeholder = placeholder || "";
      control.addEventListener("input", () => { this.values[key] = control.value; });
      if (help) element(wrap, "div", help, "at1-field-help");
      return control;
    };
    const first = add("What is this territory called?", "name", "input", "", "For example: Health & Home");
    add("Which areas does it cover?", "areas", "textarea", "Separate areas with commas. Notes that mention an area are placed in this territory.", "For example: Fitness, Family home");
    add("What question should it answer?", "question", "input", "Shown on the control tower so you remember why it matters.", "For example: Am I looking after my health?");

    const buttons = el.createDiv({ cls: "at1-modal-buttons" });
    const cancel = element(buttons, "button", "Cancel", "at1-button");
    cancel.onclick = () => this.close();
    const save = element(buttons, "button", this.existing ? "Save changes" : "Add this territory", "at1-button at1-button-primary");
    save.onclick = () => this.submit();
    window.setTimeout(() => first.focus(), 20);
  }

  async submit() {
    try {
      const result = this.existing
        ? await this.plugin.updateTerritory(this.existing.id, this.values)
        : await this.plugin.addTerritory(this.values);
      if (!result.ok) { new Notice(result.message); return; }
      new Notice(this.existing ? "Territory updated." : `Added "${result.territory.name}". You can now choose it when you make a note.`);
      this.close();
      if (this.onDone) this.onDone();
    } catch (error) {
      console.error("Tower East could not save the territory:", error);
      new Notice("The territory could not be saved.");
    }
  }

  onClose() { this.contentEl.empty(); }
}

/* --------------------------------- Settings -------------------------------- */
class AirTrafficSettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const p = this.plugin;
    const settings = p.settings;
    const el = this.containerEl;
    el.empty();
    el.addClass("at1-settings");

    new Setting(el).setName("Tower East, KLIA 2 folders").setHeading();
    new Setting(el)
      .setName("Where should Tower East, KLIA 2 keep its notes?")
      .setDesc("The plugin only reads and changes notes inside this folder. Changing this setting does not move existing notes.")
      .addText((text) => text.setValue(settings.rootFolder).onChange(async (value) => {
        settings.rootFolder = value.trim() || DEFAULT_SETTINGS.rootFolder;
        await p.saveSettings();
        p.snapshot = null;
        p.updateStatusBar();
      }));
    new Setting(el)
      .setName("Create the folders and starter notes")
      .setDesc("Creates lowercase alphabetical folders, territory pages, and note templates. Existing files are never overwritten.")
      .addButton((button) => button.setButtonText("Set up Tower East, KLIA 2").setCta().onClick(() => p.setupVault()));

    new Setting(el).setName("Territories").setHeading();
    new Setting(el)
      .setName("Your territories")
      .setDesc(`Territories are the big parts of your life or work that you look after. You can have up to ${MAX_TERRITORIES}. Removing one never deletes notes. They simply show as "not placed yet".`)
      .addButton((button) => button.setButtonText("Add a territory").setCta().onClick(() => new TerritoryModal(this.app, p, null, () => this.display()).open()));
    TERRITORIES.forEach((t, index) => {
      const row = new Setting(el).setName(t.name).setDesc(t.areas.length ? t.areas.join(" · ") : "No areas listed yet.");
      row.addExtraButton((b) => b.setIcon("arrow-up").setTooltip("Move up").setDisabled(index === 0).onClick(async () => { await p.moveTerritory(t.id, -1); this.display(); }));
      row.addExtraButton((b) => b.setIcon("arrow-down").setTooltip("Move down").setDisabled(index === TERRITORIES.length - 1).onClick(async () => { await p.moveTerritory(t.id, 1); this.display(); }));
      row.addButton((b) => b.setButtonText("Edit").onClick(() => new TerritoryModal(this.app, p, t, () => this.display()).open()));
      row.addExtraButton((b) => b.setIcon("trash").setTooltip("Remove").onClick(() => {
        new ConfirmModal(this.app, `Remove "${t.name}"? Your notes stay where they are and will show as "not placed yet" until you add the territory back.`, "Remove territory", async () => {
          const result = await p.removeTerritory(t.id);
          if (!result.ok) new Notice(result.message);
          this.display();
        }).open();
      }));
    });

    new Setting(el).setName("What appears on the control tower").setHeading();
    this.slider(el, "How many alerts should I show at once?", "A short list makes it easier to choose what to do next.", "maxItems", 3, 15);
    this.slider(el, "When should a quiet project be brought to my attention?", "Based on how many days have passed since its note was last changed.", "quietDays", 7, 60);
    this.slider(el, "When should I follow up on a promise without a date?", "This applies to promises made to you that have no agreed date.", "waitingDays", 2, 21);
    this.slider(el, "How many days ahead should I show upcoming items?", "Used for task and event dates.", "upcomingDays", 3, 30);
    this.slider(el, "How many projects should I try to keep active?", "The control tower gives a gentle warning when you go over this number.", "maxActiveProjects", 3, 12);
    this.slider(el, "When should I be reminded about a weekly review?", "The status bar will show a reminder when this many days have passed.", "reviewReminderDays", 5, 21);

    new Setting(el).setName("How Tower East, KLIA 2 behaves").setHeading();
    this.toggle(el, "Open a note after I create it", "Quick thoughts always stay in your inbox without opening.", "openAfterCreate");
    this.toggle(el, "Show a short summary in the bottom bar", "For example: 2 to check · Inbox 4.", "showStatusBar");
    this.toggle(el, "Open the control tower when Obsidian starts", "Show the overview when your vault is ready.", "showOnStart");

    new Setting(el).setName("Refresh the control tower").setDesc("Recheck the Markdown notes in your Tower East, KLIA 2 folder and update the summary.")
      .addButton((button) => button.setButtonText("Refresh now").onClick(() => p.forceRefresh(true)));
  }

  slider(parent, name, description, key, min, max) {
    const p = this.plugin;
    new Setting(parent).setName(name).setDesc(description).addSlider((slider) => slider
      .setLimits(min, max, 1).setValue(p.settings[key]).setDynamicTooltip()
      .onChange(async (value) => { p.settings[key] = value; await p.saveSettings(); p.refreshViews(true); }));
  }

  toggle(parent, name, description, key) {
    const p = this.plugin;
    new Setting(parent).setName(name).setDesc(description).addToggle((toggle) => toggle
      .setValue(p.settings[key]).onChange(async (value) => { p.settings[key] = value; await p.saveSettings(); p.updateStatusBar(); }));
  }
}