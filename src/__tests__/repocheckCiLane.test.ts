import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";

/** The Jenkinsfile with `//` comment lines dropped. */
function codeOf(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
}

/** The body of the first `<head> { ... }` block at or after `from`, by brace matching. */
function blockOf(code: string, head: RegExp, from = 0): string {
  const m = head.exec(code.slice(from));
  if (!m) return "";
  const open = from + m.index + m[0].length - 1;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return code.slice(open + 1, i);
  }
  return "";
}

/** The ten Quality steps, in the order the stage must run them. */
const QUALITY_ORDER: ReadonlyArray<readonly [string, RegExp]> = [
  ["npm ci", /nodeSh\('npm ci\b/],
  ["typecheck", /nodeSh\('npm run typecheck'\)/],
  ["lint", /nodeSh\('npm run lint'\)/],
  ["test:coverage", /nodeSh\('npm run test:coverage'\)/],
  ["crap", /nodeSh\('npm run crap'\)/],
  ["ratchet:check", /nodeSh\('npm run ratchet:check'\)/],
  ["audit:prod", /nodeSh\('npm run audit:prod'\)/],
  ["ci/trivy.sh", /\bsh 'sh ci\/capture\.sh ci\/trivy\.sh ci\/trivy\.sh'/],
  ["build", /nodeSh\('npm run build'\)/],
  ["sbom", /nodeSh\('npm run sbom'\)/],
];

// The original GitHub bounds (the retired CI workflow at the base commit): quality 20 min, release dry run 20 min, e2e shard 40 min.
// A migrated stage keeps a timeout no greater than its original; a raised bound or a longer unit is a problem.
const ORIGINAL_BOUND_MINUTES = { Quality: 20, "Release dry-run": 20, "E2E shard": 40 } as const;
function timeoutProblem(options: string, name: keyof typeof ORIGINAL_BOUND_MINUTES): string | undefined {
  const m = /\btimeout\(time: (\d+), unit: '(SECONDS|MINUTES|HOURS|DAYS)'\)/.exec(options);
  if (!m) return undefined;
  const per = { SECONDS: 1 / 60, MINUTES: 1, HOURS: 60, DAYS: 1440 }[m[2] as "SECONDS" | "MINUTES" | "HOURS" | "DAYS"];
  const minutes = Number(m[1]) * per;
  return minutes > ORIGINAL_BOUND_MINUTES[name] ? `${name} timeout is ${minutes} minutes, above the original ${ORIGINAL_BOUND_MINUTES[name]}-minute bound` : undefined;
}

/** The label and bound of the first `onAgent('<label>', <minutes>) {` call in `code`, or undefined. */
function onAgentOf(code: string): { label: string; minutes: number; body: string } | undefined {
  const m = /\bonAgent\('([^']*)', (\d+)\)\s*\{/.exec(code);
  return m ? { label: m[1], minutes: Number(m[2]), body: blockOf(code, /\bonAgent\('[^']*', \d+\)\s*\{/) } : undefined;
}

/** The pipeline's `stage('<name>') {` blocks, by name, at any depth (parallel children included). */
function stagesOf(jenkinsfile: string): Array<[string, string]> {
  const stages = blockOf(blockOf(codeOf(jenkinsfile), /^pipeline\s*\{/m), /\bstages\s*\{/);
  return [...stages.matchAll(/\bstage\('([^']*)'\)\s*\{/g)].map((m) => [m[1], blockOf(stages, /\{/, m.index + m[0].length - 1)]);
}

/**
 * One problem string per property of the queue-bounding helpers the Jenkinsfile lacks. queueBounded(what, minutes,
 * body) runs body(bounded) under an outer timeout of the queue allowance plus the bound; `bounded` starts the stage's
 * own `timeout(minutes)` once the body holds its node; running out of the allowance before that is an error that
 * names what was waited for, not a silent stage abort. onAgent(label, minutes, body) is node(label) { bounded(body) }.
 */
function onAgentProblems(jenkinsfile: string): string[] {
  const code = codeOf(jenkinsfile);
  const qb = blockOf(code, /^def queueBounded\(String what, int minutes, Closure body\)\s*\{/m);
  if (!qb) return ["no queueBounded(String what, int minutes, Closure body) helper"];
  const problems: string[] = [];
  const allowance = Number(/^def queueWaitMinutes\(\)\s*\{\s*return (\d+)\s*\}/m.exec(code)?.[1]);
  if (!(allowance > 0)) problems.push("queueBounded has no queue-wait allowance (queueWaitMinutes())");
  else if (allowance > 120) problems.push(`the queue-wait allowance is ${allowance} minutes, above 120`);
  const bounded = blockOf(qb, /\bClosure bounded = \{(?= Closure work ->)/);
  const inner = blockOf(bounded, /\btimeout\(time: minutes, unit: 'MINUTES'\)\s*\{/);
  if (!/^\s*work\(\)\s*$/m.test(inner)) problems.push("the stage bound is not a timeout(minutes) around the work that bounded runs");
  if (!/\bstate\.started = true\b/.test(bounded.slice(0, Math.max(0, bounded.indexOf("timeout("))))) problems.push("bounded does not record that the stage started before its bound starts");
  const outer = blockOf(qb, /\btimeout\(time: queueWaitMinutes\(\) \+ minutes, unit: 'MINUTES'\)\s*\{/);
  if (!/^\s*body\(bounded\)\s*$/m.test(outer)) problems.push("queueBounded does not wait under the queue allowance plus the stage bound (body(bounded))");
  const caught = blockOf(qb, /\bcatch \(org\.jenkinsci\.plugins\.workflow\.steps\.FlowInterruptedException e\)\s*\{/);
  if (!/if \(!state\.started\b[^\n]*\{\s*error "No /.test(caught)) problems.push("queueBounded does not turn a timeout in the queue into an error naming the busy agent");
  if (!/^\s*throw e\s*$/m.test(caught)) problems.push("queueBounded swallows an abort after the stage started or a user abort (no rethrow)");
  const oa = blockOf(code, /^def onAgent\(String label, int minutes, Closure body\)\s*\{/m);
  const oaQueue = blockOf(oa, /\bqueueBounded\([^\n]*, minutes\) \{(?= bounded ->)/);
  if (!/^\s*bounded\(body\)\s*$/m.test(blockOf(oaQueue, /\bnode\(label\)\s*\{/))) problems.push("onAgent does not run body under bounded inside node(label) inside queueBounded");
  return problems;
}

/** The shard helper `name` waits for its phone under queueBounded and starts its bound inside the per-node lock. */
function shardBoundProblems(jenkinsfile: string, name: string, bound: keyof typeof ORIGINAL_BOUND_MINUTES | "Soak shard", script: RegExp): string[] {
  const body = blockOf(codeOf(jenkinsfile), new RegExp(`^def ${name}\\(int index\\)\\s*\\{`, "m"));
  const problems: string[] = [];
  const qm = /\bqueueBounded\([^\n]*, (\d+)\) \{ bounded ->/.exec(body);
  if (!qm) return [`${name} has no stage timeout (queueBounded(what, minutes) around its node loop)`];
  if (bound !== "Soak shard") {
    const p = timeoutProblem(`timeout(time: ${qm[1]}, unit: 'MINUTES')`, bound);
    if (p) problems.push(p);
  } else if (Number(qm[1]) > 60) problems.push(`Soak shard timeout is ${qm[1]} minutes, above 60`);
  const queue = blockOf(body, /\bqueueBounded\([^\n]*\) \{(?= bounded ->)/);
  const locked = blockOf(blockOf(queue, /\bnode\("[^"]*"\)\s*\{/), /\block\([^\n]*\)\s*\{/);
  const work = blockOf(locked, /\bbounded\s*\{/);
  if (!script.test(work) || !/\bcheckout scm\b/.test(work)) problems.push(`${name}'s bound does not start inside the per-node lock (bounded { checkout; script })`);
  if (/\bgateStage\(/.test(queue) || body.search(/\bgateStage\(/) > body.search(/\bqueueBounded\(/)) problems.push(`${name} does not name its stage for the gate before it waits for a phone`);
  return problems;
}

/** No stage counts the wait for an agent against its bound: no stage `agent`, no stage `options { timeout }`. */
function queueProblems(jenkinsfile: string): string[] {
  const problems: string[] = [];
  for (const [name, stage] of stagesOf(jenkinsfile)) {
    if (/\bagent\s*\{/.test(stage.replace(/\bstage\('[^']*'\)\s*\{[\s\S]*$/, ""))) problems.push(`stage ${name} takes a stage agent, whose wait its bound counts`);
    if (/\boptions\s*\{[^}]*\btimeout\(/.test(stage.replace(/\bstage\('[^']*'\)\s*\{[\s\S]*$/, ""))) problems.push(`stage ${name} has a stage options timeout, which counts the wait for an agent`);
  }
  return problems;
}

/** One problem string per property of the Jenkins CI lane the Jenkinsfile lacks. */
function laneProblems(jenkinsfile: string): string[] {
  const problems: string[] = [];
  const code = codeOf(jenkinsfile);

  if (!/^@Library\('homelab'\)\s+_/m.test(code)) problems.push("does not load @Library('homelab')");
  if (!/^pipeline\s*\{/m.test(code)) problems.push("is not a declarative pipeline");

  const pipeline = blockOf(code, /^pipeline\s*\{/m);
  const options = blockOf(pipeline, /\boptions\s*\{/);
  const optionChecks: Array<[string, RegExp]> = [
    ["ansiColor", /\bansiColor\('xterm'\)/],
    ["timestamps", /\btimestamps\(\)/],
    ["buildDiscarder", /\bbuildDiscarder\(logRotator\(numToKeepStr: '\d+'\)\)/],
    ["disableConcurrentBuilds", /\bdisableConcurrentBuilds\(\)/],
    ["copyArtifactPermission", /\bcopyArtifactPermission\('\/s3-browser\/release,\/s3-browser\/ci\/\*'\)/],
    ["timeout", /\btimeout\(time: \d+, unit: 'MINUTES'\)/],
  ];
  for (const [name, re] of optionChecks) {
    if (!re.test(options)) problems.push(`options lack ${name}`);
  }

  const stagesStart = pipeline.search(/\bstages\s*\{/);
  const stages = blockOf(pipeline, /\bstages\s*\{/);
  const quality = blockOf(stages, /\bstage\('Quality'\)\s*\{/);
  if (!quality) {
    problems.push("no Quality stage");
    return problems;
  }
  if (stagesStart < 0) problems.push("no stages block");

  // Quality takes its phone through onAgent: the 20-minute bound starts on the node, never in the queue.
  const onAgent = onAgentOf(quality);
  if (onAgent?.label !== "arm64 && docker && s3-browser") {
    problems.push(`Quality label is ${onAgent?.label ?? "unset"}, expected arm64 && docker && s3-browser`);
  }
  if (!onAgent) problems.push("Quality has no stage timeout (onAgent(label, minutes))");
  else {
    const qualityBound = timeoutProblem(`timeout(time: ${onAgent.minutes}, unit: 'MINUTES')`, "Quality");
    if (qualityBound) problems.push(qualityBound);
  }
  if (!/\bsh 'git clean -ffdxq'/.test(quality)) problems.push("Quality does not reset with git clean -ffdxq");

  // Every Node step goes through nodeSh, which runs a node:22 container with a memory cap.
  const helper = blockOf(code, /^def nodeSh\(String cmd\)\s*\{/m);
  if (!/\bdocker run\b/.test(helper)) problems.push("nodeSh does not run docker");
  if (!/(^|\s)node:22(\s|$)/m.test(helper)) problems.push("nodeSh does not use the node:22 image");
  if (!/--memory \d+[gm]\b/.test(helper)) problems.push("the Node container has no --memory cap");
  if (!/ci\/capture\.sh "\$S3B_CMD" docker run\b/.test(helper)) problems.push("nodeSh does not capture the failing command's output with ci/capture.sh");
  if (!/env\.GATE_STEP = cmd\b/.test(helper)) problems.push("nodeSh does not record the failing step in env.GATE_STEP");

  const steps = blockOf(quality, /\bsteps\s*\{/);
  const positions = QUALITY_ORDER.map(([name, re]) => ({ name, at: steps.search(re) }));
  for (const { name, at } of positions) {
    if (at < 0) problems.push(`Quality lacks the ${name} step`);
  }
  const present = positions.filter((p) => p.at >= 0);
  for (let i = 1; i < present.length; i++) {
    if (present[i].at < present[i - 1].at) {
      problems.push(`Quality runs ${present[i].name} before ${present[i - 1].name}`);
    }
  }
  return problems;
}

/** One problem string per property of the jenkins/gate commit status the Jenkinsfile lacks. */
function gateProblems(jenkinsfile: string): string[] {
  const problems: string[] = [];
  const code = codeOf(jenkinsfile);

  const post = blockOf(code, /^def postGate\(String state, String desc\)\s*\{/m);
  if (!post) {
    problems.push("no postGate helper");
    return problems;
  }
  if (!/"context\\*":\\*"jenkins\/gate\\*"/.test(post)) problems.push("postGate does not post the context jenkins/gate");
  if (!/api\.github\.com\/repos\/n-orlov\/s3-browser\/statuses\/\$GATE_SHA/.test(post)) {
    problems.push("postGate does not post to the statuses API of the gate sha");
  }
  if (!/\$BUILD_URL|\$\{BUILD_URL\}/.test(post) || !/target_url/.test(post)) problems.push("postGate sets no target_url of the build");
  const creds = blockOf(post, /\bwithCredentials\(\[[^\n]*\]\)\s*\{/);
  if (!/credentialsId: 'github-n-orlov'/.test(post)) problems.push("postGate does not use the credential github-n-orlov");
  if (!creds) problems.push("postGate has no withCredentials block");

  // The token is read only inside a withCredentials body.
  const head = /\bwithCredentials\(\[[^\n]*\]\)\s*\{/;
  let outside = code;
  for (const m of code.matchAll(new RegExp(head.source, "g"))) {
    const body = blockOf(code, head, m.index);
    outside = outside.replace(code.slice(m.index, m.index + m[0].length + body.length + 1), "");
  }
  const stripped = outside.replace(/passwordVariable: 'GH_TOKEN'/g, "");
  if (/GH_TOKEN/.test(stripped)) problems.push("the token GH_TOKEN is used outside withCredentials");

  const states = [...post.matchAll(/GATE_STATE/g)].length;
  if (states === 0) problems.push("postGate posts no state");
  const pipeline = blockOf(code, /^pipeline\s*\{/m);
  const stages = blockOf(pipeline, /\bstages\s*\{/);
  if (!/\bpostGate\('pending',/.test(stages)) problems.push("no pending status at the start of the build");
  const postBlock = blockOf(pipeline, /^ {2}post\s*\{/m);
  const success = blockOf(postBlock, /\bsuccess\s*\{/);
  if (!/\bfinishGate\('success',/.test(success)) problems.push("no success status in post { success }");
  if (/\bfinishGate\('success',/.test(postBlock.replace(success, ""))) problems.push("success is posted outside post { success }");
  const unsuccessful = blockOf(postBlock, /\bunsuccessful\s*\{/);
  if (!/\bfinishGate\('failure',/.test(unsuccessful)) problems.push("no failure status in post { unsuccessful } (FAILURE and ABORTED)");
  if (!/GATE_STAGE/.test(unsuccessful)) problems.push("the failure description does not name the failed stage");
  if (!/GATE_STEP/.test(unsuccessful) || !/finishGate\('failure',[^\n]*\$\{failedStep\}/.test(unsuccessful)) problems.push("the failure description does not name the failed step");
  const gateSha = blockOf(code, /^def gateSha\(\)\s*\{/m);
  if (!/ci\/gate-sha\.sh/.test(gateSha)) problems.push("gateSha does not resolve the head through ci/gate-sha.sh");
  if (/HEAD\^1/.test(gateSha)) problems.push("gateSha replaces a merge head by its first parent");
  const begin = blockOf(code, /^def beginCheckout\(\)\s*\{/m);
  if (!/rm -f "\$\(git rev-parse --git-path logs\/HEAD\)"/.test(begin)) problems.push("beginCheckout does not empty the workspace's HEAD reflog before the checkout");
  if (!/gate-sha-boundary/.test(begin)) problems.push("beginCheckout does not record the checkout boundary");
  if (!/\bcheckout scm\b/.test(begin)) problems.push("beginCheckout does not check out the SCM");
  const bare = code.replace(begin, "");
  if (/^\s*checkout scm\s*$/m.test(blockOf(bare, /^def finishGate\(/m)) || /^\s*checkout scm\s*$/m.test(blockOf(bare, /^def archiveReleaseCandidate\(/m))) {
    problems.push("a gate sha is resolved after a checkout that did not start with beginCheckout");
  }
  const quality = blockOf(code, /\bstage\('Quality'\)\s*\{/);
  // A stage `agent` checks out before the steps run, unless skipDefaultCheckout(true); onAgent takes no default checkout.
  if (blockOf(quality, /\bagent\s*\{/) && !/skipDefaultCheckout\(true\)/.test(quality)) problems.push("the Quality stage takes the default checkout, which bypasses beginCheckout");
  if (/^\s*checkout scm\s*$/m.test(quality)) problems.push("the Quality stage takes the default checkout, which bypasses beginCheckout (a bare checkout scm)");
  if (quality.indexOf("beginCheckout()") < 0 || quality.indexOf("beginCheckout()") > quality.indexOf("gateSha()")) {
    problems.push("the Quality stage resolves the gate sha before beginCheckout");
  }
  return problems;
}

/** One problem string per property of the sharded E2E stage the Jenkinsfile lacks. */
function e2eProblems(jenkinsfile: string): string[] {
  const problems: string[] = [];
  const code = codeOf(jenkinsfile);
  const stages = blockOf(blockOf(code, /^pipeline\s*\{/m), /\bstages\s*\{/);
  const e2e = blockOf(stages, /\bstage\('E2E'\)\s*\{/);
  if (!e2e) return ["no E2E stage"];
  const parallel = blockOf(e2e, /\bparallel\s*\{/);
  if (!parallel) problems.push("E2E does not run its shards in parallel");
  const shards = [...parallel.matchAll(/\bstage\('[^']*'\)\s*\{/g)].map((m) => blockOf(parallel, new RegExp(m[0].replace(/[()]/g, "\\$&")  )));
  if (shards.length !== 3) problems.push(`E2E has ${shards.length} shards, expected 3`);
  shards.forEach((shard, n) => {
    if (!new RegExp(`\\be2eShard\\(${n + 1}\\)`).test(shard)) problems.push(`shard ${n + 1} does not call e2eShard(${n + 1})`);
    // The shard's bound lives in e2eShard (queueBounded), where it starts once the phone and its lock are held.
    if (/\btimeout\(/.test(blockOf(shard, /\boptions\s*\{/))) problems.push(`shard ${n + 1} has a stage options timeout, which counts the wait for a phone`);
    const post = blockOf(shard, /\bpost\s*\{/);
    for (const cond of ["aborted", "cleanup"]) {
      if (!new RegExp(`\\be2eShardCleanup\\(${n + 1}\\)`).test(blockOf(post, new RegExp(`\\b${cond}\\s*\\{`)))) {
        problems.push(`shard ${n + 1} does not remove its containers and volumes in post { ${cond} }`);
      }
    }
  });
  const body = blockOf(code, /^def e2eShard\(int index\)\s*\{/m);
  if (!body) problems.push("no e2eShard helper");
  const nodeBody = blockOf(body, /\bnode\("([^"$]*)\$\{exclude\}"\)\s*\{/);
  const label = /\bnode\("([^"$]*)\$\{exclude\}"\)/.exec(body)?.[1];
  if (label !== "arm64 && docker && s3-browser") problems.push(`the shard node label is ${label ?? "unset"}, expected arm64 && docker && s3-browser`);
  const locked = blockOf(nodeBody, /\block\(resource: "s3b-e2e-\$\{env\.NODE_NAME\}"(, skipIfLocked: true)?\)\s*\{/);
  if (!locked) problems.push("the shard body is not inside lock(resource: \"s3b-e2e-${env.NODE_NAME}\")");
  if (!/scripts\/e2e-docker\.sh --shard=\$\{index\}\/3/.test(locked)) problems.push("the lock does not wrap scripts/e2e-docker.sh --shard=<i>/3");
  problems.push(...shardBoundProblems(jenkinsfile, "e2eShard", "E2E shard", /scripts\/e2e-docker\.sh --shard=\$\{index\}\/3/));
  if (!/\bgateStage\('E2E'\)/.test(body)) problems.push("the shard does not name its stage for the gate");
  const cleanup = blockOf(code, /^def e2eShardCleanup\(int index\)\s*\{/m);
  if (!/docker rm -fv\b/.test(cleanup)) problems.push("the cleanup does not remove containers with their volumes (docker rm -fv)");
  if (!/docker volume rm\b/.test(cleanup)) problems.push("the cleanup does not remove volumes");
  if (!/s3b-\.\*-\$\{tag\}/.test(cleanup)) problems.push("the cleanup does not select the shard's s3b- containers");
  return problems;
}

/** The paths whose change makes the Release dry-run stage run: the packaging inputs and the release definition files. */
const RELEASE_PATHS = [
  "package.json",
  "build/**",
  "electron-builder*",
  "Jenkinsfile.release",
  "ci/release-build.sh",
  "ci/release-stage.sh",
  "vite.config.*",
  "tsconfig*.json",
];

/** One problem string per property of the Release dry-run stage the Jenkinsfile lacks. */
function releaseProblems(jenkinsfile: string): string[] {
  const problems: string[] = [];
  const code = codeOf(jenkinsfile);
  const stages = blockOf(blockOf(code, /^pipeline\s*\{/m), /\bstages\s*\{/);
  const stage = blockOf(stages, /\bstage\('Release dry-run'\)\s*\{/);
  if (!stage) return ["no Release dry-run stage"];
  // The stage takes int21h-ws (shared with other jobs) through onAgent, whose bound starts on the node: a stage `agent`
  // with a stage `options { timeout }` would charge the queue wait to the 20 minutes (the nightly aborts of 21 and 24 Nov 2026).
  const onAgent = /\bonAgent\('([^']*)', (\d+)\)\s*\{/.exec(stage);
  const label = onAgent?.[1];
  if (label !== "amd64 && docker && s3-browser") {
    problems.push(`Release dry-run label is ${label ?? "unset"}, expected amd64 && docker && s3-browser`);
  }
  if (!onAgent) problems.push("Release dry-run has no stage timeout (onAgent(label, minutes))");
  else {
    const dryRunBound = timeoutProblem(`timeout(time: ${onAgent[2]}, unit: 'MINUTES')`, "Release dry-run");
    if (dryRunBound) problems.push(dryRunBound);
  }
  if (blockOf(stage, /\bagent\s*\{/) || /\btimeout\(/.test(blockOf(stage, /\boptions\s*\{/))) {
    problems.push("Release dry-run's bound wraps the wait for an executor (a stage agent or a stage options timeout)");
  }
  const steps0 = blockOf(stage, /\bsteps\s*\{/);
  const gateAt = steps0.search(/\bgateStage\('Release dry-run'\)/);
  if (gateAt < 0 || (onAgent && gateAt > steps0.indexOf("onAgent("))) problems.push("Release dry-run does not name its stage for the gate before it waits for an executor");
  if (onAgent && !/\bcheckout scm\b/.test(blockOf(stage, /\bonAgent\('[^']*', \d+\)\s*\{/))) problems.push("Release dry-run does not check out on its node");
  problems.push(...onAgentProblems(jenkinsfile));

  const when = blockOf(stage, /\bwhen\s*\{/);
  if (!/\bbeforeAgent true\b/.test(when)) problems.push("Release dry-run does not decide before taking an agent (beforeAgent true)");
  const anyOf = blockOf(when, /\banyOf\s*\{/);
  if (!/^\s*branch 'master'\s*$/m.test(anyOf)) problems.push("Release dry-run does not run unconditionally on master (branch 'master')");
  if (!/expression\s*\{\s*env\.PACKAGING_CHANGED == 'true'\s*\}/.test(anyOf)) problems.push("Release dry-run does not run when a packaging path changed (PACKAGING_CHANGED)");

  const steps = blockOf(stage, /\bsteps\s*\{/);
  if (!/electron-builder --linux AppImage --x64 -p never\b/.test(steps)) problems.push("Release dry-run does not build electron-builder --linux AppImage --x64 -p never");
  if (/electron-builder\b[^\n]*\s-p\s+(?!never\b)/.test(steps)) problems.push("Release dry-run publishes");
  const build = steps.search(/electron-builder --linux/);
  const smoke = steps.search(/scripts\/smoke-appimage\.sh/);
  if (smoke < 0) problems.push("Release dry-run does not run scripts/smoke-appimage.sh");
  else if (build >= 0 && smoke < build) problems.push("Release dry-run smoke-tests before it builds the AppImage");

  const paths = blockOf(code, /^def releasePaths\(\)\s*\{/m);
  const listed = [...paths.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const p of RELEASE_PATHS) {
    if (!listed.includes(p)) problems.push(`the packaging path list lacks ${p}`);
  }
  if (listed.some((p) => p.startsWith(".github/workflows/"))) problems.push("the packaging path list names a GitHub workflow file");

  const quality = blockOf(stages, /\bstage\('Quality'\)\s*\{/);
  if (!/env\.PACKAGING_CHANGED = packagingChanged\(\)/.test(quality)) problems.push("Quality does not compute PACKAGING_CHANGED from the path list");
  const helper = blockOf(code, /^def packagingChanged\(\)\s*\{/m);
  if (!/git diff --name-only origin\/master\.\.\.HEAD/.test(helper) || !/S3B_RELEASE_PATHS/.test(helper)) {
    problems.push("packagingChanged does not match the changed files against the path list");
  }
  return problems;
}

/** One problem string per report step the Jenkinsfile's pipeline-level `post { always }` lacks. */
function reportProblems(jenkinsfile: string): string[] {
  const problems: string[] = [];
  const code = codeOf(jenkinsfile);
  const post = blockOf(blockOf(code, /^pipeline\s*\{/m), /^ {2}post\s*\{/m);
  const always = blockOf(post, /\balways\s*\{/);
  if (!always) return ["no post { always }"];
  if (!/\bjunit\s+testResults:[^\n]*junit\/junit\.xml/.test(always)) problems.push("post { always } does not record the unit JUnit (junit/junit.xml)");
  if (!/\bjunit\s+testResults:[^\n]*e2e-\*\/junit\/e2e-junit\.xml/.test(always)) problems.push("post { always } does not record the e2e JUnit");
  if (!/\bcopyArtifacts\b[^\n]*\n?[^\n]*lastCompleted\(\)/.test(always) || !/previous\/allure-history\/history\.jsonl/.test(always)) {
    problems.push("post { always } does not copy the previous build's Allure history with copyArtifacts");
  }
  if (!/\ballure@[\d.]+ generate\b/.test(always)) problems.push("post { always } does not generate the Allure report");
  const inputs = always.match(/for d in ([^;]*);/)?.[1] ?? "";
  for (const dir of ["allure-results-unit", "e2e-1/allure-results", "e2e-2/allure-results", "e2e-3/allure-results"]) {
    if (!inputs.includes(dir)) problems.push(`the Allure report does not take ${dir}`);
  }
  if (!/\bpublishHTML\(\[reportName: 'Allure'/.test(always)) problems.push("post { always } does not publish the Allure report with publishHTML");
  if (!/\bsummary\.ts html ci-summary\b/.test(always)) problems.push("post { always } does not render the CI summary page");
  if (!/\bpublishHTML\(\[reportName: 'CI summary', reportDir: 'ci-summary'/.test(always)) {
    problems.push("post { always } does not publish the CI summary page with publishHTML");
  }
  for (const id of ["tests", "coverage", "quality", "mutation"]) {
    if (!new RegExp(`addEmbeddableBadgeConfiguration\\(id: '${id}', subject: '${id}', status: 'not run'`).test(always)) {
      problems.push(`post { always } does not configure the embeddable badge ${id}`);
    }
  }
  if (!/\bbadges:ci\b/.test(always) || !/\.setStatus\(/.test(always) || !/\.setColor\(/.test(always)) {
    problems.push("post { always } does not set the badges' status and color from the build's results");
  }
  const archive = /\barchiveArtifacts\s+artifacts:\s*'([^']*)'/.exec(always)?.[1] ?? "";
  // The mutation badge's carried score: copied in from the previous build and archived for the next one.
  const copied = /\bcopyArtifacts\b[^\n]*\bfilter:\s*'([^']*)'/.exec(always)?.[1] ?? "";
  if (!copied.includes("mutation-badge/**")) problems.push("post { always } does not copy the previous build's carried mutation score (mutation-badge/**)");
  if (!archive.includes("mutation-badge/**")) problems.push("post { always } does not archive the carried mutation score (mutation-badge/**)");
  if (!archive) problems.push("post { always } archives nothing");
  for (const piece of ["coverage/", "reports/eslint.json", "sbom/", "reports/trivy.txt", "playwright-report/"]) {
    if (archive && !archive.includes(piece)) problems.push(`post { always } does not archive ${piece}`);
  }
  // The reports must not hang on the build's outcome.
  for (const step of ["junit", "publishHTML", "archiveArtifacts", "copyArtifacts"]) {
    const outside = post.replace(always, "");
    if (new RegExp(`\\b${step}\\b`).test(outside)) problems.push(`${step} sits outside post { always }`);
  }
  // What the reports are built from is stashed on every outcome.
  const stages = blockOf(blockOf(code, /^pipeline\s*\{/m), /\bstages\s*\{/);
  // Quality stashes in a finally on its node (onAgent's body), so a red run still leaves its results.
  const qualityFinally = blockOf(blockOf(stages, /\bstage\('Quality'\)\s*\{/), /\bfinally\s*\{/);
  if (!/stash name: 'quality-results'/.test(qualityFinally)) problems.push("Quality does not stash its results in a finally");
  const shard = blockOf(code, /^def e2eShard\(int index\)\s*\{/m);
  if (!/\bfinally\s*\{[^}]*stash name: "e2e-results-\$\{index\}"/.test(shard)) problems.push("an e2e shard does not stash its results in a finally");
  return problems;
}

/** One problem string per property of the Telegram notification the Jenkinsfile lacks. */
function notifyProblems(jenkinsfile: string): string[] {
  const problems: string[] = [];
  const code = codeOf(jenkinsfile);
  const post = blockOf(blockOf(code, /^pipeline\s*\{/m), /^ {2}post\s*\{/m);
  const cleanup = blockOf(post, /\bcleanup\s*\{/);
  const always = blockOf(post, /\balways\s*\{/);
  if (/\bnotifyTelegram\(/.test(always)) problems.push("notifyTelegram sits in post { always }, which runs before the other post conditions");
  if (post.replace(cleanup, "").match(/\bnotifyTelegram\(/)) problems.push("notifyTelegram sits outside post { cleanup }");
  const call = /\bnotifyTelegram\(/.exec(cleanup);
  if (!call) {
    problems.push("post { cleanup } does not call notifyTelegram");
    return problems;
  }
  // Last step: after the call (its closing parenthesis) only the closers of its wrappers and the catch that swallows its error.
  let depth = 0;
  let end = call.index + call[0].length - 1;
  for (; end < cleanup.length; end++) {
    if (cleanup[end] === "(") depth++;
    else if (cleanup[end] === ")" && --depth === 0) break;
  }
  const after = cleanup.slice(end + 1);
  if (!/^[\s}]*(?:finally \{\s*wipeWorkspace\(\)\s*[\s}]*)?catch \(\w+\) \{\s*echo [^\n]*\s*\}[\s}]*$/.test(after)) {
    problems.push("notifyTelegram is not the last step of post { cleanup }");
  }
  // Best-effort: the call is inside a try whose catch only logs.
  // The try that precedes the call directly is the node block's own (its finally is wipeWorkspace), not the one that swallows the error.
  const before = cleanup.slice(0, call.index).replace(/\btry \{\s*$/, "");
  if (!/\btry \{[^]*$/.test(before) || /\}\s*catch \(\w+\) \{[^]*$/.test(before)) {
    problems.push("notifyTelegram is not wrapped in try/catch, so its error could change the build result");
  }
  if (/\b(error|unstable|currentBuild\.result\s*=)\b/.test(after)) problems.push("the catch around notifyTelegram changes the build result");
  if (!/\bnotifyOn: 'ALL'/.test(cleanup)) problems.push("notifyTelegram does not notify on every result");
  if (!/\bResult: \$\{result\}/.test(cleanup)) problems.push("the Telegram message does not carry the result");
  if (!/flaky tests: \$\{env\.FLAKY_COUNT/.test(cleanup)) problems.push("the Telegram message does not carry the flaky count");
  // Sound: master or nightly, and FAILURE or ABORTED. Nothing else (silent is the negation of that condition).
  const sound = /boolean sound = ([^\n]*)/.exec(cleanup)?.[1] ?? "";
  if (!/\bsilent: !sound\b/.test(cleanup)) problems.push("notifyTelegram's silent flag is not the negation of the sound condition");
  if (!/^\(env\.BRANCH_NAME == 'master' \|\| isNightly\(\)\) && \(result == 'FAILURE' \|\| result == 'ABORTED'\)$/.test(sound.trim())) {
    problems.push(`the sound condition is not (master or nightly) and (FAILURE or ABORTED): ${sound.trim() || "missing"}`);
  }
  if (!/\bflaky-count\.txt\b/.test(always) || !/env\.FLAKY_COUNT\s*=/.test(always)) problems.push("post { always } does not set FLAKY_COUNT from reports/flaky-count.txt");
  return problems;
}

const real = readFileSync(path.join(__dirname, "..", "..", "Jenkinsfile"), "utf8");

/** The real Jenkinsfile with one property removed; throws if the edit did not apply. */
function without(from: string | RegExp, to: string): string {
  const out = real.replace(from, to);
  if (out === real) throw new Error(`fixture edit ${String(from)} did not apply`);
  return out;
}

/** The real Jenkinsfile with the lint step moved to just after the build step. */
function lintAfterBuild(): string {
  const lint = "        nodeSh('npm run lint')\n";
  const build = "        nodeSh('npm run build')\n";
  return without(lint, "").replace(build, build + lint);
}

const FIXTURES: Record<string, string> = {
  "Jenkinsfile.noConcurrencyGuard (without disableConcurrentBuilds)": without(/^\s*disableConcurrentBuilds\(\)\n/m, ""),
  "Jenkinsfile.noMemoryCap (without --memory)": without(/--memory 3g --memory-swap 3g/, ""),
  "Jenkinsfile.lintAfterBuild (lint moved after build)": lintAfterBuild(),
  "Jenkinsfile.noStepRecord (nodeSh without env.GATE_STEP = cmd)": without("env.GATE_STEP = cmd", "env.GATE_STEP_UNUSED = cmd"),
};

const GATE_FIXTURES: Record<string, string> = {
  "Jenkinsfile.ciGate (context renamed to ci/gate)": without(/jenkins\/gate(?=\\+")/, "ci/gate"),
  "Jenkinsfile.noFailurePost (without post { unsuccessful })": without(/\n {4}unsuccessful \{[\s\S]*?\n {4}\}\n/, "\n"),
  "Jenkinsfile.tokenOutside (token used outside withCredentials)": without("        sh 'git clean -ffdxq'\n", "        sh 'git clean -ffdxq'\n        sh 'curl -H \"Authorization: Bearer $GH_TOKEN\" https://api.github.com/user'\n"),
};

GATE_FIXTURES["Jenkinsfile.noGateStep (the failure description without the failed step)"] = without(/\$\{failedStep\}/, "");

GATE_FIXTURES["Jenkinsfile.firstParent (gateSha takes HEAD^1 of any merge)"] = without(
  "script: 'sh ci/gate-sha.sh'",
  `script: 'if git rev-parse -q --verify HEAD^2 >/dev/null; then git rev-parse HEAD^1; else git rev-parse HEAD; fi'`,
);

GATE_FIXTURES["Jenkinsfile.defaultCheckout (Quality takes the default checkout)"] = without("    stage('Quality') {\n      steps {", "    stage('Quality') {\n      agent { label 'arm64 && docker && s3-browser' }\n      steps {");
GATE_FIXTURES["Jenkinsfile.noBegin (Quality skips beginCheckout)"] = without("              beginCheckout()\n              env.GATE_SHA = gateSha()", "              env.GATE_SHA = gateSha()");
GATE_FIXTURES["Jenkinsfile.noReset (beginCheckout keeps earlier builds' reflog)"] = without(/ {4}rm -f "\$\(git rev-parse --git-path logs\/HEAD\)"\n/, "");
GATE_FIXTURES["Jenkinsfile.noBoundary (beginCheckout records no boundary)"] = without(/ {4}echo "\$boundary" > "\$\(git rev-parse --git-path gate-sha-boundary\)"\n/, "");
GATE_FIXTURES["Jenkinsfile.bareCheckout (finishGate checks out without beginCheckout)"] = without("        beginCheckout()\n        env.GATE_SHA = gateSha()\n      }\n      postGate", "        checkout scm\n        env.GATE_SHA = gateSha()\n      }\n      postGate");

const E2E_FIXTURES: Record<string, string> = {
  "Jenkinsfile.noLock (shard body without lock)": without(/lock\(resource: "s3b-e2e-\$\{env\.NODE_NAME\}", skipIfLocked: true\) \{/, "if (true) {"),
  "Jenkinsfile.noCleanup (without post { aborted } and cleanup)": without(/\n {10}post \{\n {12}aborted \{[\s\S]*?\n {10}\}\n(?= {8}\}\n {8}stage\('E2E shard 2)/, "\n"),
  "Jenkinsfile.twoShards (shard count 2)": without(/ {8}stage\('E2E shard 3\/3'\) \{[\s\S]*?\n {8}\}\n(?= {6}\})/, ""),
  "Jenkinsfile.wrongLabel (shard on linux)": without('node("arm64 && docker && s3-browser${exclude}")', 'node("linux${exclude}")'),
};

const RELEASE_FIXTURES: Record<string, string> = {
  "Jenkinsfile.noX64 (electron-builder without --x64)": without(" --x64 -p never", " -p never"),
  "Jenkinsfile.noMasterCondition (without branch 'master')": without("          branch 'master'\n", ""),
  "Jenkinsfile.noSmoke (without the smoke call)": without(/ {8}sh 'S3B_SMOKE_DOCKER_ARGS[^\n]*\n/, ""),
  "Jenkinsfile.wrongLabel (Release dry-run on arm64)": without("onAgent('amd64 && docker && s3-browser', 20)", "onAgent('arm64 && docker && s3-browser', 20)"),
  "Jenkinsfile.noPackageJson (path list without package.json)": without("    'package.json',\n", ""),
  "Jenkinsfile.workflowPath (path list names a GitHub workflow)": without("    'package.json',\n", "    'package.json',\n    '.github/workflows/macos-build.yml',\n"),
};

const REPORT_FIXTURES: Record<string, string> = {
  "Jenkinsfile.junitOnSuccess (junit moved to post { success })": without(/ {12}junit testResults:[^\n]*\n[^\n]*\n(?= {12}\/\/ One Allure)/, "").replace(
    "    success {\n",
    "    success {\n      junit testResults: 'junit/junit.xml, e2e-*/junit/e2e-junit.xml', allowEmptyResults: true\n",
  ),
  "Jenkinsfile.noHistory (without the copyArtifacts history step)": without(/ {12}copyArtifacts projectName:[^\n]*\n[^\n]*\n/, ""),
  "Jenkinsfile.noPublish (without publishHTML)": without(/ {12}publishHTML\(\[reportName: 'Allure'[^\n]*\n[^\n]*\n/, ""),
  "Jenkinsfile.noSummaryPublish (without publishing the CI summary page)": without(/ {12}publishHTML\(\[reportName: 'CI summary'[^\n]*\n[^\n]*\n/, ""),
  "Jenkinsfile.noSummaryRender (without rendering the CI summary page)": without(/ {14}nodeSh\('node scripts\/summary\/summary\.ts html ci-summary'\)\n/, ""),
  "Jenkinsfile.noPlaywrightArchive (archive without the Playwright report)": without(", e2e-*/playwright-report/**", ""),
  "Jenkinsfile.noEslintArchive (archive without the ESLint JSON)": without(", reports/eslint.json", ""),
  "Jenkinsfile.noMutationBadge (without the mutation badge)": without(/ {14}mutation: addEmbeddableBadgeConfiguration[^\n]*\n/, ""),
  "Jenkinsfile.badgesNeverSet (badges declared but status and color never set)": without(/ {18}badges\[line\.substring\(0, eq\)\]\.setStatus[^\n]*\n {18}badges\[line\.substring\(0, eq\)\]\.setColor[^\n]*\n/, ""),
  "Jenkinsfile.noMutationCarryCopy (the previous build's mutation score not copied in)": without("filter: 'allure-history/**, mutation-badge/**'", "filter: 'allure-history/**'"),
  "Jenkinsfile.noMutationCarryArchive (the mutation score not archived for the next build)": without("allure-history/**, mutation-badge/**, reports/trivy-fresh.txt", "allure-history/**, reports/trivy-fresh.txt"),
};

const NOTIFY_FIXTURES: Record<string, string> = {
  "Jenkinsfile.notifyInAlways (call moved to post { always })": without(/\n {4}cleanup \{[\s\S]*?\n {4}\}\n(?= {2}\}\n\}\n$)/, "\n    cleanup {\n      script { echo 'done' }\n    }\n").replace(
    "    always {\n      script {\n",
    "    always {\n      script {\n        node('arm64 && docker && s3-browser') { notifyTelegram(notifyOn: 'ALL', silent: true) }\n",
  ),
  "Jenkinsfile.stepAfterNotify (a step after the call in cleanup)": without("          echo \"Telegram notification failed (the build result is unchanged): ${err.message}\"\n        }\n", "          echo \"Telegram notification failed (the build result is unchanged): ${err.message}\"\n        }\n        sh 'echo finished'\n"),
  "Jenkinsfile.stepInsideTry (a step after the call inside the node)": without("(isNightly() ? ' · nightly (extended lane)' : ''))\n", "(isNightly() ? ' · nightly (extended lane)' : ''))\n            sh 'echo finished'\n"),
  "Jenkinsfile.soundOnPr (sound for every red build)": without("(env.BRANCH_NAME == 'master' || isNightly()) && ", ""),
  "Jenkinsfile.soundOnUnstable (sound for an UNSTABLE build)": without("result == 'FAILURE' || result == 'ABORTED'", "result != 'SUCCESS'"),
  "Jenkinsfile.noTry (no try/catch around the call)": without(/ {8}try \{\n( {10}node\([^\n]*\n[^]*? {10}\}\n) {8}\} catch \(err\) \{\n[^\n]*\n {8}\}\n/, "$1"),
  "Jenkinsfile.noFlaky (message without the flaky count)": without(" · flaky tests: ${env.FLAKY_COUNT ?: 'not measured'}", ""),
};

describe("the Jenkinsfile is the Jenkins CI lane (repocheck)", () => {
  it("is a declarative pipeline with @Library('homelab'), the six options and stage timeouts", () => {
    expect(laneProblems(real)).toEqual([]);
  });

  it("runs Quality on arm64 && docker && s3-browser in a memory-capped node:22 container", () => {
    const quality = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /\bstages\s*\{/), /\bstage\('Quality'\)\s*\{/);
    expect(quality).toContain("onAgent('arm64 && docker && s3-browser', 20)");
    const helper = blockOf(codeOf(real), /^def nodeSh\(String cmd\)\s*\{/m);
    expect(helper).toMatch(/--memory 3g\b/);
    expect(helper).toMatch(/\bnode:22\b/);
  });

  it("orders the Quality steps npm ci, typecheck, lint, test:coverage, crap, ratchet:check, audit:prod, ci/trivy.sh, build, sbom", () => {
    expect(QUALITY_ORDER.map(([name]) => name)).toEqual([
      "npm ci", "typecheck", "lint", "test:coverage", "crap", "ratchet:check",
      "audit:prod", "ci/trivy.sh", "build", "sbom",
    ]);
    expect(laneProblems(real).filter((p) => p.startsWith("Quality"))).toEqual([]);
  });

  it.each(Object.entries(FIXTURES))("is red for %s", (_name, fixture) => {
    expect(laneProblems(fixture).length).toBeGreaterThan(0);
  });

  it("names the broken property in each red fixture", () => {
    const [concurrency, memory, order] = Object.values(FIXTURES).map((f) => laneProblems(f).join("; "));
    expect(concurrency).toContain("options lack disableConcurrentBuilds");
    expect(memory).toContain("--memory");
    expect(order).toMatch(/Quality runs [\w:/.]+ before lint/);
  });

  it("is red for a copy that lacks each of the six options", () => {
    for (const option of [
      /^\s*ansiColor\('xterm'\)\n/m,
      /^\s*timestamps\(\)\n/m,
      /^\s*buildDiscarder\([^\n]*\n/m,
      /^\s*copyArtifactPermission\([^\n]*\n/m,
      /^\s*timeout\(time: 200[^\n]*\n/m,
    ]) {
      expect(laneProblems(without(option, "")).length).toBeGreaterThan(0);
    }
  });

  it("is red for a copy with the wrong label, no reset or no stage timeout", () => {
    expect(laneProblems(without("gateStage('Quality')\n          // 20 minutes is the original quality job's bound; it is never raised (repocheckCiLane asserts it).\n          onAgent('arm64 && docker && s3-browser', 20)", "gateStage('Quality')\n          onAgent('linux', 20)")).join()).toContain("Quality label");
    expect(laneProblems(without("              sh 'git clean -ffdxq'\n              // ratchet", "              echo skip\n              // ratchet")).join()).toContain("git clean");
    expect(laneProblems(without(/onAgent\('arm64 && docker && s3-browser', 20\) \{(?=\n {12}try \{\n {14}beginCheckout)/, "node('arm64 && docker && s3-browser') {")).join()).toContain("stage timeout");
  });

  it("keeps Quality's timeout at or below the original 20-minute quality-job bound, with no retry or threshold loosened", () => {
    const quality = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /\bstages\s*\{/), /\bstage\('Quality'\)\s*\{/);
    const minutes = onAgentOf(quality)?.minutes ?? 0;
    expect(minutes).toBeGreaterThan(0);
    expect(minutes).toBeLessThanOrEqual(20);
    expect(quality).not.toMatch(/\bretry\s*\(/);
    expect(laneProblems(real).filter((p) => p.includes("timeout"))).toEqual([]);
  });

  it("is red when a stage timeout is raised above its original bound (Quality, Release dry-run, an e2e shard)", () => {
    const raise = (to: number) => laneProblems(without(/onAgent\('arm64 && docker && s3-browser', 20\)(?= \{\n {12}try \{\n {14}beginCheckout)/, `onAgent('arm64 && docker && s3-browser', ${to})`)).join("; ");
    expect(raise(21)).toContain("above the original 20-minute bound");
    expect(raise(60)).toContain("Quality timeout is 60 minutes");
    const dry = without("onAgent('amd64 && docker && s3-browser', 20)", "onAgent('amd64 && docker && s3-browser', 25)");
    expect(releaseProblems(dry).join("; ")).toContain("Release dry-run timeout is 25 minutes");
    const shard = without("queueBounded('free arm64 phone for E2E shard ' + index + '/3', 20)", "queueBounded('free arm64 phone for E2E shard ' + index + '/3', 41)");
    expect(e2eProblems(shard).join("; ")).toContain("E2E shard timeout is 41 minutes");
  });
});

describe("the Jenkinsfile posts the jenkins/gate commit status (repocheck)", () => {
  it("has no gate problem", () => {
    expect(gateProblems(real)).toEqual([]);
  });

  it("posts the context jenkins/gate with the states pending, success and failure", () => {
    const code = codeOf(real);
    expect(code).toMatch(/\\+"context\\+":\\+"jenkins\/gate\\+"/);
    expect(code).toContain("postGate('pending',");
    expect(code).toContain("finishGate('success',");
    expect(code).toContain("finishGate('failure',");
  });

  it("posts failure from post { unsuccessful }, which covers FAILURE and ABORTED, and success only from post { success }", () => {
    const post = blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /^ {2}post\s*\{/m);
    expect(blockOf(post, /\bunsuccessful\s*\{/)).toContain("finishGate('failure'");
    expect(blockOf(post, /\bsuccess\s*\{/)).toContain("finishGate('success'");
    // post { cleanup } exists only for the Telegram message (covered by the notification tests below).
    expect(post).not.toMatch(/\bfailure\s*\{/);
    expect(blockOf(post, /\bcleanup\s*\{/)).not.toContain("Gate(");
    // The reports of post { always } run on every outcome and never decide the gate.
    expect(blockOf(post, /\balways\s*\{/)).not.toContain("Gate(");
  });

  it("names the failed stage in the failure description", () => {
    expect(codeOf(real)).toMatch(/finishGate\('failure',[^\n]*\$\{env\.GATE_STAGE/);
    expect(codeOf(real)).toContain("gateStage('Quality')");
  });

  it("uses the token only inside withCredentials on github-n-orlov", () => {
    const code = codeOf(real);
    const body = blockOf(code, /\bwithCredentials\(\[[^\n]*\]\)\s*\{/);
    expect(body).toContain("GH_TOKEN");
    expect(body.length).toBeGreaterThan(0);
    expect(code.replace(body, "").replace("passwordVariable: 'GH_TOKEN'", "")).not.toContain("GH_TOKEN");
    expect(code).toContain("credentialsId: 'github-n-orlov'");
  });

  it("resolves the gate sha through ci/gate-sha.sh, never by taking a merge's first parent blindly", () => {
    const sha = blockOf(codeOf(real), /^def gateSha\(\)\s*\{/m);
    expect(sha).toContain("ci/gate-sha.sh");
    expect(sha).not.toContain("HEAD^1");
  });

  it("starts every gated checkout with beginCheckout, so the reflog holds this build's checkout only", () => {
    const text = codeOf(real);
    const begin = blockOf(text, /^def beginCheckout\(\)\s*\{/m);
    expect(begin).toContain('rm -f "$(git rev-parse --git-path logs/HEAD)"');
    expect(begin).toContain("gate-sha-boundary");
    // Quality has no stage agent (so no default checkout): onAgent's body starts with beginCheckout.
    expect(blockOf(text, /\bstage\('Quality'\)\s*\{/)).not.toMatch(/\bagent\s*\{/);
    expect(onAgentOf(blockOf(text, /\bstage\('Quality'\)\s*\{/))?.body).toMatch(/^\s*try \{\s*beginCheckout\(\)/);
    expect(blockOf(text, /^def finishGate\(/m)).toContain("beginCheckout()");
    expect(blockOf(text, /^def archiveReleaseCandidate\(/m)).toContain("beginCheckout()");
  });

  it.each(Object.entries(GATE_FIXTURES))("is red for %s", (_name, fixture) => {
    expect(gateProblems(fixture).length).toBeGreaterThan(0);
  });

  it("names the broken property in each red gate fixture", () => {
    const [ctx, failure, token] = Object.values(GATE_FIXTURES).map((f) => gateProblems(f).join("; "));
    expect(ctx).toContain("jenkins/gate");
    expect(failure).toContain("failure status");
    expect(token).toContain("outside withCredentials");
  });
});

describe("the Jenkinsfile runs the e2e suite as three parallel shards (repocheck)", () => {
  it("has no e2e problem", () => {
    expect(e2eProblems(real)).toEqual([]);
  });

  it("runs three shards scripts/e2e-docker.sh --shard=<i>/3 on arm64 && docker && s3-browser", () => {
    const code = codeOf(real);
    const parallel = blockOf(blockOf(blockOf(blockOf(code, /^pipeline\s*\{/m), /\bstages\s*\{/), /\bstage\('E2E'\)\s*\{/), /\bparallel\s*\{/);
    expect([...parallel.matchAll(/\bstage\('E2E shard (\d)\/3'\)/g)].map((m) => m[1])).toEqual(["1", "2", "3"]);
    expect([...parallel.matchAll(/\be2eShard\(\d\)/g)]).toHaveLength(3);
    expect(blockOf(code, /^def e2eShard\(int index\)\s*\{/m)).toContain('node("arm64 && docker && s3-browser${exclude}")');
    expect(code).toContain('scripts/e2e-docker.sh --shard=${index}/3');
  });

  it("wraps the shard body in lock(resource: \"s3b-e2e-${env.NODE_NAME}\")", () => {
    const body = blockOf(codeOf(real), /^def e2eShard\(int index\)\s*\{/m);
    expect(blockOf(body, /\block\(resource: "s3b-e2e-\$\{env\.NODE_NAME\}", skipIfLocked: true\)\s*\{/)).toContain("e2e-docker.sh");
  });

  it("removes the shard's s3b- containers and volumes in post { aborted } and post { cleanup }", () => {
    const code = codeOf(real);
    const parallel = blockOf(blockOf(blockOf(blockOf(code, /^pipeline\s*\{/m), /\bstages\s*\{/), /\bstage\('E2E'\)\s*\{/), /\bparallel\s*\{/);
    expect([...parallel.matchAll(/\be2eShardCleanup\(\d\)/g)]).toHaveLength(6);
    const cleanup = blockOf(code, /^def e2eShardCleanup\(int index\)\s*\{/m);
    expect(cleanup).toContain("docker rm -fv");
    expect(cleanup).toContain("docker volume rm");
    expect(cleanup).toContain("s3b-.*-${tag}");
  });

  it.each(Object.entries(E2E_FIXTURES))("is red for %s", (_name, fixture) => {
    expect(e2eProblems(fixture).length).toBeGreaterThan(0);
  });

  it("names the broken property in each red e2e fixture", () => {
    const [lock, cleanup, count, label] = Object.values(E2E_FIXTURES).map((f) => e2eProblems(f).join("; "));
    expect(lock).toContain("lock(resource:");
    expect(cleanup).toContain("post { aborted }");
    expect(cleanup).toContain("post { cleanup }");
    expect(count).toContain("2 shards, expected 3");
    expect(label).toContain("label is linux");
  });
});

describe("the Jenkinsfile runs the release dry run on the amd64 agent (repocheck)", () => {
  it("has no release dry-run problem", () => {
    expect(releaseProblems(real)).toEqual([]);
  });

  it("runs on amd64 && docker && s3-browser, on master always and elsewhere when a packaging path changed", () => {
    const stage = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /\bstages\s*\{/), /\bstage\('Release dry-run'\)\s*\{/);
    expect(stage).toContain("onAgent('amd64 && docker && s3-browser', 20)");
    const anyOf = blockOf(blockOf(stage, /\bwhen\s*\{/), /\banyOf\s*\{/);
    expect(anyOf).toContain("branch 'master'");
    expect(anyOf).toContain("env.PACKAGING_CHANGED == 'true'");
  });

  it("builds electron-builder --linux AppImage --x64 -p never and then runs scripts/smoke-appimage.sh", () => {
    const stage = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /\bstages\s*\{/), /\bstage\('Release dry-run'\)\s*\{/);
    const steps = blockOf(stage, /\bsteps\s*\{/);
    expect(steps).toContain("npx electron-builder --linux AppImage --x64 -p never");
    expect(steps.indexOf("scripts/smoke-appimage.sh")).toBeGreaterThan(steps.indexOf("electron-builder"));
  });

  it("lists the packaging inputs and the release definition files, in this order", () => {
    expect(RELEASE_PATHS).toEqual(expect.arrayContaining(["package.json", "Jenkinsfile.release", "ci/release-build.sh", "ci/release-stage.sh"]));
    const listed = [...blockOf(codeOf(real), /^def releasePaths\(\)\s*\{/m).matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(listed).toEqual(RELEASE_PATHS);
  });

  it.each(Object.entries(RELEASE_FIXTURES))("is red for %s", (_name, fixture) => {
    expect(releaseProblems(fixture).length).toBeGreaterThan(0);
  });

  it("names the broken property in each red release fixture", () => {
    const [x64, master, smoke, label, paths, workflow] = Object.values(RELEASE_FIXTURES).map((f) => releaseProblems(f).join("; "));
    expect(x64).toContain("--x64");
    expect(master).toContain("branch 'master'");
    expect(smoke).toContain("scripts/smoke-appimage.sh");
    expect(label).toContain("label is arm64");
    expect(paths).toContain("lacks package.json");
    expect(workflow).toContain("names a GitHub workflow file");
  });
});

// The nightly builds of 21 and 24 Nov 2026 (s3-browser/ci/master #22, #25) were aborted after 20 minutes in the queue:
// the Release dry-run stage's `options { timeout }` also wrapped its `agent` allocation, and every executor of int21h-ws,
// the one amd64 agent, was held by board and ralphd builds. PR-45 #1 was aborted the same way by an E2E shard's 20
// minutes running out while it waited for hotel. These tests pin the cure: every stage's bound starts on its node.
const ON_AGENT_FIXTURES: Record<string, string> = {
  "Jenkinsfile.stageAgent (Release dry-run back on a stage agent with a stage timeout)": without(
    /( {6}steps \{\n {8}script \{\n {10}gateStage\('Release dry-run'\))/,
    "      agent { label 'amd64 && docker && s3-browser' }\n      options { timeout(time: 20, unit: 'MINUTES') }\n$1",
  ),
  "Jenkinsfile.boundAroundQueue (body waits under the stage bound alone)": without(
    "timeout(time: queueWaitMinutes() + minutes, unit: 'MINUTES') {\n      body(bounded)",
    "timeout(time: minutes, unit: 'MINUTES') {\n      body(bounded)",
  ),
  "Jenkinsfile.noQueueError (queue timeout rethrown as a plain abort)": without(/\n\s*if \(!state\.started[^\n]*\n[^\n]*\n\s*\}/, ""),
  "Jenkinsfile.gateAfterAllocation (gate stage named on the node)": without(
    "          gateStage('Release dry-run')\n          onAgent('amd64 && docker && s3-browser', 20) {\n",
    "          onAgent('amd64 && docker && s3-browser', 20) {\n          gateStage('Release dry-run')\n",
  ),
  "Jenkinsfile.shardStageTimeout (E2E shard 1/3 back on a stage options timeout)": without(
    "        stage('E2E shard 1/3') {\n",
    "        stage('E2E shard 1/3') {\n          options { timeout(time: 20, unit: 'MINUTES') }\n",
  ),
  "Jenkinsfile.shardBoundOutsideLock (e2eShard runs its script outside bounded)": without(
    /( {12}env\."E2E_NODE_\$\{index\}" = env\.NODE_NAME\n {12})bounded \{(\n {14}checkout scm\n {14}sh 'git clean -ffdxq'\n {14}try \{\n {16}sh "CI=1 scripts\/e2e-docker\.sh --shard)/,
    "$1if (true) {$2",
  ),
  "Jenkinsfile.mutationStageAgent (Mutation back on a stage agent with a stage timeout)": without(
    /( {6}steps \{\n {8}script \{\n {10}gateStage\('Mutation'\))/,
    "      agent { label 'arm64 && docker && s3-browser' }\n      options { timeout(time: 90, unit: 'MINUTES') }\n$1",
  ),
};

/** Every problem of the queue-bounding fixtures, from each check that reads them. */
function allQueueProblems(f: string): string[] {
  return [...releaseProblems(f), ...onAgentProblems(f), ...queueProblems(f), ...e2eProblems(f)];
}

describe("the Jenkinsfile's stage bounds start once the executor is allocated, never in the queue (repocheck)", () => {
  it("has no onAgent, queue or shard-bound problem", () => {
    expect(onAgentProblems(real)).toEqual([]);
    expect(queueProblems(real)).toEqual([]);
    expect(shardBoundProblems(real, "e2eShard", "E2E shard", /scripts\/e2e-docker\.sh --shard=\$\{index\}\/3/)).toEqual([]);
    expect(shardBoundProblems(real, "soakShard", "Soak shard", /scripts\/e2e-docker\.sh --repeat-each=3 --shard=\$\{index\}\/3/)).toEqual([]);
  });

  it("gives no stage a stage agent or a stage options timeout, and takes every node through onAgent or queueBounded", () => {
    const names = stagesOf(real).map(([n]) => n);
    expect(names).toEqual(expect.arrayContaining(["Quality", "E2E shard 1/3", "Release dry-run", "Soak shard 3/3", "Stability", "Trivy fresh DB", "Mutation"]));
    const bounds = Object.fromEntries(stagesOf(real).map(([n, s]) => [n, onAgentOf(s)?.minutes]));
    expect(bounds).toMatchObject({ Quality: 20, "Release dry-run": 20, Stability: 45, "Trivy fresh DB": 20, Mutation: 90 });
    const code = codeOf(real);
    expect(blockOf(code, /^def e2eShard\(int index\)\s*\{/m)).toContain("queueBounded('free arm64 phone for E2E shard ' + index + '/3', 20)");
    expect(blockOf(code, /^def soakShard\(int index\)\s*\{/m)).toContain("queueBounded('free arm64 phone for Soak shard ' + index + '/3', 60)");
  });

  it("gives Release dry-run no stage agent and no stage options timeout, and takes int21h-ws through onAgent", () => {
    const stage = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /\bstages\s*\{/), /\bstage\('Release dry-run'\)\s*\{/);
    expect(blockOf(stage, /\bagent\s*\{/)).toBe("");
    expect(blockOf(stage, /\boptions\s*\{/)).toBe("");
    const steps = blockOf(stage, /\bsteps\s*\{/);
    expect(steps.indexOf("gateStage('Release dry-run')")).toBeLessThan(steps.indexOf("onAgent("));
    expect(blockOf(steps, /\bonAgent\('[^']*', \d+\)\s*\{/)).toContain("checkout scm");
  });

  it("bounds the queue wait separately and keeps the allowance at an hour or less", () => {
    expect(codeOf(real)).toMatch(/^def queueWaitMinutes\(\)\s*\{\s*return 60\s*\}/m);
  });

  it.each(Object.entries(ON_AGENT_FIXTURES))("is red for %s", (_name, fixture) => {
    expect(allQueueProblems(fixture).length).toBeGreaterThan(0);
  });

  it("names the broken property in each red queue-bounding fixture", () => {
    const [stageAgent, aroundQueue, noError, gateLate, shardOptions, shardOutside, mutation] = Object.values(ON_AGENT_FIXTURES).map((f) => allQueueProblems(f).join("; "));
    expect(stageAgent).toContain("wraps the wait for an executor");
    expect(stageAgent).toContain("stage Release dry-run takes a stage agent");
    expect(aroundQueue).toContain("under the queue allowance");
    expect(noError).toContain("error naming the busy agent");
    expect(gateLate).toContain("before it waits for an executor");
    expect(shardOptions).toContain("stage E2E shard 1/3 has a stage options timeout");
    expect(shardOutside).toContain("e2eShard's bound does not start inside the per-node lock");
    expect(mutation).toContain("stage Mutation has a stage options timeout");
  });
});

/**
 * One problem string per property of the shards' phone-refusal loop the Jenkinsfile lacks. A shard refused on a
 * phone (its lock taken) asks again for another phone; once every phone has refused it, the exclusions are reset
 * and the shard sleeps outside any node before it asks again, so it never asks for a label that matches no node
 * (master #51 and #52 starved on one). It keeps asking until queueBounded's allowance ends it: no attempt cap.
 */
function refusalLoopProblems(jenkinsfile: string): string[] {
  const code = codeOf(jenkinsfile);
  const problems: string[] = [];
  const phones = /^def e2ePhones\(\)\s*\{\s*return \[([^\]]*)\]\s*\}/m.exec(code)?.[1];
  const count = phones ? [...phones.matchAll(/'[^']+'/g)].length : 0;
  if (count !== 3) problems.push(`e2ePhones() names ${count} phones, expected the three (delta, hotel, bravo)`);
  const next = blockOf(code, /^def nextPhoneExclusion\(Map phones\)\s*\{/m);
  if (!next) problems.push("no nextPhoneExclusion(Map phones) helper");
  const reset = blockOf(next, /\bif \(phones\.refused\.size\(\) >= e2ePhones\(\)\.size\(\)\)\s*\{/);
  if (!/\bphones\.refused = \[\]/.test(reset)) problems.push("nextPhoneExclusion does not reset the exclusions once every phone refused the shard");
  if (!/\bsleep\(time: \d+, unit: 'SECONDS'\)/.test(reset)) problems.push("nextPhoneExclusion does not sleep before asking every phone again");
  // The script sandbox rejects Collection.clear() (PR-52 #1 died on it): the reset replaces the list instead.
  if (/\.clear\(\)/.test(code)) problems.push("the Jenkinsfile calls .clear(), which the script sandbox rejects");
  for (const name of ["e2eShard", "soakShard"]) {
    const body = blockOf(code, new RegExp(`^def ${name}\\(int index\\)\\s*\\{`, "m"));
    const queue = blockOf(body, /\bqueueBounded\([^\n]*\) \{(?= bounded ->)/);
    if (/\battempt\b/.test(body)) problems.push(`${name} caps its requests for a phone at a fixed number of attempts`);
    const loop = blockOf(queue, /\bwhile \(!ran\)\s*\{/);
    if (!loop) problems.push(`${name} does not keep asking for a phone until it runs (while (!ran))`);
    const nodeBody = blockOf(loop, /\bnode\("[^"]*\$\{exclude\}"\)\s*\{/);
    if (!/\bphones\.refused << env\.NODE_NAME\b/.test(nodeBody)) problems.push(`${name} does not record the phone that refused it`);
    if (/\bexclude\s*\+?=/.test(nodeBody) || /\bnextPhoneExclusion\(/.test(nodeBody)) problems.push(`${name} builds its exclusions (or sleeps) on a node, holding its executor`);
    if (!/\bexclude = nextPhoneExclusion\(phones\)/.test(loop.replace(nodeBody, ""))) problems.push(`${name} does not take its next exclusions from nextPhoneExclusion outside the node`);
  }
  return problems;
}

const REFUSAL_FIXTURES: Record<string, string> = {
  "Jenkinsfile.attemptCap (the old four-attempt loop)": without(
    /(def e2eShard[\s\S]*?)while \(!ran\) \{/,
    "$1for (int attempt = 0; attempt < 4 && !ran; attempt++) {",
  ),
  "Jenkinsfile.noReset (exclusions never reset)": without(/ {4}phones\.refused = \[\]\n/, ""),
  "Jenkinsfile.noSleep (asks again at once after a full round of refusals)": without(/ {4}sleep\(time: 30, unit: 'SECONDS'\)\n/, ""),
  "Jenkinsfile.excludeOnNode (soak exclusions built on the node)": without(
    /(def soakShard[\s\S]*?)phones\.refused << env\.NODE_NAME\n( {10}\}\n {8}\} finally \{\n {10}wipeWorkspace\(\)\n {8}\}\n {6}\}\n)( {6})if \(!ran\) \{\n {8}exclude = nextPhoneExclusion\(phones\)\n {6}\}\n/,
    "$1phones.refused << env.NODE_NAME\n            exclude = nextPhoneExclusion(phones)\n$2",
  ),
};

describe("the Jenkinsfile's shards never starve on a label no phone matches (repocheck)", () => {
  it("has no refusal-loop problem", () => {
    expect(refusalLoopProblems(real)).toEqual([]);
  });

  it.each(Object.entries(REFUSAL_FIXTURES))("is red for %s", (_name, fixture) => {
    expect(refusalLoopProblems(fixture).length).toBeGreaterThan(0);
  });

  it("names the broken property in each red refusal-loop fixture", () => {
    const [cap, reset, sleep, onNode] = Object.values(REFUSAL_FIXTURES).map((f) => refusalLoopProblems(f).join("; "));
    expect(cap).toContain("e2eShard caps its requests for a phone");
    expect(reset).toContain("does not reset the exclusions");
    expect(sleep).toContain("does not sleep");
    expect(onNode).toContain("soakShard builds its exclusions (or sleeps) on a node");
  });
});

describe("the Jenkinsfile publishes the reports in post { always } (repocheck)", () => {
  it("has no report problem", () => {
    expect(reportProblems(real)).toEqual([]);
  });

  it("records unit and e2e JUnit and builds one Allure report from the unit and all three shards' results", () => {
    const always = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /^ {2}post\s*\{/m), /\balways\s*\{/);
    expect(always).toContain("junit/junit.xml");
    expect(always).toContain("e2e-*/junit/e2e-junit.xml");
    expect(always).toContain("allure@3.20.1 generate");
    expect(always).toContain("--config scripts/allurerc.mjs");
    expect(always).toContain("cp previous/allure-history/history.jsonl allure-report/history.jsonl");
  });

  it("archives coverage, the ESLint JSON, the SBOM, the Trivy report and the Playwright report", () => {
    const always = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /^ {2}post\s*\{/m), /\balways\s*\{/);
    const archive = /archiveArtifacts artifacts: '([^']*)'/.exec(always)?.[1].split(/,\s*/);
    expect(archive).toEqual(expect.arrayContaining(["coverage/**", "reports/eslint.json", "sbom/**", "reports/trivy.txt", "e2e-*/playwright-report/**"]));
  });

  it.each(Object.entries(REPORT_FIXTURES))("is red for %s", (_name, fixture) => {
    expect(reportProblems(fixture).length).toBeGreaterThan(0);
  });

  it("names the broken property in each red report fixture", () => {
    const [junit, history, publish, summaryPublish, summaryRender, playwright, eslint, mutationBadge, neverSet, carryCopy, carryArchive] = Object.values(REPORT_FIXTURES).map((f) => reportProblems(f).join("; "));
    expect(carryCopy).toContain("does not copy the previous build's carried mutation score");
    expect(carryArchive).toContain("does not archive the carried mutation score");
    expect(mutationBadge).toContain("embeddable badge mutation");
    expect(neverSet).toContain("status and color");
    expect(summaryPublish).toContain("does not publish the CI summary page");
    expect(summaryRender).toContain("does not render the CI summary page");
    expect(junit).toContain("does not record the unit JUnit");
    expect(junit).toContain("junit sits outside post { always }");
    expect(history).toContain("copyArtifacts");
    expect(publish).toContain("publishHTML");
    expect(playwright).toContain("does not archive playwright-report/");
    expect(eslint).toContain("does not archive reports/eslint.json");
  });
});

describe("the Jenkinsfile posts the Telegram message last, in post { cleanup } (repocheck)", () => {
  it("has no notification problem", () => {
    expect(notifyProblems(real)).toEqual([]);
  });

  it("calls notifyTelegram on every result with the result and the flaky count, silent unless master/nightly FAILURE or ABORTED", () => {
    const cleanup = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /^ {2}post\s*\{/m), /\bcleanup\s*\{/);
    expect(cleanup).toContain("notifyTelegram(notifyOn: 'ALL', silent: !sound");
    expect(cleanup).toContain("Result: ${result}");
    expect(cleanup).toContain("flaky tests: ${env.FLAKY_COUNT");
    expect(cleanup).toContain("boolean sound = (env.BRANCH_NAME == 'master' || isNightly()) && (result == 'FAILURE' || result == 'ABORTED')");
  });

  it("is best-effort: the call sits in try/catch whose catch only logs, so an outage cannot change the result", () => {
    const cleanup = blockOf(blockOf(blockOf(codeOf(real), /^pipeline\s*\{/m), /^ {2}post\s*\{/m), /\bcleanup\s*\{/);
    expect(cleanup.indexOf("try {")).toBeGreaterThan(-1);
    expect(cleanup.indexOf("try {")).toBeLessThan(cleanup.indexOf("notifyTelegram("));
    expect(cleanup).toMatch(/catch \(err\) \{\s*echo "Telegram notification failed \(the build result is unchanged\)/);
    expect(cleanup).not.toMatch(/\b(error|unstable)\b/);
  });

  it.each(Object.entries(NOTIFY_FIXTURES))("is red for %s", (_name, fixture) => {
    expect(notifyProblems(fixture).length).toBeGreaterThan(0);
  });

  it("names the broken property in each red notification fixture", () => {
    const [inAlways, stepAfter, stepInside, soundOnPr, soundOnUnstable, noTry, noFlaky] = Object.values(NOTIFY_FIXTURES).map((f) => notifyProblems(f).join("; "));
    expect(inAlways).toContain("sits in post { always }");
    expect(stepAfter).toContain("not the last step");
    expect(stepInside).toContain("not the last step");
    expect(soundOnPr).toContain("sound condition");
    expect(soundOnUnstable).toContain("sound condition");
    expect(noTry).toContain("try/catch");
    expect(noFlaky).toContain("flaky count");
  });
});

describe("every node block of the Jenkinsfile deletes its workspace (repocheck)", () => {
  it("ends each node(...) block with wipeWorkspace() in a finally", () => {
    const nodes = real.match(/^\s*node\([^\n]*\) \{$/gm) ?? [];
    expect(nodes.length).toBeGreaterThanOrEqual(8);
    expect((real.match(/^\s*wipeWorkspace\(\)$/gm) ?? []).length).toBe(nodes.length);
    expect(real).toMatch(/def wipeWorkspace\(\) \{\n {2}cleanWs\(deleteDirs: true, disableDeferredWipeout: true, notFailBuild: true\)\n {2}dir\("\$\{env\.WORKSPACE\}@tmp"\) \{ deleteDir\(\) \}/);
  });
  it("deletes the release job's workspace in post { cleanup }", () => {
    const release = readFileSync(path.join(__dirname, "..", "..", "Jenkinsfile.release"), "utf8");
    expect(release).toMatch(/cleanup \{[\s\S]*cleanWs\(deleteDirs: true, disableDeferredWipeout: true, notFailBuild: true\)/);
  });
});
