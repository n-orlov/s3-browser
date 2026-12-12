// s3-browser CI on the homelab Jenkins: multibranch job s3-browser/ci (see SPEC.md section 5).
//
// Quality runs on an arm64 phone agent. The phones are musl hosts, so every Node
// command runs in a glibc node:22 container with a memory cap; only Trivy (it drives
// the docker daemon itself) runs on the agent. Agents are ephemeral: every node block deletes its
// own workspace and its @tmp sibling when it ends (wipeWorkspace), so each stage starts from a fresh
// checkout (the `git clean -ffdxq` stays as a guard). The npm cache lives outside the workspace.
//
// Shared library: github.com/n-orlov/jenkins-library (notifyTelegram and friends).
@Library('homelab') _

// Deletes the workspace this node block was given, and its @tmp sibling, on every outcome (called from a finally at the
// end of each node block). $WORKSPACE is exactly the allocation Jenkins leased to this block (the base name, or @2/@3 when a
// concurrent block on the same agent holds the base), so a sibling's live workspace is never touched. Never fails the build.
def wipeWorkspace() {
  cleanWs(deleteDirs: true, disableDeferredWipeout: true, notFailBuild: true)
  dir("${env.WORKSPACE}@tmp") { deleteDir() }
}

// One Node command in a throwaway node:22 container with the workspace mounted. Memory is
// capped (the phones are 6-8 GB and run other work); the npm cache lives on the agent so a
// build does not re-download 900 packages. Container name per build: a stage timeout that
// kills the shell can then be cleaned up by name.
//
// A failing command is recorded: env.GATE_STEP names it (the gate description and the Telegram message read it) and
// ci/capture.sh leaves reports/failure.txt (its name and the last lines of its output) for the CI summary page. The
// first failure wins, so a later step of a post block cannot hide the one that broke the build.
def nodeSh(String cmd) {
  withEnv(["S3B_CMD=${cmd}"]) {
    try {
      sh '''
        cache="${S3B_NPM_CACHE:-$HOME/.cache/s3b-npm}"
        mkdir -p "$cache"
        name="s3b-quality-$(printf %s "$BUILD_TAG" | tr -c 'A-Za-z0-9_.-' '-')"
        sh ci/capture.sh "$S3B_CMD" docker run --rm --name "$name" --memory 3g --memory-swap 3g \
          --user "$(id -u):$(id -g)" -v "$PWD:/app" -v "$cache:/npm-cache" -w /app \
          -e HOME=/tmp/home -e npm_config_cache=/npm-cache -e CI=1 -e S3B_CMD \
          -e npm_config_registry -e npm_config_fetch_timeout -e npm_config_fetch_retries \
          node:22 sh -c 'mkdir -p "$HOME" && git config --global --add safe.directory /app && eval "$S3B_CMD"'
      '''
    } catch (err) {
      if (!env.GATE_STEP) {
        env.GATE_STEP = cmd
      }
      throw err
    }
  }
}

// The nightly lane: a build started by the cron trigger, or by hand with EXTENDED ticked. The lane's own stages and
// the Telegram message's sound condition both ask this one question.
def isNightly() {
  return currentBuild.getBuildCauses('hudson.triggers.TimerTrigger$TimerTriggerCause').size() > 0 || params.EXTENDED == true
}

// Paths that can change the packaged app, as shell `case` patterns (`*` also matches `/`). The packaging inputs and
// the release definition files; a change to any of them makes the Release dry-run stage run; `master` runs it unconditionally.
def releasePaths() {
  return [
    'package.json',
    'build/**',
    'electron-builder*',
    'Jenkinsfile.release',
    'ci/release-build.sh',
    'ci/release-stage.sh',
    'vite.config.*',
    'tsconfig*.json',
  ]
}

// 'true' when the change against origin/master touches a packaging path. POSIX sh only: the phone agents have no bash.
// Run in Quality (which has the checkout and the fetched origin/master) so the Release dry-run stage can decide in
// `when` before it takes an amd64 executor.
def packagingChanged() {
  withEnv(["S3B_RELEASE_PATHS=${releasePaths().join(' ')}"]) {
    return sh(returnStdout: true, script: '''
      set -f
      git diff --name-only origin/master...HEAD | while IFS= read -r file; do
        for pattern in $S3B_RELEASE_PATHS; do
          case "$file" in $pattern) echo true; exit 0 ;; esac
        done
      done | head -n 1
    ''').trim() == 'true' ? 'true' : 'false'
  }
}

