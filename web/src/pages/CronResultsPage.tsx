import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  MessageSquare,
  RefreshCw,
  Search,
  TriangleAlert,
  Zap,
} from "lucide-react";
import { Badge } from "@nous-research/ui/ui/components/badge";
import { Button } from "@nous-research/ui/ui/components/button";
import { Card, CardContent } from "@nous-research/ui/ui/components/card";
import { Input } from "@nous-research/ui/ui/components/input";
import { Label } from "@nous-research/ui/ui/components/label";
import { Select, SelectOption } from "@nous-research/ui/ui/components/select";
import { Spinner } from "@nous-research/ui/ui/components/spinner";
import { H2 } from "@nous-research/ui/ui/components/typography/h2";
import { Markdown } from "@/components/Markdown";
import { usePageHeader } from "@/contexts/usePageHeader";
import { api, type CronJob, type SessionMessage } from "@/lib/api";
import {
  filterCronRuns,
  getCronContextConsumers,
  getCronJobProfile,
  getCronJobTitle,
  getCronRunStatus,
  mergeCronJobRuns,
  type CronRunStatus,
  type CronRunView,
} from "@/lib/cron-results";
import { cn, timeAgo } from "@/lib/utils";
import { PluginSlot } from "@/plugins";

type StatusFilter = CronRunStatus | "all";

const STATUS_TONE: Record<
  CronRunStatus,
  "success" | "warning" | "destructive" | "secondary"
> = {
  running: "success",
  completed: "success",
  failed: "destructive",
  stopped: "warning",
  unknown: "secondary",
};

const ROLE_STYLE: Record<SessionMessage["role"], string> = {
  assistant: "border-primary/25 bg-primary/5",
  user: "border-border bg-muted/20",
  tool: "border-warning/25 bg-warning/5",
  system: "border-border bg-background/40",
};

function formatTimestamp(value: number | null | undefined): string {
  if (value == null) return "—";
  return new Date(value * 1000).toLocaleString();
}

function formatDuration(run: CronRunView): string {
  const end = run.ended_at ?? run.last_active;
  if (end == null || end < run.started_at) return "—";
  const seconds = Math.max(0, Math.round(end - run.started_at));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function StatusBadge({ run }: { run: CronRunView }) {
  const status = getCronRunStatus(run);
  const Icon =
    status === "running"
      ? Zap
      : status === "completed"
        ? CheckCircle2
        : status === "failed"
          ? TriangleAlert
          : Clock;
  return (
    <Badge tone={STATUS_TONE[status]} className="gap-1">
      <Icon className="h-3 w-3" />
      {status}
    </Badge>
  );
}

function RunMessages({
  messages,
  loading,
  error,
}: {
  messages: SessionMessage[] | null;
  loading: boolean;
  error: string | null;
}) {
  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner className="text-xl text-primary" />
      </div>
    );
  }
  if (error) {
    return <p className="py-8 text-center text-sm text-destructive">{error}</p>;
  }
  if (!messages?.length) {
    return (
      <p className="py-8 text-center text-sm text-muted-foreground">
        No messages were recorded for this run.
      </p>
    );
  }

  return (
    <ol className="flex list-none flex-col gap-3 p-0" aria-label="Cron run transcript">
      {messages.map((message, index) => (
        <li
          key={`${message.role}-${message.timestamp ?? index}-${index}`}
          className={cn("border p-3", ROLE_STYLE[message.role])}
        >
          <article>
            <header className="mb-2 flex items-center justify-between gap-3">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {message.tool_name ? `tool: ${message.tool_name}` : message.role}
            </span>
            {message.timestamp != null && (
              <span className="text-xs text-muted-foreground">
                {timeAgo(message.timestamp)}
              </span>
            )}
            </header>
            {message.content &&
              (message.role === "system" ? (
                <p className="whitespace-pre-wrap text-sm leading-relaxed">
                  {message.content}
                </p>
              ) : (
                <Markdown content={message.content} />
              ))}
            {message.tool_calls?.map((toolCall) => (
              <div
                key={toolCall.id}
                className="mt-2 border border-border/60 bg-background/50 p-2 font-mono text-xs"
              >
                {toolCall.function.name}
              </div>
            ))}
          </article>
        </li>
      ))}
    </ol>
  );
}

