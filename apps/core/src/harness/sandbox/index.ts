import { EXTERNAL_SANDBOX_PROVIDERS } from "@broods/convex/model/sandboxProviders";
import { CloudflareSandboxExecutor } from "./cloudflare-executor.ts";
import { DaytonaSandboxExecutor } from "./daytona-executor.ts";
import { E2BSandboxExecutor } from "./e2b-executor.ts";
import { HttpSandboxExecutor } from "./http-executor.ts";
import { WorkerSandboxExecutor } from "./worker-executor.ts";
import { MachineSandboxExecutor } from "./machine-executor.ts";
import { assertSandboxBudget } from "../plan-limits.ts";
import { holdSandbox } from "./account-limit.ts";
import { MicrovmSandboxExecutor } from "./microvm-executor.ts";
import type {
  SandboxExecutor,
  SandboxExecutorConfig,
  SandboxJobRead,
  SandboxProvider,
  SandboxReservationRef,
} from "./types.ts";
import { sandboxReservationKey } from "./utils.ts";
import { VercelSandboxExecutor } from "./vercel-executor.ts";
import { WorkdirSandboxExecutor } from "./workdir-executor.ts";

type SandboxExecutorFactory = (
  config: SandboxExecutorConfig,
) => SandboxExecutor;

const EXECUTORS: Record<SandboxProvider, SandboxExecutorFactory> = {
  cloudflare: (config): SandboxExecutor =>
    new CloudflareSandboxExecutor(config),
  custom: (config): SandboxExecutor => new HttpSandboxExecutor(config),
  daytona: (config): SandboxExecutor => new DaytonaSandboxExecutor(config),
  e2b: (config): SandboxExecutor => new E2BSandboxExecutor(config),
  lambda: (config): SandboxExecutor => new MicrovmSandboxExecutor(config),
  machine: (config): SandboxExecutor => new MachineSandboxExecutor(config),
  sandbox: (config): SandboxExecutor => new WorkdirSandboxExecutor(config),
  vercel: (config): SandboxExecutor => new VercelSandboxExecutor(config),
  worker: (config): SandboxExecutor => new WorkerSandboxExecutor(config),
};

// Checked per call: a run admitted just before its budget ran out cannot keep launching machines.
export function createSandboxExecutor(
  config: SandboxExecutorConfig,
): SandboxExecutor {
  const executor = providerExecutor(config);
  const accountId = config.controlPlane?.accountId;
  if (!accountId || config.controlPlane?.ownCredentials) return executor;
  executor.run = budgeted(accountId, config, executor.run.bind(executor));
  if (executor.runBackground) {
    executor.runBackground = budgeted(
      accountId,
      config,
      executor.runBackground.bind(executor),
    );
  }
  if (executor.readJob) {
    const readJob = executor.readJob.bind(executor);
    // It never starts a machine, so it does not count against the account's sandbox limit.
    executor.readJob = async (request): Promise<SandboxJobRead> => {
      await assertSandboxBudget(accountId);

      return readJob(request);
    };
  }
  if (executor.resume) {
    executor.resume = budgeted(
      accountId,
      config,
      executor.resume.bind(executor),
    );
  }
  if (executor.postReserved) {
    executor.postReserved = budgeted(
      accountId,
      config,
      executor.postReserved.bind(executor),
    );
  }
  if (executor instanceof MicrovmSandboxExecutor) {
    executor.acquireHarnessReservation = budgeted(
      accountId,
      config,
      executor.acquireHarnessReservation.bind(executor),
    );
    executor.resumeHarnessReservation = budgeted(
      accountId,
      config,
      executor.resumeHarnessReservation.bind(executor),
    );
    const runCommand = executor.runHarnessCommand.bind(executor);
    const budgetedCommand = budgeted(accountId, config, runCommand);
    // A stop goes through once the budget is spent, or the command would keep costing money.
    executor.runHarnessCommand = (request): ReturnType<typeof runCommand> =>
      request.stopsCommand && !config.controlPlane?.keepsCommandsPastBudget
        ? runCommand(request)
        : budgetedCommand(request);
  }
  if (executor instanceof WorkdirSandboxExecutor) {
    executor.acquireHarnessReservation = budgeted(
      accountId,
      config,
      executor.acquireHarnessReservation.bind(executor),
    );
    executor.resumeHarnessReservation = budgeted(
      accountId,
      config,
      executor.resumeHarnessReservation.bind(executor),
    );
  }

  return executor;
}

// No budget check: cleanup must still release once the budget is spent.
export function providerExecutor(
  config: SandboxExecutorConfig,
): SandboxExecutor {
  if (!Object.hasOwn(EXECUTORS, config.provider)) {
    throw new Error(`sandbox provider ${config.provider} is not supported`);
  }

  return EXECUTORS[config.provider](config);
}

function budgeted<Request extends SandboxReservationRef, Result>(
  accountId: string,
  config: SandboxExecutorConfig,
  call: (request: Request) => Promise<Result>,
): (request: Request) => Promise<Result> {
  return async (request: Request): Promise<Result> => {
    await assertSandboxBudget(accountId);
    if (EXTERNAL_SANDBOX_PROVIDERS.has(config.provider)) return call(request);
    const end = await holdSandbox(
      accountId,
      config.persistent ? sandboxReservationKey(request, config) : undefined,
    );
    try {
      return await call(request);
    } finally {
      end();
    }
  };
}
