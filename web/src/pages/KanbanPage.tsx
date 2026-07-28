import { useCallback, useEffect, useMemo, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CircleDot,
  GripVertical,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  X,
} from "lucide-react";
import { fetchJSON } from "@/lib/api";

const API = "/api/plugins/kanban";
const STORAGE_KEY = "hermes.kanban.selectedBoard";
const STATUSES = ["triage", "todo", "scheduled", "ready", "running", "blocked", "review", "done"];

interface Task {
  id: string;
  title?: string;
  body?: string;
  status: string;
  tenant?: string;
  assignee?: string;
  priority?: number;
  created_at?: number | string;
  updated_at?: number | string;
  latest_summary?: string;
  result?: string;
  diagnostics?: Diagnostic[];
  warnings?: { count?: number; highest_severity?: string };
}

interface Diagnostic { severity?: string; title?: string; detail?: string }
interface TaskComment { id: number; author?: string; body: string; created_at?: string | number }
interface TaskEvent {
  id: number;
  kind?: string;
  payload?: unknown;
  created_at?: string | number;
}
interface Attachment { id: number; filename: string; size?: number; content_type?: string }
interface TaskDetailResponse {
  task: Task;
  comments: TaskComment[];
  events: TaskEvent[];
  attachments: Attachment[];
  links: { parents: string[]; children: string[] };
  child_results: Array<Pick<Task, "id" | "title" | "status" | "latest_summary" | "result">>;
  runs: Array<{ id: number; status?: string; outcome?: string; summary?: string; error?: string; started_at?: string | number }>;
}

interface BoardColumn { name: string; tasks: Task[] }
interface Board { columns: BoardColumn[]; assignees?: string[]; tenants?: string[]; latest_event_id?: number }
interface BoardMeta { slug: string; name?: string; description?: string; counts?: Record<string, number> }

function withBoard(path: string, board: string | null) {
  if (!board) return path;
  return `${path}${path.includes("?") ? "&" : "?"}board=${encodeURIComponent(board)}`;
}

function shortId(id: string) { return id.replace(/^t_/, "").slice(0, 7).toUpperCase(); }
function relativeTime(value?: string | number) {
  if (!value) return "—";
  const date = typeof value === "number" && value < 100_000_000_000 ? new Date(value * 1000) : new Date(value);
  const delta = Date.now() - date.getTime();
  if (!Number.isFinite(delta)) return "—";
  const minutes = Math.max(0, Math.round(delta / 60000));
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}

function statusLabel(status: string) { return status === "todo" ? "Backlog" : status[0].toUpperCase() + status.slice(1); }
function taskCount(board?: Board | null) { return board?.columns.reduce((sum, column) => sum + column.tasks.length, 0) ?? 0; }
function canMoveDirectly(status: string) { return ["triage", "todo", "scheduled", "ready", "blocked"].includes(status); }