// The sha a status belongs to: the revision Jenkins selected for this build (the PR head for a PR build, the branch
// revision otherwise). ci/gate-sha.sh resolves it from the HEAD reflog of this build's own checkout (see beginCheckout),
// never from the fetched PR ref (which moves when the PR is pushed again before the checkout), from the commit's shape
// or from what earlier builds left in a reused workspace: when the last entry that moved HEAD is Jenkins' target merge it
// is the commit that merge started from (the pinned head), otherwise HEAD, so a PR head that is itself a merge commit is
// never replaced by its first parent, and a head equal to an earlier build's merge or fast-forward result is itself.
def gateSha() {
  return sh(returnStdout: true, script: 'sh ci/gate-sha.sh').trim()
}

// Starts a gated checkout: the workspace persists between builds, and so does the HEAD reflog with the merges and
// fast-forwards of earlier builds, which git cannot tell from this build's when both end at the same commit. So the
// reflog is emptied first and the commit HEAD stands on is recorded in .git/gate-sha-boundary; from here on the reflog
// holds this build's checkout and nothing else. It is inline shell because the workspace may hold no ci/ yet.
def beginCheckout() {
  sh '''
    set -eu
    [ -d .git ] || git init -q
    git config core.logAllRefUpdates true
    boundary=$(git rev-parse -q --verify HEAD^{commit} || git hash-object -t tree /dev/null | tr 0-9a-f 0)
    rm -f "$(git rev-parse --git-path logs/HEAD)"
    echo "$boundary" > "$(git rev-parse --git-path gate-sha-boundary)"
  '''
  checkout scm
}

// Names the stage a failure post reports. Every stage calls it first.
def gateStage(String name) {
  env.GATE_STAGE = name
}

// Posts the custom commit status jenkins/gate (the required check) on the PR head. The token is
// only ever read inside withCredentials. The description is stripped to a safe alphabet because it
// is spliced into a JSON body by the shell.
def postGate(String state, String desc) {
  String safe = desc.replaceAll('[^A-Za-z0-9 :._/-]', '').take(140)
  withCredentials([usernamePassword(credentialsId: 'github-n-orlov', usernameVariable: 'GH_USER', passwordVariable: 'GH_TOKEN')]) {
    withEnv(["GATE_STATE=${state}", "GATE_DESC=${safe}"]) {
      sh '''
        curl -fsS -o /dev/null -X POST \
          -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
          "https://api.github.com/repos/n-orlov/s3-browser/statuses/$GATE_SHA" \
          -d "{\\"state\\":\\"$GATE_STATE\\",\\"context\\":\\"jenkins/gate\\",\\"description\\":\\"$GATE_DESC\\",\\"target_url\\":\\"${BUILD_URL}\\"}"
      '''
    }
  }
}

// The final status, from post (the pipeline agent is none, so it takes a node; a build that never
// reached a checkout takes one here).
def finishGate(String state, String desc) {
  node('arm64 && docker && s3-browser') {
    try {
      if (!env.GATE_SHA) {
        beginCheckout()
        env.GATE_SHA = gateSha()
      }
      postGate(state, desc)
    } finally {
      wipeWorkspace()
    }
  }
}

// The release candidate of a green master build: which job, which build number, which sha. s3-browser/release copies
// it (copyArtifacts, lastSuccessful or CI_BUILD) and releases that sha, never master's tip. Only post { success } of a
// master build calls it. The pipeline agent is none, so it takes a node; the sha is the one the gate status names.
def archiveReleaseCandidate() {
  node('arm64 && docker && s3-browser') {
    try {
      if (!env.GATE_SHA) {
        beginCheckout()
        env.GATE_SHA = gateSha()
      }
      writeFile file: 'release-candidate.json',
                text: "{\"job\": \"${env.JOB_NAME}\", \"build\": ${env.BUILD_NUMBER}, \"sha\": \"${env.GATE_SHA}\"}\n"
      archiveArtifacts artifacts: 'release-candidate.json', fingerprint: true
    } finally {
      wipeWorkspace()
    }
  }
}

// The minutes a stage may spend in the queue for an executor (and, for a shard, a phone whose per-node lock is free),
// on top of its own bound. A declarative stage's `options { timeout }` also wraps its `agent` allocation, and a
// timeout around `node` wraps the queue, so a busy agent burns the stage bound before the stage runs a step: the
// nightly builds of 21 and 24 Nov 2026 were aborted when the Release dry-run stage's 20 minutes ran out waiting for an
// executor on int21h-ws, the one amd64 agent, which board's CI fans out over and where a ralphd build holds an executor
// while it waits for its lock; PR-45 #1 was aborted when an E2E shard's 20 minutes ran out waiting for hotel. So no
// stage carries a stage `agent` or a stage `options { timeout }`: every stage takes its node through queueBounded.
def queueWaitMinutes() {
  return 60
}

