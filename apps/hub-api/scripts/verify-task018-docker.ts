import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

if (!process.argv.includes('--isolated-task018-verify')) {
  throw new Error('Pass --isolated-task018-verify explicitly.');
}

function cliFlag(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  if (idx < 0) return fallback;
  const val = process.argv[idx + 1];
  if (!val || val.startsWith('--')) throw new Error(`Missing value for ${name}`);
  return val;
}

const root = resolve(import.meta.dir, '../../..');
const verifyRel = cliFlag('--verify-root', 'output/task-018/private-verify-fix1');
const evidenceRel = cliFlag('--evidence-dir', 'output/task-018/dev-fix1');
const verifyRoot = resolve(root, verifyRel);
const configRel = `${verifyRel}/docker.env`;
const secretsRel = `${verifyRel}/secrets`;
const configPath = resolve(root, configRel);
const secretsDir = resolve(root, secretsRel);
const evidenceDir = resolve(root, evidenceRel);
const project = cliFlag('--project', 'omnihub-task018-fix1');
const image = cliFlag('--image', 'omnihub-integrated:task018-fix1');
const legacyMockImage = `${image}-legacy-mock`;
const backupLabel = `e2e-${Date.now()}`;
const port = Number(cliFlag('--port', '13028'));
const origin = `http://localhost:${port}`;
const dummyTurnstile = 'XXXX.DUMMY.TOKEN.XXXX';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function runCmd(cmd: string[], cwd = root, allowFailure = false, extraEnv?: Record<string, string>) {
  const child = Bun.spawn(cmd, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (!allowFailure && exitCode !== 0) {
    throw new Error(`Command failed (${exitCode}): ${cmd.join(' ')}\n${stderr.slice(0, 500)}\n${stdout.slice(0, 500)}`);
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
const createdBackupTags: string[] = [];

try {
  // 1. Setup isolated private directory & custom Compose project on isolated port (never touches 3000 or omnihub-task015)
  await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/setup.ps1',
    '-ConfigPath', configRel,
    '-PrivateDirectory', secretsRel,
    '-AppPort', String(port),
  ]);
  const baseDockerEnv = await Bun.file(configPath).text();
  await writeFile(configPath, `${baseDockerEnv}COMPOSE_PROJECT_NAME=${project}\nOMNIHUB_IMAGE=${image}\n`, 'utf8');

  // 2. Build & start isolated stack (including migration 0010 via migrate service)
  await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', 'up', '-d', '--build', '--wait']);

  // Reproduce distinct service image tags (app uses `image`, legacy mock-erp uses `legacyMockImage`) and verify backup-runtime-images.ps1
  await runCmd(['docker', 'image', 'tag', image, legacyMockImage]);
  createdBackupTags.push(legacyMockImage);
  await runCmd(
    ['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', 'up', '-d', '--no-deps', '--force-recreate', '--wait', 'mock-erp'],
    root,
    false,
    { OMNIHUB_IMAGE: legacyMockImage },
  );

  const backupCheckOut = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/backup-runtime-images.ps1',
    '-ConfigPath', configPath, '-ProjectName', project, '-BackupLabel', backupLabel,
  ])).stdout) as { mode: string; services: { service: string; configImage: string; backupTag: string | null }[] };
  assert(backupCheckOut.mode === 'CHECK_ONLY', 'Expected CHECK_ONLY by default');
  assert(backupCheckOut.services.find(s => s.service === 'app')?.configImage === image, 'Expected app configImage');
  assert(backupCheckOut.services.find(s => s.service === 'mock-erp')?.configImage === legacyMockImage, 'Expected distinct mock-erp configImage');

  const backupApplyOut = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/backup-runtime-images.ps1',
    '-ConfigPath', configPath, '-ProjectName', project, '-BackupLabel', backupLabel, '-Apply',
  ])).stdout) as { mode: string; manifestPath: string; services: { service: string; backupTag: string | null; tagApplied: boolean }[] };
  assert(backupApplyOut.mode === 'APPLY' && await Bun.file(backupApplyOut.manifestPath).exists(), 'Backup manifest must be persisted');
  for (const svc of backupApplyOut.services) {
    if (svc.backupTag) createdBackupTags.push(svc.backupTag);
  }
  const dupBackupAttempt = await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/backup-runtime-images.ps1',
    '-ConfigPath', configPath, '-ProjectName', project, '-BackupLabel', backupLabel, '-Apply',
  ], root, true);
  assert(dupBackupAttempt.exitCode !== 0, 'Duplicate BackupLabel must fail closed without overwriting existing backup');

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
  const dryRunJson = JSON.parse(dryRunOut.stdout) as { mode: string; effectiveOmnihubImage: string; files: { preservedOtherTargetsCount: number; wouldAppendErpTarget: boolean } };
  assert(dryRunJson.mode === 'DRY_RUN' && dryRunJson.effectiveOmnihubImage === image, 'Expected DRY_RUN mode with aligned image');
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
    databaseResult: { productAction: string; product: { id: string; currentStock: number; reservedStock: number; safetyStock: number } };
    runtimeActions: { preservedOtherTargetsCount: number; dedicatedMockStartedNow: boolean; keyringSha256Preserved: boolean };
    coherence: { coherent: boolean };
  };
  assert(applyJson.mode === 'APPLY' && applyJson.databaseResult.productAction === 'CREATE', 'First apply must create product');
  assert(applyJson.databaseResult.product.currentStock === 5 && applyJson.databaseResult.product.safetyStock === 0, 'Initial balance 5/0/0');
  assert(applyJson.runtimeActions.preservedOtherTargetsCount === 1 && applyJson.coherence.coherent === true, 'Coherence & target preservation');
  assert((await Bun.file(`${secretsDir}/connection-keys.json`).text()) === keyringBytesBefore, 'Keyring preserved byte-for-byte');

  // Verify mock-erp-meli has NO published host ports AND legacy mock-erp preserved its distinct image tag!
  const mockPorts = await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', '-f', 'docker/compose.meli-erp.yml', 'port', 'mock-erp-meli', '3002'], root, true);
  assert(mockPorts.stdout === '' || mockPorts.exitCode !== 0, 'mock-erp-meli must not publish host ports');
  const legacyMockCid = (await runCmd(['docker', 'ps', '--filter', `label=com.docker.compose.project=${project}`, '--filter', 'label=com.docker.compose.service=mock-erp', '--format', '{{.ID}}'])).stdout;
  const legacyMockInspect = (await runCmd(['docker', 'inspect', '--format', '{{.Config.Image}}', legacyMockCid])).stdout;
  assert(legacyMockInspect === legacyMockImage, 'Legacy mock-erp container must not have been recreated');

  // 8. Test erp-ops.ps1 (inventory, orders, adjust +1 via real HMAC callback -> stock 5 -> 6)
  const adjustMovementId = crypto.randomUUID();
  const adjustOut = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'adjust', '-Sku', 'SKU-MELI-TESTE-01', '-Delta', '1',
    '-MovementId', adjustMovementId, '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { adjustment: { notificationDelivered: boolean; saldoAtual: number } };
  assert(adjustOut.adjustment.notificationDelivered === true && adjustOut.adjustment.saldoAtual === 6, 'Real Compose HMAC callback delivered');

  // 9. FINDING-3 + BUG-1B in real Docker: create mapping with syncEnabled='N', simulate PAID order (2 units: 6 -> 4), and run live reconcile!
  const mapRes = await fetch(`${origin}/api/v1/dashboard/mappings`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-CSRF-Token': regBody.csrfToken,
      'X-Turnstile-Token': dummyTurnstile,
    },
    body: JSON.stringify({
      connectionId: createdShop.id,
      productId: applyJson.databaseResult.product.id,
      marketplace: 'MERCADO_LIVRE',
      externalItemId: 'MLB1234567890',
      syncEnabled: 'N',
    }),
  });
  assert(mapRes.status === 201, `Expected 201 on mapping with syncEnabled=N, got ${mapRes.status}`);

  const simRes = await fetch(`${origin}/api/v1/connections/${createdShop.id}/simulate`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-CSRF-Token': regBody.csrfToken,
      'X-Turnstile-Token': dummyTurnstile,
    },
    body: JSON.stringify({ scenario: 'PAID' }),
  });
  assert(simRes.status === 200, `Expected 200 on simulate, got ${simRes.status}`);
  const simBody = await simRes.json() as { processingId: string };

  let jobDone = false;
  for (let i = 0; i < 30; i++) {
    const jobsRes = await fetch(`${origin}/api/v1/dashboard/processings`, { headers: { Cookie: cookie } });
    const jobsBody = await jobsRes.json() as { data: { id: string; state: string; errorCode: string | null }[] };
    const found = jobsBody.data.find(j => j.id === simBody.processingId);
    if (found?.state === 'SUCCEEDED') { jobDone = true; break; }
    if (found?.state === 'FAILED') throw new Error(`Simulated order with syncEnabled=N failed: ${found.errorCode}`);
    await Bun.sleep(400);
  }
  assert(jobDone, 'Order with syncEnabled=N must succeed end-to-end');

  // Reconcile against LIVE mock-erp-meli (already holding jsonb-dispatched receipt + adjustment) -> must succeed (200 RECONCILIADO)!
  const liveRecOut = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'reconcile', '-ConfirmReconcile', '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { previousCoherent: boolean; reconcileResult: { status: string; warehouse: Record<string, number> } };
  assert(liveRecOut.previousCoherent === true && liveRecOut.reconcileResult.status === 'RECONCILIADO' && liveRecOut.reconcileResult.warehouse['SKU-MELI-TESTE-01'] === 4, 'Live reconcile with real PostgreSQL jsonb receipt succeeded');

  // 10. Re-run provisioner AFTER stock changed to 4 -> must NOT reset to 5 and must NOT restart mock-erp-meli!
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
  assert(repeatOut.databaseResult.productAction === 'PRESERVE_EXISTING' && repeatOut.databaseResult.product.currentStock === 4, 'Stock preserved at 4 on re-run');
  assert(repeatOut.runtimeActions.dedicatedMockPreservedInMemory === true && repeatOut.runtimeActions.appRecreated === false && repeatOut.coherence.coherent === true, 'No unnecessary restart on repeat');

  // 11. Restart ONLY mock-erp-meli -> reconcile-check detects divergence (4 vs 5) -> reconcile restores 4 + receipt + adjustment -> replay adjust does NOT duplicate!
  await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', '-f', 'docker/compose.meli-erp.yml', 'restart', 'mock-erp-meli']);
  for (let i = 0; i < 20; i++) {
    const check = await runCmd(['powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1', '-WorkspaceId', regBody.workspace.id, '-Action', 'reconcile-check', '-ConfigPath', configPath, '-ProjectName', project], root, true);
    if (check.exitCode === 0) {
      const diverged = JSON.parse(check.stdout) as { coherent: boolean; missingErpReceiptsCount: number };
      assert(diverged.coherent === false && diverged.missingErpReceiptsCount === 1, 'Restart of in-memory simulator must be detected by reconcile-check');
      break;
    }
    await Bun.sleep(500);
  }
  await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'reconcile', '-ConfirmReconcile', '-ConfigPath', configPath, '-ProjectName', project,
  ]);
  const replayAdjustOut = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'adjust', '-Sku', 'SKU-MELI-TESTE-01', '-Delta', '1',
    '-MovementId', adjustMovementId, '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { adjustment: { notificationDelivered: boolean; saldoAtual: number } };
  assert(replayAdjustOut.adjustment.notificationDelivered === true, 'Historical movementId recognized as delivered after reconcile');

  const rechecked = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', regBody.workspace.id, '-Action', 'reconcile-check', '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { coherent: boolean; quiescent: boolean; products: { hubPhysicalStock: number; erpWarehouseStock: number }[] };
  assert(rechecked.coherent === true && rechecked.quiescent === true && rechecked.products[0]!.hubPhysicalStock === 4 && rechecked.products[0]!.erpWarehouseStock === 4, 'Explicit reconciliation aligned ERP to 4 without replay inflation');

  // 12. Verify synthetic demo account on mock-erp was 100% preserved
  const demoAccount = await Bun.file(`${secretsDir}/synthetic-account.json`).json() as { workspaceId: string };
  const demoCheck = JSON.parse((await runCmd([
    'powershell', '-NoProfile', '-File', 'docker/erp-ops.ps1',
    '-WorkspaceId', demoAccount.workspaceId, '-Action', 'reconcile-check', '-ConfigPath', configPath, '-ProjectName', project,
  ])).stdout) as { coherent: boolean; configKey: string };
  assert(demoCheck.coherent === true && demoCheck.configKey === 'TASK015-MOCK', 'Pre-existing demo ERP remained intact and coherent');

  // 13. Run real Chrome Playwright check against isolated port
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
    distinctServiceImageBackupVerified: true,
    duplicateBackupOverwriteRejected: true,
    dryRunVerified: true,
    wrongOwnerRejectedWithoutMutation: true,
    applyAndDedicatedMockVerified: true,
    noPublishedMockErpPort: true,
    demoTargetAndMockPreserved: true,
    keyringPreservedByteForByte: true,
    hmacStockAdjustVerified: true,
    syncDisabledInboundMappingVerified: true,
    liveJsonbReconcileVerified: true,
    repeatApplyPreservedBalancesAndInMemoryState: true,
    inMemoryRestartReconciledAndAdjustReplayIdempotent: true,
    playwrightBrowserPassed: true,
  };
  await writeFile(resolve(evidenceDir, 'docker-e2e-verification.json'), JSON.stringify(sanitizedSummary, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(sanitizedSummary, null, 2));
} finally {
  await runCmd(['docker', 'compose', '--env-file', configPath, '-p', project, '-f', 'docker/compose.integrated.yml', '-f', 'docker/compose.meli-erp.yml', 'down', '-v', '--remove-orphans', '--rmi', 'local'], root, true);
  for (const tag of createdBackupTags) {
    await runCmd(['docker', 'image', 'rm', tag], root, true);
  }
  await rm(verifyRoot, { recursive: true, force: true });
}