export default function KanbanPage() {
  const [boardSlug, setBoardSlug] = useState<string | null>(() => localStorage.getItem(STORAGE_KEY));
  const [boards, setBoards] = useState<BoardMeta[]>([]);
  const [board, setBoard] = useState<Board | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [assignee, setAssignee] = useState("");
  const [selected, setSelected] = useState<Task | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dispatching, setDispatching] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [nextBoard, boardResponse] = await Promise.all([
        fetchJSON<Board>(withBoard(`${API}/board`, boardSlug)),
        fetchJSON<{ boards?: BoardMeta[]; current?: string }>(withBoard(`${API}/boards`, boardSlug)),
      ]);
      const nextSlug = boardSlug ?? boardResponse.current ?? "default";
      if (nextSlug !== boardSlug) {
        setBoardSlug(nextSlug);
        localStorage.setItem(STORAGE_KEY, nextSlug);
      }
      setBoards(boardResponse.boards ?? []);
      setBoard(nextBoard);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setLoading(false); }
  }, [boardSlug]);

  useEffect(() => { void load(); }, [load]);

  const columns = useMemo(() => {
    const byName = new Map((board?.columns ?? []).map(column => [column.name, column]));
    return STATUSES.map(name => ({ name, tasks: byName.get(name)?.tasks ?? [] }));
  }, [board]);
  const visibleColumns = useMemo(() => columns.map(column => ({
    ...column,
    tasks: column.tasks.filter(task => {
      const haystack = `${task.id} ${task.title ?? ""} ${task.body ?? ""} ${task.assignee ?? ""} ${task.tenant ?? ""}`.toLowerCase();
      return (!query || haystack.includes(query.toLowerCase())) && (!assignee || task.assignee === assignee);
    }),
  })), [columns, query, assignee]);
  const alertCount = columns.flatMap(column => column.tasks).filter(task => (task.diagnostics?.length ?? 0) > 0 || (task.warnings?.count ?? 0) > 0).length;
  const runningCount = columns.find(column => column.name === "running")?.tasks.length ?? 0;

  const switchBoard = (slug: string) => {
    setBoardSlug(slug); localStorage.setItem(STORAGE_KEY, slug); setSelected(null); setQuery(""); setAssignee("");
  };
  const moveTask = async (task: Task, status: string) => {
    if (status === task.status) return;
    if (!canMoveDirectly(status)) {
      setError(`Moving a task to ${statusLabel(status)} is controlled by the worker lifecycle. Use the task inspector for supported transitions.`);
      return;
    }
    const previous = board;
    setBoard(current => current ? { ...current, columns: current.columns.map(column => {
      const stripped = column.tasks.filter(item => item.id !== task.id);
      return column.name === status ? { ...column, tasks: [{ ...task, status }, ...stripped] } : { ...column, tasks: stripped };
    }) } : current);
    try {
      await fetchJSON(withBoard(`${API}/tasks/${encodeURIComponent(task.id)}`, boardSlug), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }) });
    } catch (cause) { setBoard(previous); setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const nudgeDispatch = async () => {
    setDispatching(true);
    try { await fetchJSON(withBoard(`${API}/dispatch?max=8`, boardSlug), { method: "POST" }); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setDispatching(false); }
  };

  return <section className="min-h-0 space-y-4 pb-5 text-[var(--mc-ink,#f7f2ff)]" style={{ "--mc-ink": "#f7f2ff", "--mc-muted": "#cfc0e9", "--mc-line": "rgba(201,173,255,.22)", "--mc-surface": "rgba(35,16,58,.78)", "--mc-panel": "rgba(54,27,86,.7)", "--mc-violet": "#ae7bff", "--mc-aubergine": "#180a29" } as CSSProperties}>
    <header className="border border-[var(--mc-line)] bg-[linear-gradient(112deg,rgba(39,17,64,.97),rgba(20,9,37,.93))] px-5 py-4 shadow-[0_16px_50px_rgba(8,2,20,.28)] sm:px-6">
      <div className="flex flex-col justify-between gap-4 xl:flex-row xl:items-start">
        <div>
          <div className="flex items-center gap-2 font-mono text-[10px] font-semibold uppercase tracking-[.18em] text-violet-200"><CircleDot className="h-3.5 w-3.5 text-violet-400" /> Mission control / work queue</div>
          <h1 className="mt-2 font-sans text-2xl font-semibold tracking-[-.035em] text-white sm:text-3xl">Kanban dispatch</h1>
          <p className="mt-1 max-w-2xl text-sm text-[var(--mc-muted)]">Plan, route, and recover multi-agent work without leaving the operational board.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="kanban-board">Active board</label>
          <select id="kanban-board" value={boardSlug ?? "default"} onChange={event => switchBoard(event.target.value)} className="h-9 max-w-[220px] border border-[var(--mc-line)] bg-black/20 px-3 font-mono text-xs text-white outline-none focus:border-violet-400">
            {(boards.length ? boards : [{ slug: boardSlug ?? "default", name: boardSlug ?? "Default" }]).map(item => <option key={item.slug} value={item.slug}>{item.name ?? item.slug}</option>)}
          </select>
          <button type="button" onClick={() => setShowSettings(true)} className="inline-flex h-9 items-center gap-2 border border-[var(--mc-line)] px-3 text-xs font-medium text-violet-100 hover:border-violet-400"><Settings2 className="h-3.5 w-3.5" /> Settings</button>
          <button type="button" onClick={() => setShowCreate(true)} className="inline-flex h-9 items-center gap-2 bg-violet-400 px-3 text-xs font-semibold text-[#190a29] hover:bg-violet-300"><Plus className="h-4 w-4" /> New task</button>
        </div>
      </div>
      <div className="mt-5 grid grid-cols-2 divide-x divide-[var(--mc-line)] border-y border-[var(--mc-line)] sm:grid-cols-4">
        <Metric label="Open work" value={taskCount(board)} />
        <Metric label="In flight" value={runningCount} accent="text-violet-300" />
        <Metric label="Needs attention" value={alertCount} accent={alertCount ? "text-amber-300" : "text-emerald-300"} />
        <Metric label="Board health" value={alertCount ? "Watch" : "Clear"} accent={alertCount ? "text-amber-300" : "text-emerald-300"} />
      </div>
    </header>

    <div className="flex flex-col gap-2 border border-[var(--mc-line)] bg-[var(--mc-surface)] p-3 lg:flex-row lg:items-center">
      <div className="relative min-w-0 flex-1"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-violet-300" /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Filter title, ID, profile, tenant…" className="h-9 w-full border border-[var(--mc-line)] bg-black/20 pl-9 pr-3 text-sm text-white placeholder:text-violet-200/55 outline-none focus:border-violet-400" /></div>
      <select value={assignee} onChange={event => setAssignee(event.target.value)} className="h-9 border border-[var(--mc-line)] bg-black/20 px-3 font-mono text-xs text-violet-100 outline-none"><option value="">All profiles</option>{(board?.assignees ?? []).map(name => <option key={name} value={name}>{name}</option>)}</select>
      <button type="button" onClick={() => void nudgeDispatch()} disabled={dispatching} className="inline-flex h-9 items-center justify-center gap-2 border border-violet-400/50 px-3 font-mono text-[11px] font-semibold uppercase tracking-wide text-violet-100 hover:bg-violet-400/15 disabled:opacity-60">{dispatching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Bot className="h-3.5 w-3.5" />} Dispatch ready</button>
      <button type="button" onClick={() => void load()} className="inline-flex h-9 items-center justify-center gap-2 px-2 text-xs text-[var(--mc-muted)] hover:text-white"><RefreshCw className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"} /> Refresh</button>
    </div>

    {error && <div role="alert" className="flex items-start gap-2 border border-amber-400/40 bg-amber-300/10 px-4 py-3 text-sm text-amber-100"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span className="min-w-0 flex-1">{error}</span><button type="button" onClick={() => setError(null)} aria-label="Dismiss error"><X className="h-4 w-4" /></button></div>}
    <main aria-label="Kanban board" className="overflow-x-auto pb-2"><div className="grid min-w-[1120px] grid-cols-8 gap-2">
      {visibleColumns.map(column => <Lane key={column.name} column={column} allTasks={columns.flatMap(item => item.tasks)} draggedId={draggedId} onDragStart={setDraggedId} onDragEnd={() => setDraggedId(null)} onMove={moveTask} onOpen={setSelected} />)}
    </div></main>
    {selected && <TaskInspector task={selected} board={boardSlug} onClose={() => setSelected(null)} onRefresh={load} />}
    {showCreate && <CreateTaskDialog board={boardSlug} assignees={board?.assignees ?? []} onClose={() => setShowCreate(false)} onCreated={() => { setShowCreate(false); void load(); }} />}
    {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}
  </section>;
}