// Runs body(bounded) under the queue allowance: body waits for its node (and lock) however it needs to, and once it
// holds them it calls bounded { work }, which runs work under the stage's own bound of `minutes`; that bound starts
// there, never in the queue. If the allowance runs out before bounded was called, the stage fails with an error that
// names what it waited for, instead of being aborted as a timeout of a stage that never started. An abort once the
// work has started, or a user abort, is rethrown unchanged. The caller names the stage for the gate first, so a stage
// still in the queue is the one a failure names. The outer timeout is the allowance plus the bound, so work that
// started within the allowance always has its full bound.
def queueBounded(String what, int minutes, Closure body) {
  long queued = System.currentTimeMillis()
  Map state = [started: false]
  Closure bounded = { Closure work ->
    state.started = true
    long waited = ((System.currentTimeMillis() - queued) / 1000L) as long
    echo "On ${env.NODE_NAME} after ${waited} s in the queue; the ${minutes}-minute stage bound starts now"
    timeout(time: minutes, unit: 'MINUTES') {
      work()
    }
  }
  try {
    timeout(time: queueWaitMinutes() + minutes, unit: 'MINUTES') {
      body(bounded)
    }
  } catch (org.jenkinsci.plugins.workflow.steps.FlowInterruptedException e) {
    if (!state.started && System.currentTimeMillis() - queued >= queueWaitMinutes() * 60000L) {
      error "No ${what} within ${queueWaitMinutes() + minutes} minutes: the agents were busy and the stage never started"
    }
    throw e
  }
}

// Runs body on a node of `label` under the stage bound of `minutes`, which starts once the executor is allocated
// (it covers the checkout, which the body does itself); the queue wait is bounded by queueBounded's allowance.
def onAgent(String label, int minutes, Closure body) {
  queueBounded("executor on '${label}'", minutes) { bounded ->
    node(label) {
      try {
        bounded(body)
      } finally {
        wipeWorkspace()
      }
    }
  }
}

// The arm64 phones with the s3-browser label, the nodes an e2e or soak shard can run on (sizes below, at e2eShard).
// Change this list when a phone joins or leaves the label: nextPhoneExclusion only counts it.
def e2ePhones() {
  return ['delta', 'hotel', 'bravo']
}

// The label suffix (` && !<node>` per refused node) for a shard's next request for a phone, outside any node. The
// refusals live in a map the caller holds (phones.refused): the script sandbox rejects Collection.clear(), so the
// reset replaces the list instead (PR-52 #1 failed with RejectedAccessException on clear).
// Once every phone has refused the shard, the exclusions would match no node at all, and a node() on such a label
// waits in the queue forever, even after the locks free up: master #51 and #52 starved that way when another build
// held all three phone locks (each shard was refused three times within seconds, its fourth and last request matched
// no node, and the stage failed when queueBounded's allowance ran out, long after the other build had finished
// green). So the refusals are forgotten instead, and the shard sleeps 30 seconds, holding no executor, before it asks
// any phone again; it keeps asking until it gets a lock, and only queueBounded's allowance caps the waiting.
def nextPhoneExclusion(Map phones) {
  if (phones.refused.size() >= e2ePhones().size()) {
    phones.refused = []
    sleep(time: 30, unit: 'SECONDS')
  }
  String exclude = ''
  for (String name : phones.refused) {
    exclude += " && !${name}"
  }
  return exclude
}

// One e2e shard of three, on an arm64 phone of its own. The phones are small (delta 2 executors / 7.5 GB,
// hotel 8 GB, bravo 6 GB) and a shard wants ~3 GB for Playwright plus 1 GB for LocalStack, so the lock admits
// one shard per agent at a time. Waiting for that lock on a node would hold an executor and serialise two
// shards on the same phone (delta has two executors), so a shard that finds its node's lock taken gives the
// executor back and asks again for a node other than the ones it was refused on (nextPhoneExclusion). The node
// a shard ran on is kept in E2E_NODE_<i> for its cleanup. The run id scripts/e2e-docker.sh puts in its container
// names is derived from BUILD_TAG the same way e2eShardCleanup does.
def e2eShard(int index) {
  gateStage('E2E')
  String exclude = ''
  Map phones = [refused: []]
  boolean ran = false
  // 20 minutes per shard on its phone (the original e2e job's bound was 40); the queue and the refusals do not count.
  queueBounded('free arm64 phone for E2E shard ' + index + '/3', 20) { bounded ->
    while (!ran) {
      node("arm64 && docker && s3-browser${exclude}") {
        try {
          lock(resource: "s3b-e2e-${env.NODE_NAME}", skipIfLocked: true) {
            ran = true
            env."E2E_NODE_${index}" = env.NODE_NAME
            bounded {
              checkout scm
              sh 'git clean -ffdxq'
              try {
                sh "CI=1 scripts/e2e-docker.sh --shard=${index}/3"
              } finally {
                // On every outcome: the pipeline's post { always } builds the reports from these.
                stash name: "e2e-results-${index}", allowEmpty: true,
                      includes: 'junit/**, allure-results/**, playwright-report/**, test-results/results.json'
              }
            }
          }
          if (!ran) {
            phones.refused << env.NODE_NAME
          }
        } finally {
          wipeWorkspace()
        }
      }
      if (!ran) {
        exclude = nextPhoneExclusion(phones)
      }
    }
  }
  if (!ran) {
    error "E2E shard ${index}/3 found no free arm64 phone"
  }
}

