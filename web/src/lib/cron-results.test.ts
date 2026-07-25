import { describe, expect, it } from "vitest";

import {
  filterCronRuns,
  getCronContextConsumers,
  getCronJobTitle,
  getCronRunStatus,
  mergeCronJobRuns,
  type CronRunView,
} from "./cron-results";
import type { CronJob, CronJobRun } from "./api";

function run(overrides: Partial<CronJobRun> = {}): CronJobRun {
  return {
    id: "cron_job-a_20260721T120000",
    source: "cron",
    model: null,
    title: null,
    started_at: 100,
    ended_at: 110,
    end_reason: "completed",
    last_active: 110,
    is_active: false,
    archived: false,
    message_count: 2,
    tool_call_count: 0,
    input_tokens: 0,
    output_tokens: 0,
    preview: "Generate the report",
    ...overrides,
  };
}

function view(overrides: Partial<CronRunView> = {}): CronRunView {
  return {
    ...run(),
    jobId: "job-a",
    jobName: "Daily report",
    profile: "default",
    ...overrides,
  };
}

describe("getCronRunStatus", () => {
  it("classifies active and terminal run states", () => {
    expect(getCronRunStatus(run({ is_active: true, ended_at: null }))).toBe("running");
    expect(getCronRunStatus(run({ end_reason: "error" }))).toBe("failed");
    expect(getCronRunStatus(run({ end_reason: "interrupted" }))).toBe("stopped");
    expect(getCronRunStatus(run({ end_reason: "completed" }))).toBe("completed");
    expect(getCronRunStatus(run({ ended_at: null, end_reason: null }))).toBe("unknown");
  });
});

describe("getCronJobTitle", () => {
  it("falls back from name to prompt, script, then id", () => {
    expect(getCronJobTitle({ id: "a", enabled: true, name: "Named" })).toBe("Named");
    expect(getCronJobTitle({ id: "b", enabled: true, prompt: "  Prompt title  " })).toBe("Prompt title");
    expect(getCronJobTitle({ id: "c", enabled: true, script: "collect.py" })).toBe("collect.py");
    expect(getCronJobTitle({ id: "d", enabled: true })).toBe("d");
  });
});

describe("mergeCronJobRuns", () => {
  it("adds job context and sorts runs newest first", () => {
    const jobs: CronJob[] = [
      { id: "job-a", enabled: true, name: "Daily report", profile: "default" },
      { id: "job-b", enabled: true, prompt: "Watch failures", profile: "ops" },
    ];

    expect(
      mergeCronJobRuns([
        { job: jobs[0], runs: [run({ id: "older", started_at: 100 })] },
        { job: jobs[1], runs: [run({ id: "newer", started_at: 200 })] },
      ]).map(({ id, jobId, jobName, profile }) => ({ id, jobId, jobName, profile })),
    ).toEqual([
      { id: "newer", jobId: "job-b", jobName: "Watch failures", profile: "ops" },
      { id: "older", jobId: "job-a", jobName: "Daily report", profile: "default" },
    ]);
  });
});

describe("filterCronRuns", () => {
  it("filters by job, status, and text without case sensitivity", () => {
    const runs = [
      view(),
      view({
        id: "failed",
        jobId: "job-b",
        jobName: "Failure Watch",
        profile: "ops",
        end_reason: "error",
        preview: "Disk threshold exceeded",
      }),
    ];

    expect(filterCronRuns(runs, { jobKey: "ops:job-b", status: "failed", query: "DISK" }))
      .toHaveLength(1);
    expect(filterCronRuns(runs, { jobKey: "default:job-a", status: "all", query: "" })[0]?.id)
      .toBe("cron_job-a_20260721T120000");
  });
});

describe("getCronContextConsumers", () => {
  it("shows only same-profile jobs that will receive a run's latest output", () => {
    const jobs: CronJob[] = [
      { id: "collect", enabled: true, name: "Collect findings", profile: "default" },
      {
        id: "summarize",
        enabled: true,
        name: "Summarize findings",
        profile: "default",
        context_from: ["collect"],
      },
      {
        id: "other-profile",
        enabled: true,
        name: "Other profile consumer",
        profile: "ops",
        context_from: "collect",
      },
      { id: "unrelated", enabled: true, name: "Unrelated", profile: "default" },
    ];

    expect(getCronContextConsumers(jobs, view({ jobId: "collect", profile: "default" })))
      .toEqual([{ id: "summarize", title: "Summarize findings", profile: "default" }]);
  });
});
