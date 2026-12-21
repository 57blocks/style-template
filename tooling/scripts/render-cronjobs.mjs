#!/usr/bin/env node
// Renders contracts/deploy/jobs.yaml as Kubernetes CronJobs for one stack.
//
//   node tooling/scripts/render-cronjobs.mjs <go|python|ts|java> --image <image> [--secret <name>]
//
// concurrencyPolicy: Forbid stops one CronJob from overlapping itself; the
// advisory lock in the job (BE-015) is still what keeps runs single-flight
// across clusters, regions and manual runs. DATABASE_URL comes from a Secret.

import { readFileSync } from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";

import { PROJECT } from "./lib/context.mjs";
import { loadProject } from "./lib/project.mjs";

const ROOT = PROJECT.root;
const args = process.argv.slice(2);
const stack = args[0];
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const image = opt("--image");
const secret = opt("--secret", "orders-db");
if (!stack || !image) {
  console.error("usage: render-cronjobs.mjs <go|python|ts|java> --image <image> [--secret <name>]");
  process.exit(2);
}

// Every jobs file project.json lists (one per service in a project of several).
const jobs = loadProject().jobs.flatMap((f) => parse(readFileSync(path.join(ROOT, f), "utf8")).jobs ?? []);
const docs = jobs.map((job) => {
  const entry = job.entrypoints[stack];
  if (!entry) throw new Error(`${job.name} has no ${stack} entrypoint`);
  return {
    apiVersion: "batch/v1",
    kind: "CronJob",
    metadata: { name: job.name, labels: { "app.kubernetes.io/component": "job" } },
    spec: {
      schedule: job.schedule,
      concurrencyPolicy: "Forbid",
      startingDeadlineSeconds: 600,
      successfulJobsHistoryLimit: 3,
      failedJobsHistoryLimit: 3,
      jobTemplate: {
        spec: {
          backoffLimit: 2,
          activeDeadlineSeconds: 1800,
          template: {
            spec: {
              restartPolicy: "Never",
              containers: [
                {
                  name: job.name,
                  image,
                  command: ["sh", "-c", entry.run],
                  env: [{ name: "DATABASE_URL", valueFrom: { secretKeyRef: { name: secret, key: "DATABASE_URL" } } }],
                },
              ],
            },
          },
        },
      },
    },
  };
});
process.stdout.write(docs.map((d) => stringify(d)).join("---\n"));