// One soak shard of three: the e2e suite with every test repeated three times (`--repeat-each=3`), on an arm64 phone of its own under the same per-node lock and node-refusal loop (nextPhoneExclusion) as e2eShard. Retries stay 0,
// so a test that fails in even one repeat fails the shard. Whatever the outcome, the
// shard's results are stashed for the pipeline's post { always }, which runs ci/mark-flaky.mjs over all three shards'
// JSON reports at once (--shard spreads the repeats of a test over the shards, so one shard's report cannot show a
// fail-then-pass test). The node is kept in
// E2E_NODE_<i>, which e2eShardCleanup(i) reads, so the soak stage's post removes its containers like the E2E stage's.
def soakShard(int index) {
  gateStage('Soak')
  String exclude = ''
  Map phones = [refused: []]
  boolean ran = false
  // 60 minutes per shard on its phone; the queue and the refusals do not count.
  queueBounded('free arm64 phone for Soak shard ' + index + '/3', 60) { bounded ->
    while (!ran) {
      node("arm64 && docker && s3-browser${exclude}") {
        try {
          lock(resource: "s3b-e2e-${env.NODE_NAME}", skipIfLocked: true) {
            ran = true
            env."E2E_NODE_${index}" = env.NODE_NAME
            bounded {
              checkout scm
              sh 'git clean -ffdxq'
              try {
                sh "CI=1 scripts/e2e-docker.sh --repeat-each=3 --shard=${index}/3"
              } finally {
                stash name: "soak-results-${index}", allowEmpty: true,
                      includes: 'junit/**, test-results/results.json'
              }
            }
          }
          if (!ran) {
            phones.refused << env.NODE_NAME
          }
        } finally {
          wipeWorkspace()
        }
      }
      if (!ran) {
        exclude = nextPhoneExclusion(phones)
      }
    }
  }
  if (!ran) {
    error "Soak shard ${index}/3 found no free arm64 phone"
  }
}

// Removes what a shard left behind when it was aborted or its script could not run its own trap, on the
// node the shard ran on: the shard's s3b- containers (with their anonymous volumes), any named volume they
// mounted and its network.
def e2eShardCleanup(int index) {
  String nodeName = env."E2E_NODE_${index}"
  if (!nodeName) {
    return
  }
  node(nodeName) {
    try {
      withEnv(["S3B_SHARD=${index}"]) {
        sh '''
          tag="$(printf %s "$BUILD_TAG" | tr -c 'A-Za-z0-9_.-' '-')-shard${S3B_SHARD}-"
          ids="$(docker ps -aq --filter "name=s3b-.*-${tag}" || true)"
          vols=""
          for id in $ids; do
            vols="$vols $(docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' "$id" 2>/dev/null || true)"
          done
          if [ -n "$ids" ]; then docker rm -fv $ids >/dev/null 2>&1 || true; fi
          if [ -n "$(echo $vols)" ]; then docker volume rm $vols >/dev/null 2>&1 || true; fi
          nets="$(docker network ls -q --filter "name=s3b-e2e-${tag}" || true)"
          if [ -n "$nets" ]; then docker network rm $nets >/dev/null 2>&1 || true; fi
        '''
      }
    } finally {
      wipeWorkspace()
    }
  }
}