function Metric({ label, value, accent = "text-white" }: { label: string; value: string | number; accent?: string }) { return <div className="px-3 py-3 sm:px-4"><div className="font-mono text-[10px] uppercase tracking-[.12em] text-violet-200/70">{label}</div><div className={`mt-1 font-mono text-lg font-semibold ${accent}`}>{value}</div></div>; }

function Lane({ column, allTasks, draggedId, onDragStart, onDragEnd, onMove, onOpen }: { column: BoardColumn; allTasks: Task[]; draggedId: string | null; onDragStart: (id: string) => void; onDragEnd: () => void; onMove: (task: Task, status: string) => Promise<void>; onOpen: (task: Task) => void }) {
  const [over, setOver] = useState(false);
  return <section aria-labelledby={`lane-${column.name}`} data-status={column.name} onDragOver={event => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={event => { event.preventDefault(); const task = allTasks.find(item => item.id === draggedId); if (task) void onMove(task, column.name); setOver(false); onDragEnd(); }} className={`min-h-[490px] border ${over ? "border-violet-300 bg-violet-300/10" : "border-[var(--mc-line)] bg-[var(--mc-surface)]"} transition-colors`}>
    <div className="flex items-center justify-between border-b border-[var(--mc-line)] px-3 py-2.5"><h2 id={`lane-${column.name}`} className="font-mono text-[10px] font-semibold uppercase tracking-[.14em] text-violet-100">{statusLabel(column.name)}</h2><span className="font-mono text-xs text-violet-300">{column.tasks.length}</span></div>
    <div className="space-y-2 p-2">{column.tasks.length ? column.tasks.map(task => <TaskCard key={task.id} task={task} onDragStart={onDragStart} onDragEnd={onDragEnd} onOpen={onOpen} />) : <div className="border border-dashed border-violet-200/15 px-3 py-8 text-center font-mono text-[10px] uppercase tracking-[.12em] text-violet-200/40">No work</div>}</div>
  </section>;
}

function TaskCard({ task, onDragStart, onDragEnd, onOpen }: { task: Task; onDragStart: (id: string) => void; onDragEnd: () => void; onOpen: (task: Task) => void }) {
  const attention = (task.diagnostics?.length ?? 0) > 0 || (task.warnings?.count ?? 0) > 0;
  return <article draggable onDragStart={() => onDragStart(task.id)} onDragEnd={onDragEnd} onClick={() => onOpen(task)} className="group cursor-pointer border border-violet-200/15 bg-[linear-gradient(135deg,rgba(67,35,104,.58),rgba(31,14,51,.85))] p-3 shadow-[0_5px_18px_rgba(5,1,14,.18)] transition hover:border-violet-300/60 hover:-translate-y-px">
    <div className="flex items-center justify-between gap-2"><span className="font-mono text-[10px] tracking-wide text-violet-300">{shortId(task.id)}</span><GripVertical className="h-3.5 w-3.5 text-violet-200/35 group-hover:text-violet-200" /></div>
    <h3 className="mt-2 line-clamp-3 text-[13px] font-semibold leading-snug text-white">{task.title || "Untitled mission"}</h3>
    <p className="mt-2 line-clamp-2 text-[11px] leading-relaxed text-violet-100/65">{task.latest_summary || task.body || "No brief supplied."}</p>
    <div className="mt-3 flex items-center justify-between gap-2 border-t border-violet-200/10 pt-2"><span className="truncate font-mono text-[10px] text-violet-200/70">{task.assignee ? `@${task.assignee}` : "unassigned"}</span>{attention ? <AlertTriangle className="h-3.5 w-3.5 text-amber-300" aria-label="Task needs attention" /> : <span className="font-mono text-[10px] text-violet-200/45">{relativeTime(task.updated_at ?? task.created_at)}</span>}</div>
  </article>;
}

function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) { return <div role="presentation" className="fixed inset-0 z-[210] flex items-end bg-black/65 p-0 backdrop-blur-sm sm:items-center sm:justify-center sm:p-5" onMouseDown={event => { if (event.currentTarget === event.target) onClose(); }}><div role="dialog" aria-modal="true" aria-label={title} className="max-h-[92dvh] w-full overflow-y-auto border border-violet-200/25 bg-[#1d0d31] shadow-2xl sm:max-w-xl"><div className="flex items-center justify-between border-b border-violet-200/15 px-5 py-4"><h2 className="font-semibold text-white">{title}</h2><button type="button" onClick={onClose} aria-label="Close"><X className="h-5 w-5 text-violet-200" /></button></div>{children}</div></div>; }

