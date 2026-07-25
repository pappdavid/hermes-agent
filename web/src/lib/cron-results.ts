import type { CronJob, CronJobRun } from "./api";

export type CronRunStatus = "running" | "completed" | "failed" | "stopped" | "unknown";

export interface CronRunView extends CronJobRun {
  jobId: string;
  jobName: string;
  profile: string;
}

export interface CronRunFilters {
  jobKey: string;
  status: CronRunStatus | "all";
  query: string;
}

export interface CronContextConsumer {
  id: string;
  title: string;
  profile: string;
}

export function getCronJobProfile(job: CronJob): string {
  return job.profile || job.profile_name || "default";
}

export function getCronJobTitle(job: CronJob): string {
  return (
    job.name?.trim() ||
    job.prompt?.trim() ||
    job.script?.trim() ||
    job.id
  );
}

export function getCronRunStatus(run: CronJobRun): CronRunStatus {
  if (run.is_active) return "running";
  if (run.end_reason === "error" || run.end_reason === "failed") return "failed";
  if (run.end_reason === "stopped" || run.end_reason === "interrupted") return "stopped";
  if (run.end_reason === "completed" || run.ended_at !== null) return "completed";
  return "unknown";
}

export function getCronJobKey(job: Pick<CronRunView, "jobId" | "profile">): string {
  return `${job.profile}:${job.jobId}`;
}

/** Return jobs that will receive this job's latest output on their next run.
 * Context handoffs are intentionally profile-local: the dashboard API rejects
 * cross-profile references, and the scheduler reads each profile's output
 * directory independently. */
export function getCronContextConsumers(
  jobs: CronJob[],
  source: Pick<CronRunView, "jobId" | "profile">,
): CronContextConsumer[] {
  return jobs
    .filter((job) => {
      if (getCronJobProfile(job) !== source.profile) return false;
      const contextFrom = Array.isArray(job.context_from)
        ? job.context_from
        : typeof job.context_from === "string"
          ? [job.context_from]
          : [];
      return contextFrom.includes(source.jobId);
    })
    .map((job) => ({
      id: job.id,
      title: getCronJobTitle(job),
      profile: getCronJobProfile(job),
    }));
}

export function mergeCronJobRuns(
  results: Array<{ job: CronJob; runs: CronJobRun[] }>,
): CronRunView[] {
  return results
    .flatMap(({ job, runs }) => {
      const profile = getCronJobProfile(job);
      const jobName = getCronJobTitle(job);
      return runs.map((run) => ({
        ...run,
        jobId: job.id,
        jobName,
        profile,
      }));
    })
    .sort((a, b) => b.started_at - a.started_at);
}

export function filterCronRuns(
  runs: CronRunView[],
  filters: CronRunFilters,
): CronRunView[] {
  const query = filters.query.trim().toLocaleLowerCase();
  return runs.filter((run) => {
    if (filters.jobKey !== "all" && getCronJobKey(run) !== filters.jobKey) return false;
    if (filters.status !== "all" && getCronRunStatus(run) !== filters.status) return false;
    if (!query) return true;
    return [run.jobName, run.jobId, run.profile, run.preview || "", run.end_reason || ""]
      .some((value) => value.toLocaleLowerCase().includes(query));
  });
}