export default function CronResultsPage() {
  const navigate = useNavigate();
  const { jobId: routeJobId } = useParams<{ jobId?: string }>();
  const [searchParams] = useSearchParams();
  const routeProfile = searchParams.get("profile");
  const { setEnd } = usePageHeader();

  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [runs, setRuns] = useState<CronRunView[]>([]);
  const [jobKey, setJobKey] = useState(
    routeJobId ? `${routeProfile ?? "default"}:${routeJobId}` : "all",
  );
  const [status, setStatus] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedRunKey, setSelectedRunKey] = useState<string | null>(null);
  const [messageResult, setMessageResult] = useState<{
    runKey: string;
    messages: SessionMessage[] | null;
    error: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api
      .getCronJobs("all")
      .then(async (loadedJobs) => {
        const results = await Promise.all(
          loadedJobs.map(async (job) => {
            try {
              const response = await api.getCronJobRuns(
                job.id,
                getCronJobProfile(job),
                50,
              );
              return { job, runs: response.runs, failed: false };
            } catch {
              return { job, runs: [], failed: true };
            }
          }),
        );
        return { loadedJobs, results };
      })
      .then(({ loadedJobs, results }) => {
        if (cancelled) return;
        setJobs(loadedJobs);
        setRuns(mergeCronJobRuns(results));
        const failedCount = results.filter((result) => result.failed).length;
        setError(
          failedCount > 0
            ? `${failedCount} job ${failedCount === 1 ? "history" : "histories"} could not be loaded.`
            : null,
        );
      })
      .catch((loadError) => {
        if (cancelled) return;
        setJobs([]);
        setRuns([]);
        setError(`Could not load cron results: ${String(loadError)}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const filteredRuns = useMemo(
    () => filterCronRuns(runs, { jobKey, status, query }),
    [jobKey, query, runs, status],
  );

  const selectedRun = useMemo(
    () =>
      filteredRuns.find(
        (run) => `${run.profile}:${run.id}` === selectedRunKey,
      ) ?? filteredRuns[0] ?? null,
    [filteredRuns, selectedRunKey],
  );
  const effectiveRunKey = selectedRun
    ? `${selectedRun.profile}:${selectedRun.id}`
    : null;
  const messages =
    effectiveRunKey && messageResult?.runKey === effectiveRunKey
      ? messageResult.messages
      : null;
  const messagesError =
    effectiveRunKey && messageResult?.runKey === effectiveRunKey
      ? messageResult.error
      : null;
  const messagesLoading = Boolean(
    effectiveRunKey && messageResult?.runKey !== effectiveRunKey,
  );
  const contextConsumers = useMemo(
    () => (selectedRun ? getCronContextConsumers(jobs, selectedRun) : []),
    [jobs, selectedRun],
  );

  useEffect(() => {
    if (!selectedRun || !effectiveRunKey) return;
    let cancelled = false;
    api
      .getSessionMessages(selectedRun.id, selectedRun.profile)
      .then((response) => {
        if (!cancelled) {
          setMessageResult({
            runKey: effectiveRunKey,
            messages: response.messages,
            error: null,
          });
        }
      })
      .catch((messageError) => {
        if (!cancelled) {
          setMessageResult({
            runKey: effectiveRunKey,
            messages: null,
            error: `Could not load run messages: ${String(messageError)}`,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveRunKey, selectedRun]);

  useLayoutEffect(() => {
    setEnd(
      <Button
        size="sm"
        outlined
        prefix={<RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />}
        disabled={loading}
        onClick={() => {
          setLoading(true);
          setError(null);
          setRefreshKey((value) => value + 1);
        }}
      >
        Refresh
      </Button>,
    );
    return () => setEnd(null);
  }, [loading, setEnd]);

  return (
    <div className="flex flex-col gap-6">
      <PluginSlot name="cron-results:top" />
      <section className="border border-border bg-card/50 p-4"><p className="font-mono-ui text-[10px] uppercase tracking-[.15em] text-text-tertiary">Run-evidence inspector</p><p className="mt-1 text-sm text-text-secondary">Review recorded transcript, delivery outcome, and history before changing the source schedule.</p></section>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <H2 variant="sm" className="flex items-center gap-2">
            <MessageSquare className="h-4 w-4" />
            Cron Results
          </H2>
          <p className="mt-1 text-sm text-muted-foreground">
            Inspect execution history and the messages produced by scheduled workers.
          </p>
        </div>
        <Button
          size="sm"
          ghost
          prefix={<ArrowLeft className="h-4 w-4" />}
          onClick={() => navigate("/cron")}
        >
          Scheduled jobs
        </Button>
      </div>

      <Card>
        <CardContent className="grid gap-3 py-4 md:grid-cols-[minmax(180px,1fr)_180px_minmax(220px,1fr)]">
          <div className="grid gap-1">
            <Label htmlFor="cron-results-job">Job</Label>
            <Select id="cron-results-job" value={jobKey} onValueChange={setJobKey}>
              <SelectOption value="all">All jobs</SelectOption>
              {jobs.map((job) => {
                const profile = getCronJobProfile(job);
                const key = `${profile}:${job.id}`;
                return (
                  <SelectOption key={key} value={key}>
                    {getCronJobTitle(job)} ({profile})
                  </SelectOption>
                );
              })}
            </Select>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="cron-results-status">Status</Label>
            <Select
              id="cron-results-status"
              value={status}
              onValueChange={(value) => setStatus(value as StatusFilter)}
            >
              <SelectOption value="all">All statuses</SelectOption>
              <SelectOption value="running">Running</SelectOption>
              <SelectOption value="completed">Completed</SelectOption>
              <SelectOption value="failed">Failed</SelectOption>
              <SelectOption value="stopped">Stopped</SelectOption>
              <SelectOption value="unknown">Unknown</SelectOption>
            </Select>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="cron-results-search">Search</Label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="cron-results-search"
                className="pl-9"
                placeholder="Job, profile, prompt, or status"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {error && (
        <div className="border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-24">
          <Spinner className="text-2xl text-primary" />
        </div>
      ) : (
        <div className="grid min-h-[520px] gap-4 xl:grid-cols-[minmax(300px,0.85fr)_minmax(480px,1.5fr)]">
          <Card className="min-h-0">
            <CardContent className="flex max-h-[70vh] flex-col gap-2 overflow-y-auto py-3">
              <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                <span>{filteredRuns.length} runs</span>
                <span>up to 50 per job</span>
              </div>
              {filteredRuns.length === 0 ? (
                <p className="py-16 text-center text-sm text-muted-foreground">
                  No cron runs match these filters.
                </p>
              ) : (
                filteredRuns.map((run) => (
                  <button
                    type="button"
                    key={`${run.profile}:${run.id}`}
                    onClick={() => setSelectedRunKey(`${run.profile}:${run.id}`)}
                    className={cn(
                      "w-full border p-3 text-left transition-colors hover:bg-muted/30",
                      effectiveRunKey === `${run.profile}:${run.id}`
                        ? "border-primary/50 bg-primary/5"
                        : "border-border",
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{run.jobName}</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {formatTimestamp(run.started_at)} · {run.profile}
                        </p>
                      </div>
                      <StatusBadge run={run} />
                    </div>
                    {run.preview && (
                      <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">
                        {run.preview}
                      </p>
                    )}
                    <div className="mt-2 flex gap-3 text-xs text-muted-foreground">
                      <span>{formatDuration(run)}</span>
                      <span>{run.message_count} messages</span>
                      <span>{run.tool_call_count} tools</span>
                    </div>
                  </button>
                ))
              )}
            </CardContent>
          </Card>

          <Card className="min-h-0">
            <CardContent className="max-h-[70vh] overflow-y-auto py-4">
              {!selectedRun ? (
                <p className="py-20 text-center text-sm text-muted-foreground">
                  Select a run to inspect its output.
                </p>
              ) : (
                <article className="flex flex-col gap-4" aria-labelledby="cron-run-reader-title">
                  <header className="border-b border-border pb-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 id="cron-run-reader-title" className="text-base font-semibold">
                        {selectedRun.jobName}
                      </h3>
                      <StatusBadge run={selectedRun} />
                      <Badge tone="outline">{selectedRun.profile}</Badge>
                    </div>
                    <section aria-labelledby="cron-run-metadata-title">
                      <h4 id="cron-run-metadata-title" className="sr-only">
                        Run metadata
                      </h4>
                      <dl className="mt-3 grid gap-2 text-xs text-muted-foreground sm:grid-cols-2 lg:grid-cols-4">
                      <div>
                        <dt className="uppercase tracking-wide">Started</dt>
                        <dd className="mt-1 text-foreground">
                          {formatTimestamp(selectedRun.started_at)}
                        </dd>
                      </div>
                      <div>
                        <dt className="uppercase tracking-wide">Duration</dt>
                        <dd className="mt-1 text-foreground">
                          {formatDuration(selectedRun)}
                        </dd>
                      </div>
                      <div>
                        <dt className="uppercase tracking-wide">Messages</dt>
                        <dd className="mt-1 text-foreground">
                          {selectedRun.message_count}
                        </dd>
                      </div>
                      <div>
                        <dt className="uppercase tracking-wide">Tools</dt>
                        <dd className="mt-1 text-foreground">
                          {selectedRun.tool_call_count}
                        </dd>
                      </div>
                    </dl>
                    </section>
                    <p className="mt-3 break-all font-mono text-[11px] text-muted-foreground">
                      {selectedRun.id}
                    </p>
                  </header>
                  {selectedRun.preview && (
                    <section aria-labelledby="cron-run-summary-title">
                      <h4 id="cron-run-summary-title" className="text-sm font-semibold">
                        Run summary
                      </h4>
                      <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">
                        {selectedRun.preview}
                      </p>
                    </section>
                  )}
                  <section aria-labelledby="cron-run-context-title" className="border border-primary/20 bg-primary/5 p-3">
                    <h4 id="cron-run-context-title" className="text-sm font-semibold">
                      System context handoff
                    </h4>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      The most recent recorded output from this job is supplied to the
                      selected downstream jobs on their next run. It remains profile-scoped,
                      is limited to 8,000 characters, and is not written to persistent memory.
                    </p>
                    {contextConsumers.length > 0 ? (
                      <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
                        {contextConsumers.map((job) => (
                          <li key={job.id}>
                            {job.title} <span className="text-xs text-muted-foreground">({job.profile})</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-3 text-sm text-muted-foreground">
                        No downstream cron jobs currently use this output.
                      </p>
                    )}
                  </section>
                  <section aria-labelledby="cron-run-transcript-title">
                    <h4 id="cron-run-transcript-title" className="mb-3 text-sm font-semibold">
                      Full execution transcript
                    </h4>
                    <RunMessages
                      messages={messages}
                      loading={messagesLoading}
                      error={messagesError}
                    />
                  </section>
                </article>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      <PluginSlot name="cron-results:bottom" />
    </div>
  );
}