function CreateTaskDialog({ board, assignees, onClose, onCreated }: { board: string | null; assignees: string[]; onClose: () => void; onCreated: () => void }) {
  const [title, setTitle] = useState(""); const [body, setBody] = useState(""); const [profile, setProfile] = useState(""); const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => { event.preventDefault(); if (!title.trim()) return; setBusy(true); try { await fetchJSON(withBoard(`${API}/tasks`, board), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: title.trim(), body: body.trim(), assignee: profile || undefined }) }); onCreated(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); } };
  const control = "w-full border border-violet-200/20 bg-black/20 px-3 py-2 text-sm text-white outline-none placeholder:text-violet-200/45 focus:border-violet-300";
  return <Dialog title="Create mission" onClose={onClose}><form onSubmit={event => void submit(event)} className="space-y-4 p-5"><Field label="Mission title"><input autoFocus value={title} onChange={event => setTitle(event.target.value)} className={control} placeholder="Describe the outcome to achieve" /></Field><Field label="Brief"><textarea value={body} onChange={event => setBody(event.target.value)} className={`${control} min-h-28 resize-y`} placeholder="Constraints, evidence, and desired result…" /></Field><Field label="Route to profile"><select value={profile} onChange={event => setProfile(event.target.value)} className={control}><option value="">Unassigned / dispatcher decides</option>{assignees.map(name => <option key={name}>{name}</option>)}</select></Field>{error && <p role="alert" className="text-sm text-amber-200">{error}</p>}<div className="flex justify-end gap-2"><button type="button" onClick={onClose} className="h-9 px-3 text-sm text-violet-200">Cancel</button><button disabled={busy || !title.trim()} className="h-9 bg-violet-400 px-4 text-sm font-semibold text-[#1b0b2c] disabled:opacity-50">{busy ? "Creating…" : "Create task"}</button></div></form></Dialog>;
}

