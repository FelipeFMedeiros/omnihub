import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

if (!process.argv.includes('--isolated-task018-verify')) {
  throw new Error('Pass --isolated-task018-verify explicitly.');
}

const root = resolve(import.meta.dir, '../../..');
const verifyRoot = resolve(root, 'output/task-018/private-verify');
const configPath = resolve(verifyRoot, 'docker.env');
const secretsDir = resolve(verifyRoot, 'secrets');
const evidenceDir = resolve(root, 'output/task-018/dev');
const project = 'omnihub-task018-verify';
const image = 'omnihub-integrated:task018-verify';
const port = 13018;
const origin = `http://localhost:${port}`;
const dummyTurnstile = 'XXXX.DUMMY.TOKEN.XXXX';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function runCmd(cmd: string[], cwd = root, allowFailure = false) {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (!allowFailure && exitCode !== 0) {
    throw new Error(`Command failed (${exitCode}): ${cmd.join(' ')}\n${stderr.slice(0, 400)}`);
  }
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}

async function snapshotMainStack() {
  const res = await runCmd(['docker', 'ps', '--filter', 'name=^omnihub-task015-', '--format', '{{.ID}}|{{.Names}}|{{.Status}}']);
  const ids = res.stdout.split(/\r?\n/).filter(Boolean).map(line => line.split('|')[0]!);
  const inspected: Record<string, string> = {};
  for (const id of ids) {
    const info = await runCmd(['docker', 'inspect', '--format', '{{.Name}}|{{.State.StartedAt}}|{{.Image}}', id]);
    inspected[id] = info.stdout;
  }
  return inspected;
}

await mkdir(evidenceDir, { recursive: true });
await rm(verifyRoot, { recursive: true, force: true });

const mainStackBefore = await snapshotMainStack();