pipeline {
  // Each stage names its own agent: a build must not hold a phone while another stage runs elsewhere.
  agent none

  options {
    ansiColor('xterm')
    timestamps()
    buildDiscarder(logRotator(numToKeepStr: '30'))
    disableConcurrentBuilds()
    timeout(time: 200, unit: 'MINUTES')   // ceiling; stages carry their own
    // s3-browser/release reads release-candidate.json; this job's own next build
    // reads the Allure history (patterns match the copier's absolute name).
    copyArtifactPermission('/s3-browser/release,/s3-browser/ci/*')
  }

  // On demand the nightly lane (Soak, Stability, Trivy fresh DB and, with it, Mutation) runs on any branch or PR.
  parameters {
    booleanParam(name: 'EXTENDED', defaultValue: false,
                 description: 'Extended CI: e2e soak (3 repeats), three clean-state unit runs, Trivy with a fresh DB, Stryker mutation')
  }

  // The nightly cron exists on master only; every other branch gets an empty spec (no trigger).
  triggers {
    cron(env.BRANCH_NAME == 'master' ? '17 2 * * *' : '')
  }

  stages {
    // Every stage takes its node through onAgent/queueBounded (no stage `agent`, no stage `options { timeout }`), so its
    // bound starts on the node; with no stage agent there is no default checkout, so each body checks out itself.
    stage('Quality') {
      steps {
        script {
          gateStage('Quality')
          // 20 minutes is the original quality job's bound; it is never raised (repocheckCiLane asserts it).
          onAgent('arm64 && docker && s3-browser', 20) {
            try {
              beginCheckout()
              env.GATE_SHA = gateSha()
              postGate('pending', 'Build running')
              // The workspace persists between builds: start from the checkout alone.
              sh 'git clean -ffdxq'
              // ratchet:check compares against the merge base with origin/master, which a PR
              // merge checkout may not carry as a ref.
              sh 'git fetch --no-tags origin +refs/heads/master:refs/remotes/origin/master'
              env.PACKAGING_CHANGED = packagingChanged()
              // ISO weekday of the build in UTC (1 = Monday): the Mutation stage's weekly guard reads it in `when`.
              env.BUILD_DAY = sh(returnStdout: true, script: 'date -u +%u').trim()
              nodeSh('npm ci --no-audit --no-fund')
              nodeSh('npm run typecheck')
              // The ESLint JSON report is written first (a red lint still leaves it) and archived by post { always }.
              nodeSh('npm run lint:report || true')
              nodeSh('npm run lint')
              nodeSh('npm run test:coverage')
              nodeSh('npm run crap')
              nodeSh('npm run ratchet:check')
              nodeSh('npm run audit:prod -- --registry=https://registry.npmjs.org/')
              try {
                sh 'sh ci/capture.sh ci/trivy.sh ci/trivy.sh'
              } catch (err) {
                if (!env.GATE_STEP) {
                  env.GATE_STEP = 'ci/trivy.sh'
                }
                throw err
              }
              nodeSh('npm run build')
              nodeSh('npm run sbom')
            } finally {
              // Whatever the stage produced, red or green, goes to the reports in the pipeline's post { always }.
              stash name: 'quality-results', allowEmpty: true,
                    includes: 'junit/**, coverage/**, allure-results-unit/**, reports/**, sbom/**'
            }
          }
        }
      }
    }

    // Three shards of the Playwright suite, one per phone (e2eShard takes the node and the per-node lock).
    stage('E2E') {
      parallel {
        stage('E2E shard 1/3') {
          steps {
            script { e2eShard(1) }
          }
          post {
            aborted {
              script { e2eShardCleanup(1) }
            }
            cleanup {
              script { e2eShardCleanup(1) }
            }
          }
        }
        stage('E2E shard 2/3') {
          steps {
            script { e2eShard(2) }
          }
          post {
            aborted {
              script { e2eShardCleanup(2) }
            }
            cleanup {
              script { e2eShardCleanup(2) }
            }
          }
        }
        stage('E2E shard 3/3') {
          steps {
            script { e2eShard(3) }
          }
          post {
            aborted {
              script { e2eShardCleanup(3) }
            }
            cleanup {
              script { e2eShardCleanup(3) }
            }
          }
        }
      }
    }

    // Builds the x64 AppImage and smoke-tests it headless, on the amd64 agent: the phones are arm64 and the smoke test
    // cannot run an x64 binary there. Runs on master always, elsewhere only when the change touches a packaging path
    // (PACKAGING_CHANGED, set in Quality); `beforeAgent` decides before an executor is taken. Never publishes.
    // int21h-ws is shared with other jobs, so the stage takes it through onAgent: no stage `agent` and no stage
    // `options { timeout }`, whose bound would include the wait for a free executor; the 20 minutes start on the node.
    stage('Release dry-run') {
      when {
        beforeAgent true
        anyOf {
          branch 'master'
          expression { env.PACKAGING_CHANGED == 'true' }
        }
      }
      steps {
        script {
          gateStage('Release dry-run')
          onAgent('amd64 && docker && s3-browser', 20) {
            checkout scm
            sh 'git clean -ffdxq'
            nodeSh('npm ci --no-audit --no-fund')
            nodeSh('npm run build')
            // --x64 is explicit so the build does not depend on the agent's architecture. The Electron and
            // electron-builder downloads go to the agent's npm cache directory instead of the throwaway container.
            nodeSh('ELECTRON_CACHE=/npm-cache/electron ELECTRON_BUILDER_CACHE=/npm-cache/electron-builder npx electron-builder --linux AppImage --x64 -p never')
            sh 'S3B_SMOKE_DOCKER_ARGS="--memory 3g" scripts/smoke-appimage.sh'
          }
        }
      }
    }

    // The nightly lane (isNightly(): the cron on master, or EXTENDED ticked), arm64 phones only. Soak is the e2e suite with
    // every test repeated three times, in three shards on distinct phones under the per-node lock (soakShard).
    stage('Soak') {
      when { expression { isNightly() } }
      parallel {
        stage('Soak shard 1/3') {
          steps {
            script { soakShard(1) }
          }
          post {
            aborted {
              script { e2eShardCleanup(1) }
            }
            cleanup {
              script { e2eShardCleanup(1) }
            }
          }
        }
        stage('Soak shard 2/3') {
          steps {
            script { soakShard(2) }
          }
          post {
            aborted {
              script { e2eShardCleanup(2) }
            }
            cleanup {
              script { e2eShardCleanup(2) }
            }
          }
        }
        stage('Soak shard 3/3') {
          steps {
            script { soakShard(3) }
          }
          post {
            aborted {
              script { e2eShardCleanup(3) }
            }
            cleanup {
              script { e2eShardCleanup(3) }
            }
          }
        }
      }
    }

    // Three unit runs, each from a clean state (git clean, then npm ci), retries still 0. A run that fails does not stop the
    // others: every run's JSON report is kept, ci/mark-flaky.mjs marks the fail-then-pass tests in the last run's JUnit and
    // writes the flaky count, and only then does the stage fail if any run failed (a flaky test is marked, never hidden).
    stage('Stability') {
      when {
        beforeAgent true
        expression { isNightly() }
      }
      steps {
        script {
          gateStage('Stability')
          onAgent('arm64 && docker && s3-browser', 45) {
            try {
              checkout scm
              sh 'git clean -ffdxq && mkdir stability-out'
              for (int run = 1; run <= 3; run++) {
                sh 'git clean -ffdxq -e stability-out'
                nodeSh('npm ci --no-audit --no-fund')
                nodeSh("npx vitest run || touch stability-out/failed; cp junit/vitest-results.json stability-out/run-${run}.json && cp junit/junit.xml stability-out/junit-${run}.xml")
              }
              nodeSh('mkdir -p reports && cp stability-out/junit-3.xml reports/stability-junit.xml && node ci/mark-flaky.mjs --junit reports/stability-junit.xml --count-file reports/flaky-count-stability.txt stability-out/run-1.json stability-out/run-2.json stability-out/run-3.json')
              if (fileExists('stability-out/failed')) {
                error 'A stability run failed (retries are 0): see the marked JUnit and the flaky count'
              }
            } finally {
              stash name: 'stability-results', allowEmpty: true, includes: 'reports/**, stability-out/**'
            }
          }
        }
      }
    }

    // Trivy with a freshly downloaded vulnerability DB (ci/trivy.sh --fresh drops the agent's cached DB first); the same
    // blocking gate as Quality's.
    stage('Trivy fresh DB') {
      when {
        beforeAgent true
        expression { isNightly() }
      }
      steps {
        script {
          gateStage('Trivy fresh DB')
          onAgent('arm64 && docker && s3-browser', 20) {
            try {
              checkout scm
              sh 'git clean -ffdxq'
              sh 'TRIVY_REPORT=reports/trivy-fresh.txt ci/trivy.sh --fresh'
            } finally {
              stash name: 'trivy-fresh-results', allowEmpty: true, includes: 'reports/trivy-fresh.txt'
            }
          }
        }
      }
    }

    // Stryker over the eight-module set of stryker.config.mjs (SPEC section 4), weekly: only in the nightly lane
    // (isNightly()) and only when the build day is Monday (BUILD_DAY, set in Quality) or EXTENDED is ticked.
    // `beforeAgent` decides before an executor is taken. `npm run mutation` runs in the memory-capped node:22
    // container (nodeSh), fails the stage on a whole-run or per-module score under the break, and always leaves
    // reports/mutation/; a finally on the node publishes the HTML report and stashes the JSON for the `mutation` badge
    // that the pipeline's post { always } sets from the score.
    stage('Mutation') {
      when {
        beforeAgent true
        allOf {
          expression { isNightly() }
          anyOf {
            expression { env.BUILD_DAY == '1' }
            expression { params.EXTENDED == true }
          }
        }
      }
      steps {
        script {
          gateStage('Mutation')
          onAgent('arm64 && docker && s3-browser', 90) {
            try {
              checkout scm
              sh 'git clean -ffdxq'
              nodeSh('npm ci --no-audit --no-fund')
              nodeSh('npm run mutation')
            } finally {
              publishHTML([reportName: 'Mutation', reportDir: 'reports/mutation', reportFiles: 'mutation.html',
                           keepAll: true, alwaysLinkToLastBuild: true, allowMissing: true])
              stash name: 'mutation-results', allowEmpty: true, includes: 'reports/mutation/**'
            }
          }
        }
      }
    }
  }

  post {
    // Reports on every outcome, so a red build still shows what ran. The pipeline agent is none: the reports
    // are built on a phone from the stashes Quality and the e2e shards left (a stash a stage never reached is skipped).
    always {
      script {
        node('arm64 && docker && s3-browser') {
          try {
            checkout scm
            sh 'git clean -ffdxq'
            Map stashes = ['quality-results': '.', 'e2e-results-1': 'e2e-1', 'e2e-results-2': 'e2e-2', 'e2e-results-3': 'e2e-3',
                                'mutation-results': '.',
                                'stability-results': '.', 'trivy-fresh-results': '.',
                                'soak-results-1': 'soak-1', 'soak-results-2': 'soak-2', 'soak-results-3': 'soak-3']
            for (def entry : stashes.entrySet()) {
              try {
                dir(entry.value) {
                  unstash entry.key
                }
              } catch (err) {
                echo "No stash ${entry.key} (its stage did not reach the end): ${err.message}"
              }
            }
            // The soak's flaky marking: one run of ci/mark-flaky.mjs over the JSON reports of all three shards (their JUnit
            // files are rewritten in place), since --shard spreads a test's repeats over the shards. Skipped when the
            // soak did not run or a shard left no report.
            String soakJunit = ''
            String soakReports = ''
            for (int shard = 1; shard <= 3; shard++) {
              if (fileExists("soak-${shard}/test-results/results.json") && fileExists("soak-${shard}/junit/e2e-junit.xml")) {
                soakJunit += " --junit soak-${shard}/junit/e2e-junit.xml"
                soakReports += " soak-${shard}/test-results/results.json"
              }
            }
            if (soakReports) {
              catchError(buildResult: 'UNSTABLE', stageResult: 'FAILURE') {
                nodeSh("mkdir -p reports && node ci/mark-flaky.mjs${soakJunit} --count-file reports/flaky-count-soak.txt${soakReports}")
              }
            }
            // The nightly lane's flaky count: the sum of what ci/mark-flaky.mjs wrote for Stability and for the soak.
            // Absent when none of them ran, which the summary and the Telegram message read as "not measured".
            int flakyTotal = 0
            boolean flakyMeasured = false
            for (String counted : ['reports/flaky-count-stability.txt', 'reports/flaky-count-soak.txt']) {
              if (fileExists(counted)) {
                flakyMeasured = true
                flakyTotal += readFile(counted).trim().toInteger()
              }
            }
            if (flakyMeasured) {
              writeFile file: 'reports/flaky-count.txt', text: "${flakyTotal}\n"
            }
            // Unit JUnit from Quality, e2e JUnit from each shard. skipMarkingBuildUnstable: a failing test already fails its stage.
            junit testResults: 'junit/junit.xml, e2e-*/junit/e2e-junit.xml', allowEmptyResults: true,
                  skipMarkingBuildUnstable: true, skipPublishingChecks: true
            // One Allure report from the unit and every shard's e2e results, with the trend history of the previous
            // build (history.jsonl inside the archived allure-history/) copied in before it is generated. The same copy
            // brings the previous build's mutation-badge/score.txt, which the mutation badge shows when Stryker did not run.
            copyArtifacts projectName: env.JOB_NAME, selector: lastCompleted(), filter: 'allure-history/**, mutation-badge/**',
                          target: 'previous', optional: true, fingerprintArtifacts: false
            catchError(buildResult: 'UNSTABLE', stageResult: 'FAILURE') {
              sh '''
                mkdir -p allure-report allure-history
                if [ -f previous/allure-history/history.jsonl ]; then cp previous/allure-history/history.jsonl allure-report/history.jsonl; fi
                inputs=""
                for d in allure-results-unit e2e-1/allure-results e2e-2/allure-results e2e-3/allure-results; do
                  if [ -d "$d" ]; then inputs="$inputs $d"; fi
                done
                echo "$inputs" > allure-inputs.txt
              '''
              nodeSh('npx --yes allure@3.20.1 generate $(cat allure-inputs.txt) --config scripts/allurerc.mjs --output allure-report')
              sh 'if [ -f allure-report/history.jsonl ]; then cp allure-report/history.jsonl allure-history/history.jsonl; fi'
            }
            publishHTML([reportName: 'Allure', reportDir: 'allure-report', reportFiles: 'index.html',
                         keepAll: true, alwaysLinkToLastBuild: true, allowMissing: true])
            // The CI summary page: unit and e2e counts, coverage against the thresholds, CRAP and the flaky count,
            // rendered by scripts/summary from the reports above (a missing report reads as "no data").
            catchError(buildResult: 'UNSTABLE', stageResult: 'FAILURE') {
              nodeSh('node scripts/summary/summary.ts html ci-summary')
            }
            publishHTML([reportName: 'CI summary', reportDir: 'ci-summary', reportFiles: 'index.html',
                         keepAll: true, alwaysLinkToLastBuild: true, allowMissing: true])
            // The flaky count for the Telegram message in post { cleanup } (ci/mark-flaky.mjs writes it in the nightly lane).
            env.FLAKY_COUNT = fileExists('reports/flaky-count.txt') ? readFile('reports/flaky-count.txt').trim() : 'not measured'
            // README badges, served publicly at https://int21h.mooo.com/jenkins-static/s3-browser/ci/<branch>/<id>.svg
            // (`build` is the plugin's own). Declared on every build, so a build without a report shows "not run" and
            // never the previous build's numbers, except `mutation`, which carries the last measured score forward
            // (mutation-badge/score.txt); scripts/badges/jenkins.ts computes status and colour from the reports.
            def badges = [
              tests: addEmbeddableBadgeConfiguration(id: 'tests', subject: 'tests', status: 'not run', color: 'lightgrey'),
              coverage: addEmbeddableBadgeConfiguration(id: 'coverage', subject: 'coverage', status: 'not run', color: 'lightgrey'),
              quality: addEmbeddableBadgeConfiguration(id: 'quality', subject: 'quality', status: 'not run', color: 'lightgrey'),
              mutation: addEmbeddableBadgeConfiguration(id: 'mutation', subject: 'mutation', status: 'not run', color: 'lightgrey'),
            ]
            catchError(buildResult: 'UNSTABLE', stageResult: 'FAILURE') {
              nodeSh('npm run --silent badges:ci -- ci-summary/badges.txt')
              for (String line : readFile('ci-summary/badges.txt').split('\n')) {
                int eq = line.indexOf('=')
                int bar = line.lastIndexOf('|')
                if (eq > 0 && bar > eq && badges.containsKey(line.substring(0, eq))) {
                  badges[line.substring(0, eq)].setStatus(line.substring(eq + 1, bar))
                  badges[line.substring(0, eq)].setColor(line.substring(bar + 1))
                }
              }
            }
            archiveArtifacts artifacts: 'coverage/**, reports/eslint.json, sbom/**, reports/trivy.txt, e2e-*/playwright-report/**, allure-history/**, mutation-badge/**, reports/trivy-fresh.txt, reports/flaky-count.txt, reports/stability-junit.xml, stability-out/**, soak-*/junit/**, reports/flaky-count-soak.txt',
                             allowEmptyArchive: true
          } finally {
            wipeWorkspace()
          }
        }
      }
    }
    // The candidate is archived before the gate turns green, so a green master sha always has one; an archive that
    // fails leaves the build failed and the gate red. Only master builds are candidates.
    success {
      script {
        if (env.BRANCH_NAME == 'master') {
          archiveReleaseCandidate()
        }
        finishGate('success', 'All stages passed')
      }
    }
    // FAILURE, ABORTED and UNSTABLE alike: only a succeeded build may leave a green gate.
    unsuccessful {
      script {
        String failedStep = env.GATE_STEP ? ": ${env.GATE_STEP}" : ''
        finishGate('failure', "Build ${currentBuild.currentResult.toLowerCase()} in stage ${env.GATE_STAGE ?: 'startup'}${failedStep}")
      }
    }
    // The Telegram message, one per build, last: cleanup runs after every other post condition, so it carries the
    // final result. A sound only for a FAILURE or ABORTED build of master or of the nightly lane; everything else
    // arrives silently. Best-effort: the whole call is inside try/catch, so a Telegram outage (or a missing agent)
    // is logged and never changes the build result. Nothing may follow it in this block.
    cleanup {
      script {
        String result = currentBuild.currentResult
        boolean sound = (env.BRANCH_NAME == 'master' || isNightly()) && (result == 'FAILURE' || result == 'ABORTED')
        try {
          node('arm64 && docker && s3-browser') {
            try {
              notifyTelegram(notifyOn: 'ALL', silent: !sound,
                             extra: "Result: ${result} · flaky tests: ${env.FLAKY_COUNT ?: 'not measured'}" + (result != 'SUCCESS' && env.GATE_STEP ? " · failed step: ${env.GATE_STEP}" : '') + (isNightly() ? ' · nightly (extended lane)' : ''))
            } finally {
              wipeWorkspace()
            }
          }
        } catch (err) {
          echo "Telegram notification failed (the build result is unchanged): ${err.message}"
        }
      }
    }
  }
}