function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="block space-y-1.5"><span className="font-mono text-[10px] uppercase tracking-[.12em] text-violet-200/75">{label}</span>{children}</label>; }

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const [settings, setSettings] = useState<{ auto_decompose?: boolean; orchestrator_profile?: string; default_assignee?: string } | null>(null); const [error, setError] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  useEffect(() => { void fetchJSON<typeof settings>(`${API}/orchestration`).then(setSettings).catch(cause => setError(cause instanceof Error ? cause.message : String(cause))); }, []);
  const save = async (patch: Record<string, unknown>) => { setBusy(true); try { const next = await fetchJSON<typeof settings>(`${API}/orchestration`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) }); setSettings(next); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); } };
  return <Dialog title="Board orchestration" onClose={onClose}><div className="space-y-5 p-5">{error && <p role="alert" className="text-sm text-amber-200">{error}</p>}<div className="border border-violet-200/15 bg-violet-200/5 p-4"><div className="flex items-center justify-between gap-4"><div><p className="font-medium text-white">Auto-decompose triage</p><p className="mt-1 text-xs leading-relaxed text-violet-200/70">Let the dispatcher break a newly triaged mission into executable work.</p></div><button type="button" disabled={!settings || busy} onClick={() => void save({ auto_decompose: !settings?.auto_decompose })} className={`h-8 min-w-16 border px-3 font-mono text-[10px] uppercase tracking-wide ${settings?.auto_decompose ? "border-emerald-300/50 bg-emerald-300/15 text-emerald-200" : "border-violet-200/20 text-violet-200"}`}>{settings?.auto_decompose ? "Auto on" : "Manual"}</button></div></div><p className="text-xs text-violet-200/65">Profile routing and recovery controls remain available through the existing Kanban API; these settings are saved immediately.</p><div className="flex justify-end"><button type="button" onClick={onClose} className="h-9 bg-violet-400 px-4 text-sm font-semibold text-[#1b0b2c]">Done</button></div></div></Dialog>;
}