try {
  // 1. Setup isolated private directory & custom Compose project on port 13018 (never touches 3000 or omnihub-task015)
  await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/setup.ps1',
    '-ConfigPath', 'output/task-018/private-verify/docker.env',
    '-PrivateDirectory', 'output/task-018/private-verify/secrets',
    '-AppPort', String(port),
  ]);
  const baseDockerEnv = await Bun.file(configPath).text();
  await writeFile(configPath, `${baseDockerEnv}COMPOSE_PROJECT_NAME=${project}\nOMNIHUB_IMAGE=${image}\n`, 'utf8');

  // 2. Build & start isolated stack
  await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', 'up', '-d', '--build', '--wait']);

  // 3. Provision pre-existing synthetic demo account (TASK015-MOCK on mock-erp) to verify coexistence & preservation
  await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', 'run', '--rm', 'fixture']);
  await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', 'restart', 'app']);
  for (let i = 0; i < 30; i++) {
    const h = await fetch(`${origin}/health`).catch(() => null);
    if (h?.ok) break;
    await Bun.sleep(500);
  }

  // 4. Register second isolated business account via real HTTP + Turnstile dummy siteverify
  const email = `task018-isolated-${Date.now()}@example.invalid`;
  const password = `Task018-Synthetic-${crypto.randomUUID()}`;
  const regRes = await fetch(`${origin}/api/auth/register`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Negócio Isolado TASK-018', email, password, turnstileToken: dummyTurnstile }),
  });
  assert(regRes.status === 201, `Expected 201 on register, got ${regRes.status}`);
  const cookie = regRes.headers.get('set-cookie')!.split(';')[0]!;
  const regBody = await regRes.json() as { user: { id: string }; workspace: { id: string }; csrfToken: string };

  const connRes = await fetch(`${origin}/api/v1/connections`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-CSRF-Token': regBody.csrfToken,
      'X-Turnstile-Token': dummyTurnstile,
    },
    body: JSON.stringify({ name: 'Loja Isolada Teste', platform: 'MERCADO_LIVRE', transportMode: 'LOCAL_FIXTURE' }),
  });
  assert(connRes.status === 201, `Expected 201 on create connection, got ${connRes.status}`);
  const createdShop = await connRes.json() as { id: string };
  const expectedSeller = `local:${createdShop.id}`;

  const keyringBytesBefore = await Bun.file(`${secretsDir}/connection-keys.json`).text();

  // 5. Dry-run of provision-meli-business.ps1 -> zero mutations
  const dryRunOut = await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/provision-meli-business.ps1',
    '-WorkspaceId', regBody.workspace.id,
    '-OwnerUserId', regBody.user.id,
    '-ConnectionId', createdShop.id,
    '-ExpectedSellerId', expectedSeller,
    '-ConfigPath', configPath,
    '-ProjectName', project,
    '-AllowLocalConnectionForTesting',
  ]);
  const dryRunJson = JSON.parse(dryRunOut.stdout) as { mode: string; files: { preservedOtherTargetsCount: number; wouldAppendErpTarget: boolean } };
  assert(dryRunJson.mode === 'DRY_RUN', 'Expected DRY_RUN mode');
  assert(dryRunJson.files.preservedOtherTargetsCount === 1 && dryRunJson.files.wouldAppendErpTarget === true, 'Dry-run target preservation check');

  // 6. Wrong ownerUserId fails closed without creating mock-meli.env or altering erp-targets.json
  const wrongOwnerOut = await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/provision-meli-business.ps1',
    '-WorkspaceId', regBody.workspace.id,
    '-OwnerUserId', crypto.randomUUID(),
    '-ConnectionId', createdShop.id,
    '-ExpectedSellerId', expectedSeller,
    '-ConfigPath', configPath,
    '-ProjectName', project,
    '-AllowLocalConnectionForTesting',
    '-Apply',
  ], root, true);
  assert(wrongOwnerOut.exitCode !== 0, 'Wrong owner must fail closed');
  assert(!(await Bun.file(`${secretsDir}/mock-meli.env`).exists()), 'Failed provision must not create mock-meli.env');

  // 7. Apply provision-meli-business.ps1 -> starts dedicated mock-erp-meli (no host port), preserves TASK015-MOCK, creates SKU-MELI-TESTE-01 (5/0/0)
  const applyOut = await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/provision-meli-business.ps1',
    '-WorkspaceId', regBody.workspace.id,
    '-OwnerUserId', regBody.user.id,
    '-ConnectionId', createdShop.id,
    '-ExpectedSellerId', expectedSeller,
    '-ConfigPath', configPath,
    '-ProjectName', project,
    '-AllowLocalConnectionForTesting',
    '-Apply',
  ]);
  const applyJson = JSON.parse(applyOut.stdout) as {
    mode: string;
    databaseResult: { productAction: string; product: { currentStock: number; reservedStock: number; safetyStock: number } };
    runtimeActions: { preservedOtherTargetsCount: number; dedicatedMockStartedNow: boolean; keyringSha256Preserved: boolean };
    coherence: { coherent: boolean };
  };
  assert(applyJson.mode === 'APPLY' && applyJson.databaseResult.productAction === 'CREATE', 'First apply must create product');
  assert(applyJson.databaseResult.product.currentStock === 5 && applyJson.databaseResult.product.safetyStock === 0, 'Initial balance 5/0/0');
  assert(applyJson.runtimeActions.preservedOtherTargetsCount === 1 && applyJson.coherence.coherent === true, 'Coherence & target preservation');
  assert((await Bun.file(`${secretsDir}/connection-keys.json`).text()) === keyringBytesBefore, 'Keyring preserved byte-for-byte');

  // Verify mock-erp-meli has NO published host ports
  const mockPorts = await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', '-f', 'docker/compose.meli-erp.yml', 'port', 'mock-erp-meli', '3002'], root, true);
  assert(mockPorts.stdout === '' || mockPorts.exitCode !== 0, 'mock-erp-meli must not publish host ports');

  // 8. Test erp-ops.ps1 (inventory, orders, adjust +1 via real HMAC callback)
  const invBefore = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'inventory', '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { erpWarehouse: Record<string, number> };
  assert(invBefore.erpWarehouse['SKU-MELI-TESTE-01'] === 5, 'Dedicated warehouse starts at 5');

  const adjustOut = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'adjust', '-Sku', 'SKU-MELI-TESTE-01', '-Delta', '1', '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { adjustment: { notificationDelivered: boolean; saldoAtual: number } };
  assert(adjustOut.adjustment.notificationDelivered === true && adjustOut.adjustment.saldoAtual === 6, 'Real Compose HMAC callback delivered');

  // 9. Re-run provisioner AFTER stock changed to 6 -> must NOT reset to 5 and must NOT restart mock-erp-meli!
  const repeatOut = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/provision-meli-business.ps1',
    '-WorkspaceId', regBody.workspace.id,
    '-OwnerUserId', regBody.user.id,
    '-ConnectionId', createdShop.id,
    '-ExpectedSellerId', expectedSeller,
    '-ConfigPath', configPath,
    '-ProjectName', project,
    '-AllowLocalConnectionForTesting',
    '-Apply',
  ])).stdout) as {
    databaseResult: { productAction: string; balancesPreserved: boolean; product: { currentStock: number } };
    runtimeActions: { dedicatedMockPreservedInMemory: boolean; appRecreated: boolean };
    coherence: { coherent: boolean };
  };
  assert(repeatOut.databaseResult.productAction === 'PRESERVE_EXISTING' && repeatOut.databaseResult.product.currentStock === 6, 'Stock preserved at 6 on re-run');
  assert(repeatOut.runtimeActions.dedicatedMockPreservedInMemory === true && repeatOut.runtimeActions.appRecreated === false && repeatOut.coherence.coherent === true, 'No unnecessary restart on repeat');

  // 10. Restart ONLY mock-erp-meli -> reconcile-check detects divergence (6 vs 5) -> reconcile restores 6 without inflating Hub!
  await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', '-f', 'docker/compose.meli-erp.yml', 'restart', 'mock-erp-meli']);
  for (let i = 0; i < 20; i++) {
    const check = await runCmd(['powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1', '-WorkspaceId', regBody.workspace.id, '-Action', 'reconcile-check', '-ConfigPath', configPath, '-ProjectName', project], root, true);
    if (check.exitCode === 0) {
      const diverged = JSON.parse(check.stdout) as { coherent: boolean };
      assert(diverged.coherent === false, 'Restart of in-memory simulator must be detected by reconcile-check');
      break;
    }
    await Bun.sleep(500);
  }
  await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'reconcile', '-ConfirmReconcile', '-ConfigPath', configPath, '-ProjectName', project,
  ]);
  const rechecked = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'reconcile-check', '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { coherent: boolean; products: { hubPhysicalStock: number; erpWarehouseStock: number }[] };
  assert(rechecked.coherent === true && rechecked.products[0]!.hubPhysicalStock === 6 && rechecked.products[0]!.erpWarehouseStock === 6, 'Explicit reconciliation aligned ERP to 6');

  // 11. Verify synthetic demo account on mock-erp was 100% preserved
  const demoAccount = await Bun.file(`${secretsDir}/synthetic-account.json`).json() as { workspaceId: string };
  const demoCheck = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', demoAccount.workspaceId, '-Action', 'reconcile-check', '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { coherent: boolean; configKey: string };
  assert(demoCheck.coherent === true && demoCheck.configKey === 'TASK015-MOCK', 'Pre-existing demo ERP remained intact and coherent');

  // 12. Run real Chrome Playwright check against isolated port 13018
  const browserAccountPath = resolve(verifyRoot, 'browser-account.json');
  await writeFile(browserAccountPath, JSON.stringify({
    email,
    password,
    expectedSku: 'SKU-MELI-TESTE-01',
    expectedErpConfigKey: 'MELI-DEDICATED-MOCK',
  }), 'utf8');
  const pwChild = Bun.spawn([
    'bun', '--no-env-file', 'apps/web-dashboard/node_modules/@playwright/test/cli.js',
    'test', '--config', 'apps/web-dashboard/playwright.task018.config.ts',
  ], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      TASK018_BASE_URL: origin,
      TASK018_BROWSER_ACCOUNT_FILE: browserAccountPath,
      TASK018_BROWSER_OUTPUT: evidenceDir,
    },
  });
  const [pwOut, pwErr, pwExit] = await Promise.all([new Response(pwChild.stdout).text(), new Response(pwChild.stderr).text(), pwChild.exited]);
  assert(pwExit === 0, `Playwright failed (${pwExit}): ${pwOut}\n${pwErr}`);

  const mainStackAfter = await snapshotMainStack();
  assert(JSON.stringify(mainStackAfter) === JSON.stringify(mainStackBefore), 'Main omnihub-task015 stack must remain 100% untouched!');

  const sanitizedSummary = {
    verifiedAt: new Date().toISOString(),
    isolatedProject: project,
    isolatedPort: port,
    isolatedImage: image,
    mainStackUntouched: true,
    dryRunVerified: true,
    wrongOwnerRejectedWithoutMutation: true,
    applyAndDedicatedMockVerified: true,
    noPublishedMockErpPort: true,
    demoTargetAndMockPreserved: true,
    keyringPreservedByteForByte: true,
    hmacStockAdjustVerified: true,
    repeatApplyPreservedBalancesAndInMemoryState: true,
    inMemoryRestartDetectedAndReconciled: true,
    playwrightBrowserPassed: true,
  };
  await writeFile(resolve(evidenceDir, 'docker-e2e-verification.json'), JSON.stringify(sanitizedSummary, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(sanitizedSummary, null, 2));
} finally {
  await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', 'down', '-v', '--remove-orphans', '--rmi', 'local'], root, true);
  await rm(verifyRoot, { recursive: true, force: true });
}
