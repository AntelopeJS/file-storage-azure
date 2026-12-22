import { spawn } from "node:child_process";
import { once } from "node:events";

import { startStandIn, type TestEnvironment } from "./stand-in/index.mts";

const TestCommand = "pnpm exec ajs module test . --timeout 30000";

async function runTests(
  title: string,
  environment: TestEnvironment,
): Promise<boolean> {
  process.stdout.write(`\n# ${title}\n`);
  const child = spawn([TestCommand, ...process.argv.slice(2)].join(" "), {
    env: { ...process.env, ...environment },
    shell: true,
    stdio: "inherit",
  });
  await once(child, "exit");
  return child.exitCode === 0;
}

async function runOnStandIn(): Promise<boolean> {
  const standIn = await startStandIn();
  try {
    const withKey = await runTests("Account key", standIn.accountKey);
    const withEntra = await runTests("Microsoft Entra ID", standIn.entra);
    return withKey && withEntra;
  } finally {
    standIn.stop();
  }
}

/**
 * Runs the tests once per kind of credential against the local stand-in, or
 * once against the account that `AZURE_TEST_ACCOUNT_NAME` names.
 */
const succeeded = process.env.AZURE_TEST_ACCOUNT_NAME
  ? await runTests(`Account ${process.env.AZURE_TEST_ACCOUNT_NAME}`, {})
  : await runOnStandIn();
process.exitCode = succeeded ? 0 : 1;