function TaskInspector({ task, board, onClose, onRefresh }: { task: Task; board: string | null; onClose: () => void; onRefresh: () => Promise<void> }) {
  const [detail, setDetail] = useState<TaskDetailResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = detail?.task ?? task;
  const taskUrl = withBoard(API + "/tasks/" + encodeURIComponent(task.id), board);
  useEffect(() => {
    setDetail(null);
    void fetchJSON<TaskDetailResponse>(taskUrl).then(setDetail).catch(cause => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [taskUrl]);
  const transition = async (status: "ready" | "blocked" | "done") => {
    const payload: Record<string, string> = { status };
    if (status === "done") {
      const summary = window.prompt("Completion summary (required to mark a task done):");
      if (!summary?.trim()) return;
      payload.result = summary.trim();
      payload.summary = summary.trim();
    }
    setBusy(true);
    try {
      const response = await fetchJSON<{ task?: Task }>(taskUrl, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      setDetail(value => value ? { ...value, task: response.task ?? { ...value.task, status } } : value);
      await onRefresh();
      setError(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const links = detail?.links;
  return <Dialog title={"Mission " + shortId(current.id)} onClose={onClose}><div className="space-y-5 p-5">
    <div><div className="flex flex-wrap items-center gap-2 font-mono text-[10px] uppercase tracking-[.12em] text-violet-300"><span>{statusLabel(current.status)}</span>{current.assignee && <span>· @{current.assignee}</span>}{current.tenant && <span>· {current.tenant}</span>}</div><h3 className="mt-2 text-xl font-semibold text-white">{current.title || "Untitled mission"}</h3></div>
    {error && <p role="alert" className="border border-amber-300/25 bg-amber-300/10 p-3 text-sm text-amber-100">{error}</p>}
    <div className="whitespace-pre-wrap border-y border-violet-200/15 py-4 text-sm leading-7 text-violet-100/80">{current.body || current.latest_summary || "No task brief has been recorded."}</div>
    {current.latest_summary && <InspectorSection title="Latest worker signal"><p className="text-sm leading-6 text-violet-100/80">{current.latest_summary}</p></InspectorSection>}
    {current.diagnostics?.length ? <InspectorSection title={"Diagnostics · " + current.diagnostics.length}><div className="space-y-2">{current.diagnostics.map((diagnostic, index) => <div key={index} className="border-l-2 border-amber-300/70 pl-3 text-sm"><p className="font-medium text-amber-100">{diagnostic.title ?? diagnostic.severity ?? "Attention needed"}</p>{diagnostic.detail && <p className="mt-1 text-violet-100/70">{diagnostic.detail}</p>}</div>)}</div></InspectorSection> : null}
    {links && (links.parents.length || links.children.length) ? <InspectorSection title="Dependencies"><div className="grid gap-2 sm:grid-cols-2"><DependencyList label="Depends on" ids={links.parents} /><DependencyList label="Unblocks" ids={links.children} /></div></InspectorSection> : null}
    {detail?.child_results.length ? <InspectorSection title="Evidence from child work"><div className="space-y-2">{detail.child_results.map(child => <div key={child.id} className="border border-violet-200/15 p-3"><p className="font-mono text-[10px] uppercase text-violet-300">{statusLabel(child.status)} · {shortId(child.id)}</p><p className="mt-1 text-sm font-medium text-white">{child.title || "Untitled child task"}</p><p className="mt-1 text-xs leading-5 text-violet-100/70">{child.latest_summary || child.result || "No evidence published yet."}</p></div>)}</div></InspectorSection> : null}
    {detail?.attachments.length ? <InspectorSection title="Evidence attachments"><div className="flex flex-wrap gap-2">{detail.attachments.map(file => <span key={file.id} className="border border-violet-200/20 px-2 py-1 font-mono text-[10px] text-violet-100">{file.filename}</span>)}</div></InspectorSection> : null}
    {detail?.comments.length ? <InspectorSection title={"Operator notes · " + detail.comments.length}><div className="space-y-2">{detail.comments.slice(-3).map(comment => <div key={comment.id} className="border-l border-violet-200/25 pl-3"><p className="font-mono text-[10px] text-violet-300">{comment.author || "operator"} · {relativeTime(comment.created_at)}</p><p className="mt-1 text-sm text-violet-100/80">{comment.body}</p></div>)}</div></InspectorSection> : null}
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-violet-200/15 pt-4"><span className="font-mono text-[10px] text-violet-200/55">Updated {relativeTime(current.updated_at ?? current.created_at)}</span><div className="flex flex-wrap gap-2">{current.status !== "ready" && <button type="button" disabled={busy} onClick={() => void transition("ready")} className="h-9 border border-violet-300/50 px-3 text-xs font-semibold text-violet-100 hover:bg-violet-300/15">Ready</button>}{current.status !== "blocked" && <button type="button" disabled={busy} onClick={() => void transition("blocked")} className="h-9 border border-amber-300/40 px-3 text-xs font-semibold text-amber-100 hover:bg-amber-300/10">Block</button>}{current.status !== "done" && <button type="button" disabled={busy} onClick={() => void transition("done")} className="inline-flex h-9 items-center gap-2 bg-violet-400 px-3 text-xs font-semibold text-[#1b0b2c] disabled:opacity-50">Complete <ArrowRight className="h-3.5 w-3.5" /></button>}</div></div>
  </div></Dialog>;
}

function InspectorSection({ title, children }: { title: string; children: ReactNode }) { return <section><h4 className="font-mono text-[10px] uppercase tracking-[.12em] text-violet-300">{title}</h4><div className="mt-2">{children}</div></section>; }
function DependencyList({ label, ids }: { label: string; ids: string[] }) { return <div><p className="font-mono text-[10px] uppercase text-violet-200/60">{label}</p>{ids.length ? <div className="mt-1 flex flex-wrap gap-1">{ids.map(id => <code key={id} className="border border-violet-200/15 px-1.5 py-1 text-[10px] text-violet-100">{shortId(id)}</code>)}</div> : <p className="mt-1 text-xs text-violet-200/45">None</p>}</div>; }
