// Schedules the external tests of one server over several bots. externalTests/manifest.js says which
// tests have to run one at a time: the first bot runs those while the others run the rest.

// Splits the tests into jobs, one per test file or manifest group. A bot runs a job's tests one
// after another.
function createJobs (tests, getTestMeta) {
  const jobs = new Map()
  const filesSeen = new Set()
  for (const test of tests) {
    const { lane, weight, group = test.file } = getTestMeta(test.file)
    if (!jobs.has(group)) jobs.set(group, { lane, weight: 0, tests: [] })
    const job = jobs.get(group)
    job.tests.push(test)
    if (!filesSeen.has(test.file)) job.weight += weight
    filesSeen.add(test.file)
  }
  return [...jobs.values()]
}

// Runs the jobs, heaviest first so that all bots finish at about the same time. The first bot joins
// the others once it has run the global jobs. `runTest(bot, test)` must not reject.
// Returns { outcomeOf(test), done }: promises of what runTest resolved with, and of every test's end.
function runLanes ({ bots, jobs, runTest }) {
  const outcomes = new Map(jobs.flatMap(job => job.tests).map(test => [test, Promise.withResolvers()]))
  const queueOf = lane => jobs.filter(job => job.lane === lane).sort((a, b) => b.weight - a.weight)
  const globalQueue = queueOf('global')
  const parallelQueue = queueOf('parallel')

  async function drain (bot, ...queues) {
    let queue
    while ((queue = queues.find(queue => queue.length))) {
      for (const test of queue.shift().tests) outcomes.get(test).resolve(await runTest(bot, test))
    }
  }

  const [globalBot, ...parallelBots] = bots
  const done = Promise.all([drain(globalBot, globalQueue, parallelQueue), ...parallelBots.map(bot => drain(bot, parallelQueue))])
  return { outcomeOf: test => outcomes.get(test).promise, done }
}

module.exports = { createJobs, runLanes }
