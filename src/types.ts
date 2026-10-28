export type Status = 'todo' | 'doing' | 'blocked' | 'review' | 'done';

export const STATUSES: { id: Status; label: string }[] = [
  { id: 'todo', label: 'To do' },
  { id: 'doing', label: 'In progress' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'review', label: 'In review' },
  { id: 'done', label: 'Done' },
];
export const STATUS_LABEL = Object.fromEntries(STATUSES.map((s) => [s.id, s.label])) as Record<Status, string>;

export const TASK_TYPES = ['Task', 'Feature', 'Bug', 'Change request', 'Support'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const PRIORITIES = ['Low', 'Medium', 'High', 'Critical'] as const;
export type Priority = (typeof PRIORITIES)[number];

/** original = part of the agreed scope; added = raised after the plan was set (scope creep / change). */
export type Scope = 'original' | 'added';

export const ABSENCE_TYPES = ['Annual leave', 'Sick', 'Training', 'Appointment', 'Other'] as const;
export type AbsenceType = (typeof ABSENCE_TYPES)[number];

export type Role = 'owner' | 'editor' | 'viewer';
export const ROLES: Role[] = ['owner', 'editor', 'viewer'];

export interface User {
  id: string;
  username: string;
  displayName: string;
}

export interface Task {
  id: string;
  projectId: string;
  num: number;
  title: string;
  description: string;
  type: TaskType;
  status: Status;
  priority: Priority;
  /** Effort is entered as days + hours; days convert using the assignee's hours per day. */
  estDays: number;
  estHours: number;
  /** 0–100, how much of the estimate is already done. */
  progress: number;
  scope: Scope;
  blocker: string;
  blockedSince?: string;
  dependsOn: string[];
  /** Queue order. Lower = worked on first (per assignee). */
  rank: number;
  /** null = the project owner does it. */
  assigneeId: string | null;
  createdAt: string;
  startedAt?: string;
  doneAt?: string;
  /** Optional deadline for this item (falls back to the project's target date). */
  dueDate?: string;
  updatedAt?: string;
}

export interface Baseline {
  capturedAt: string;
  endDate: string | null;
  totalHours: number;
}

export interface Member {
  userId: string;
  username: string;
  displayName: string;
  role: Role;
  /** Share of this person's time (%), used in "parallel" scheduling mode. */
  allocation: number;
}

/** One row per project per day the app was opened — feeds burn-down and drift charts. */
export interface Snapshot {
  date: string;
  forecastEnd: string | null;
  remainingHours: number;
  totalHours: number;
  doneHours: number;
}

export interface Project {
  id: string;
  ownerId: string;
  key: string;
  name: string;
  color: string;
  description: string;
  startDate: string;
  targetDate: string;
  status: 'active' | 'onhold' | 'done';
  baseline?: Baseline | null;
  nextNum: number;
  myRole: Role;
  members: Member[];
  snapshots: Snapshot[];
}

export interface Holiday {
  id: string;
  date: string;
  name: string;
}

export interface Absence {
  id: string;
  start: string;
  end: string;
  /** null = whole day off; otherwise hours off on each day in the range. */
  hoursOff: number | null;
  type: AbsenceType;
  note: string;
}

export interface Settings {
  hoursPerDay: number;
  /** 0 = Sunday … 6 = Saturday */
  workDays: number[];
  /** queue: one item at a time in rank order. allocation: projects run in parallel by allocation %. */
  scheduleMode: 'queue' | 'allocation';
  /** Safety margin (%) applied to remaining effort for the "buffered" forecast. */
  contingency: number;
}

/** Anyone whose time the visible forecast depends on (you + project collaborators). */
export interface Person extends User {
  settings: Settings;
  holidays: Holiday[];
  absences: Absence[];
}

/** Work a person has in projects you can't see — included as anonymous load so forecasts stay honest. */
export interface ExternalTask {
  id: string;
  projectId: string;
  assigneeId: string;
  rank: number;
  estDays: number;
  estHours: number;
  progress: number;
}
export interface ExternalProject {
  id: string;
  startDate: string;
  allocations: Record<string, number>;
}

/** A tracked work session. end = null while the clock is running. */
export interface TimeEntry {
  id: string;
  taskId: string;
  start: string;
  end: string | null;
}

export interface TimeData {
  /** Your own sessions (last ~60 days + any running). */
  entries: TimeEntry[];
  /** Completed tracked seconds per item: yours and everyone's. */
  totals: Record<string, { mine: number; all: number }>;
  /** Everyone's completed tracked seconds per item per local day (YYYY-MM-DD). */
  worked: Record<string, Record<string, number>>;
  /** Collaborators' sessions on items you can see (last ~60 days + any running). */
  others: { taskId: string; userId: string; start: string; end: string | null }[];
  /** Everyone currently clocked in on items you can see. */
  running: { taskId: string; userId: string; start: string }[];
}

/** Your tweaks to one day's Today plan. */
export interface PlanDay {
  date: string;
  /** Taken off that day's list (the forecast gives the time to the next best item). */
  skipped: string[];
  /** "Do it later": each move places `id` right after `after`, applied in order. */
  moves: { id: string; after: string }[];
}

export interface AppData {
  me: User;
  planDays: PlanDay[];
  /** Items you've pinned to the top of your Today plan, oldest pin first. */
  pins: string[];
  /** People who can see everything you're working on. */
  managers: User[];
  /** People who made you their manager (the Team view). */
  reports: User[];
  time: TimeData;
  /** Your own calendar (shortcuts into people[me]). */
  settings: Settings;
  holidays: Holiday[];
  absences: Absence[];
  people: Person[];
  projects: Project[];
  tasks: Task[];
  external: { projects: ExternalProject[]; tasks: ExternalTask[] };
}

/** UI state the views share (filter + open editors). */
export interface UI {
  projectId: string | null;
  search: string;
  openTask(id: string): void;
  newTask(preset?: Partial<Task>): void;
  openProject(id?: string): void;
  /** Your allocation across projects; `projectId` is highlighted. */
  openAllocation(projectId?: string): void;
}
