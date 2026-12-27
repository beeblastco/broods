import { SUITES } from "../replay/suites/index.ts";
import type { Suite } from "../replay/suite.ts";
import { JOBS, launch, pooled } from "./pool.ts";

const ROOT = `${import.meta.dir}/../..`;
const PRELOAD = "./formal/replay/mutate-preload.ts";

interface TestRun {
  failed: number;
  passed: number;
  output: string;
}

// Runs replay once per injected fault, after a no-fault baseline. A fault that replay misses is a
// hole in the vectors, and a baseline that fails or runs no test makes every other result void.
async function main(): Promise<void> {
  const only = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  const suites = SUITES.filter(
    (suite) => suite.tests.length > 0 && (!only || suite.name === only),
  );
  await pooled(suites, JOBS, async (suite) => {
    const baseline = await runSuite(suite, undefined);
    if (baseline.passed === 0 || baseline.failed > 0) {
      throw new Error(`${suite.name} baseline must pass:\n${baseline.output}`);
    }
  });
  const faults = suites.flatMap((suite) =>
    suite.mutations.map((mutation, index) => ({
      suite: suite,
      index: index,
      name: mutation.name,
    })),
  );
  const hits = await pooled(faults, JOBS, async ({ suite, index, name }) => {
    const run = await runSuite(suite, index);
    if (run.output.includes("no longer matches")) {
      throw new Error(`fault "${name}" no longer matches its source`);
    }
    if (run.passed + run.failed === 0) {
      throw new Error(`no test ran under "${name}":\n${run.output}`);
    }

    return run.failed > 0;
  });
  for (const [position, { suite, name }] of faults.entries()) {
    console.log(
      `${hits[position] ? "caught  " : "SURVIVED"}  ${suite.name}: ${name}`,
    );
  }
  const caught = hits.filter(Boolean).length;
  console.log(`${caught} of ${faults.length} faults caught`);
  if (caught < faults.length) process.exit(1);
}

async function runSuite(
  suite: Suite,
  mutation: number | undefined,
): Promise<TestRun> {
  const { stdout: output } = await launch(
    "bun",
    // A test that times out because other faults load the machine must not count as a caught fault.
    ["test", "--timeout=60000", "--preload", PRELOAD, ...suite.tests],
    {
      cwd: ROOT,
      timeout: 600_000,
      withStderr: true,
      env: {
        ...process.env,
        ...suite.env,
        SPEC_SUITE: suite.name,
        SPEC_MUTATION: mutation === undefined ? "" : String(mutation),
      },
    },
  );

  return {
    // A failing run can exit before a full pipe takes its summary, so its failed tests count too.
    failed: Number(
      /^ *(\d+) fail\b/m.exec(output)?.[1] ??
        output.match(/^\(fail\)/gm)?.length ??
        0,
    ),
    passed: Number(/(\d+) pass\b/.exec(output)?.[1] ?? 0),
    output: output,
  };
}

await main();
