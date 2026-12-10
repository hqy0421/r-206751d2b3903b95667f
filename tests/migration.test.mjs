import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openWorkspace } from '../production/service/workspace.mjs';
import { digest, canonical } from '../production/evidence/contract.mjs';
import { examinePacket } from '../production/release/packet.mjs';
import { sandbox, selected, serve, rewriteSlot } from './fixtures.mjs';

const NEW_LEGEND_PATH = 'data/catalog/legend.json';
const OLD_LEGEND_PATH = 'data/legend.json';
const LEGEND_BYTES = Buffer.from(canonical({ map: '图集', plate: '图版', note: '编目笺' }));

async function setup(t, candidate = 'moved') {
  const { root, clean } = await sandbox();
  const service = await serve(root);
  t.after(async () => {
    await service.stop();
    await clean();
  });
  const { workspace, origin } = service;
  const spec = await workspace.create({ name: '迁移凭据核验', reference: 'identical', candidate });
  const audit = await workspace.inspect(spec.id);
  return { root, service, workspace, origin, spec, audit };
}

async function getJson(url) {
  const response = await fetch(url);
  return { response, body: await response.json() };
}

async function postJson(url, payload) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const body = await response.json();
  return { response, body };
}

async function signLegendCredential(workspace, spec) {
  const mig = await workspace.migrations(spec.id);
  const candidate = mig.candidates.find(item => item.fromPath === OLD_LEGEND_PATH && item.toPath === NEW_LEGEND_PATH);
  assert.ok(candidate, '应发现图例迁移线索');
  assert.equal(candidate.valid, true);
  return workspace.signMigration(spec.id, {
    reviewer: '迁移复核员',
    note: '合并展馆目录后图例原样迁入新路径，引用完整',
    claims: [{ fromPath: OLD_LEGEND_PATH, toPath: NEW_LEGEND_PATH }]
  });
}

// 在参照构建里补一份与图例同字节、且进入 reader 引用闭包的旧件，制造两路旧件认领同一新址。
async function addDuplicateOldLegend(root, id) {
  const manifestPath = join(root, 'cases', id, 'reference', 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(join(root, 'cases', id, 'reference', 'public', 'data', 'legend-copy.json'), LEGEND_BYTES);
  manifest.assets.push({
    id: 'legend-copy',
    path: 'data/legend-copy.json',
    kind: 'data',
    refs: [],
    size: LEGEND_BYTES.length,
    sha256: digest(LEGEND_BYTES)
  });
  manifest.assets.find(asset => asset.id === 'reader').refs = ['legend', 'legend-copy'];
  await writeFile(manifestPath, canonical(manifest) + '\n');
}

test('moved recipe records a byte-identical location migration with complete references', async t => {
  const { workspace, spec, audit, origin } = await setup(t);
  const atlas = audit.cards.find(card => card.id === 'atlas');
  const legendDelta = atlas.deltas.find(delta => delta.slot === 'legend');
  assert.deepEqual(legendDelta.reasons, ['location']);
  assert.equal(legendDelta.from.path, OLD_LEGEND_PATH);
  assert.equal(legendDelta.to.path, NEW_LEGEND_PATH);
  assert.deepEqual(atlas.faults, []);

  const { body } = await getJson(origin + '/api/cases/' + spec.id + '/migrations');
  const candidate = body.candidates.find(item => item.fromPath === OLD_LEGEND_PATH);
  assert.ok(candidate);
  assert.equal(candidate.toPath, NEW_LEGEND_PATH);
  assert.equal(candidate.valid, true);
  assert.equal(candidate.identical, true);
  assert.equal(candidate.referencesComplete, true);
  assert.deepEqual(candidate.entries.sort(), ['atlas', 'desk', 'print']);
  assert.equal(body.credentials.length, 0);

  // 别名配方指向同一条迁移。
  const alias = await setup(t, 'migrated');
  const aliasMig = await alias.workspace.migrations(alias.spec.id);
  assert.ok(aliasMig.candidates.some(item => item.toPath === NEW_LEGEND_PATH && item.valid));

  // 普通修订不会被误判为路径迁移。
  const revision = await setup(t, 'revision');
  const revisionMig = await revision.workspace.migrations(revision.spec.id);
  assert.deepEqual(revisionMig.candidates, []);

  // 新前端模块由工作台静态服务提供。
  const moduleResponse = await fetch(origin + '/migrations.mjs');
  assert.equal(moduleResponse.status, 200);
  assert.match(moduleResponse.headers.get('content-type'), /javascript/);
});

test('credential admits the batch and receipt plus publication use the new paths', async t => {
  const { root, workspace, spec, audit, origin } = await setup(t);
  const before = await workspace.migrations(spec.id);
  const claimDigest = before.candidates
    .find(item => item.fromPath === OLD_LEGEND_PATH && item.toPath === NEW_LEGEND_PATH).to.sha256;

  const signed = await postJson(origin + '/api/cases/' + spec.id + '/migrations', {
    reviewer: '迁移复核员',
    note: '合并展馆目录后图例原样迁入新路径，引用完整',
    claims: [{ fromPath: OLD_LEGEND_PATH, toPath: NEW_LEGEND_PATH }]
  });
  assert.equal(signed.response.status, 201);
  assert.equal(signed.body.sequence, 1);
  assert.match(signed.body.signature, /^[a-f0-9]{64}$/);
  assert.equal(signed.body.claims[0].to.sha256, claimDigest);

  const input = selected(audit, 'atlas', 'desk', 'print');
  const preview = await postJson(origin + '/api/cases/' + spec.id + '/preview', input);
  assert.equal(preview.response.status, 200);
  assert.equal(preview.body.eligible, true, JSON.stringify(preview.body.holds));
  assert.deepEqual(preview.body.holds, []);
  assert.equal(preview.body.migrations.length, 3);
  for (const resolution of preview.body.migrations) {
    assert.equal(resolution.credential, 1);
    assert.equal(resolution.claims[0].to.path, NEW_LEGEND_PATH);
    assert.ok(resolution.coveredDeltas.length >= 2);
  }
  const legendFile = preview.body.files.find(file => file.slot === 'legend');
  assert.equal(legendFile.path, NEW_LEGEND_PATH);
  assert.ok(!preview.body.files.some(file => file.path === OLD_LEGEND_PATH));

  const publish = await postJson(origin + '/api/cases/' + spec.id + '/publish', {
    ...input,
    previous: preview.body.previous,
    operator: '迁移发行员'
  });
  assert.equal(publish.response.status, 201);
  const issue = publish.body;
  assert.ok(issue.number > 0);
  assert.deepEqual(issue.entries.map(entry => entry.id), ['atlas', 'desk', 'print']);
  const sealedLegend = issue.files.find(file => file.slot === 'legend');
  assert.equal(sealedLegend.path, NEW_LEGEND_PATH);
  assert.deepEqual(sealedLegend.owners.sort(), ['atlas', 'desk', 'print']);
  assert.ok(!issue.files.some(file => file.path === OLD_LEGEND_PATH));
  assert.equal(issue.migrations.length, 3);
  assert.equal(issue.migrations[0].signature, signed.body.signature);

  const receipt = await getJson(origin + '/api/issues/' + issue.number);
  assert.equal(receipt.response.status, 200);
  assert.ok(receipt.body.files.some(file => file.path === NEW_LEGEND_PATH));
  assert.ok(!receipt.body.files.some(file => file.path === OLD_LEGEND_PATH));
  assert.equal(receipt.body.migrations.length, 3);
  assert.equal(workspace.verify(issue.number).complete, true);

  // 实际发布与回执都走新路径：新址 200 且字节原样，旧址 404。
  const newLegendResponse = await fetch(origin + '/issues/' + issue.number + '/' + NEW_LEGEND_PATH);
  assert.equal(newLegendResponse.status, 200);
  assert.equal(newLegendResponse.headers.get('content-type'), 'application/json');
  assert.equal(await newLegendResponse.text(), LEGEND_BYTES.toString());
  const oldLegendResponse = await fetch(origin + '/issues/' + issue.number + '/' + OLD_LEGEND_PATH);
  assert.equal(oldLegendResponse.status, 404);

  const readerText = await (await fetch(origin + '/issues/' + issue.number + '/assets/reader.js')).text();
  assert.match(readerText, /data\/catalog\/legend\.json/);
  assert.doesNotMatch(readerText, /get\('data\/legend\.json'\)/);

  const current = await fetch(origin + '/current/atlas', { redirect: 'manual' });
  assert.equal(current.status, 302);
  assert.equal(current.headers.get('location'), '/issues/' + issue.number + '/atlas.html');
  const page = await fetch(origin + current.headers.get('location'));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /data-catalog="atlas"/);

  // 离线交付包携带同一迁移回执且自校验完整。
  const packetText = await (await fetch(origin + '/api/issues/' + issue.number + '/packet')).text();
  const packet = JSON.parse(packetText);
  assert.equal(examinePacket(packet).complete, true);
  assert.equal(packet.receipt.migrations.length, 3);
  assert.ok(packet.receipt.files.some(file => file.path === NEW_LEGEND_PATH));
  const mirror = await fetch(origin + '/api/packet-inspection', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: packetText
  });
  assert.equal(mirror.status, 200);
  assert.equal((await mirror.json()).complete, true);

  // 重开工作区后凭据与发行记录仍然可用。
  const reopening = await openWorkspace(root);
  try {
    const reopened = await reopening.migrations(spec.id);
    assert.equal(reopened.credentials.length, 1);
    assert.equal(reopened.credentials[0].signature, signed.body.signature);
    assert.equal(reopened.credentials[0].verification.valid, true);
    assert.equal(reopening.receipt(issue.number).migrations[0].credential, 1);
    assert.equal(reopening.verify(issue.number).complete, true);
  } finally {
    reopening.close();
  }
});

test('same new path claimed by two different old items suspends the whole batch', async t => {
  const { root, workspace, spec, audit, origin } = await setup(t);
  await addDuplicateOldLegend(root, spec.id);

  const mig = await workspace.migrations(spec.id);
  const converging = mig.candidates.filter(item => item.toPath === NEW_LEGEND_PATH && item.valid);
  assert.equal(converging.length, 2);
  assert.deepEqual(converging.map(item => item.fromPath).sort(),
    ['data/legend-copy.json', OLD_LEGEND_PATH].sort());

  // 一份凭据同时认领同一新址 → 签发即拒绝，且不落库。
  const combined = await postJson(origin + '/api/cases/' + spec.id + '/migrations', {
    reviewer: '迁移复核员',
    note: '一份凭据两条认领',
    claims: [
      { fromPath: OLD_LEGEND_PATH, toPath: NEW_LEGEND_PATH },
      { fromPath: 'data/legend-copy.json', toPath: NEW_LEGEND_PATH }
    ]
  });
  assert.equal(combined.response.status, 409);
  assert.equal(combined.body.code, 'migration-conflict');
  assert.equal(combined.body.details.conflicts[0].path, NEW_LEGEND_PATH);
  assert.deepEqual(combined.body.details.conflicts[0].fromPaths.sort(),
    ['data/legend-copy.json', OLD_LEGEND_PATH].sort());
  assert.equal((await workspace.migrations(spec.id)).credentials.length, 0);

  // 拆成两份凭据各自签发成功，但准入时跨凭据冲突仍整批暂缓。
  await workspace.signMigration(spec.id, {
    reviewer: '复核员甲', note: '旧图例迁移',
    claims: [{ fromPath: OLD_LEGEND_PATH, toPath: NEW_LEGEND_PATH }]
  });
  await workspace.signMigration(spec.id, {
    reviewer: '复核员乙', note: '副本图例迁移',
    claims: [{ fromPath: 'data/legend-copy.json', toPath: NEW_LEGEND_PATH }]
  });
  assert.equal((await workspace.migrations(spec.id)).credentials.length, 2);

  const fresh = await workspace.inspect(spec.id);
  const input = selected(fresh, 'atlas');
  const plan = await workspace.preview(spec.id, input);
  assert.equal(plan.eligible, false);
  assert.equal(plan.files.length, 0);
  const conflictHold = plan.holds.find(hold => hold.reason === 'migration-conflict');
  assert.ok(conflictHold, JSON.stringify(plan.holds));
  assert.equal(conflictHold.entry, 'atlas');
  assert.equal(conflictHold.detail.path, NEW_LEGEND_PATH);
  assert.deepEqual(conflictHold.detail.fromPaths.sort(),
    ['data/legend-copy.json', OLD_LEGEND_PATH].sort());

  await assert.rejects(workspace.publish(spec.id, input), error => {
    assert.equal(error.code, 'release-held');
    assert.ok(error.details.some(hold => hold.reason === 'migration-conflict'));
    return true;
  });
  assert.equal((await workspace.home()).active, null);
});

test('content swapped after signing invalidates the old credential even with a corrected manifest', async t => {
  const { root, workspace, spec } = await setup(t);
  const credential = await signLegendCredential(workspace, spec);
  const signedDigest = credential.claims[0].to.sha256;

  // 签下后新址被换成别的内容，并把新清单的摘要/长度也改对。
  const swapped = Buffer.from(canonical({ map: '新图', plate: '新版图版', note: '新笺' }));
  await rewriteSlot(root, spec.id, 'candidate', 'legend', swapped, true);

  const mig = await workspace.migrations(spec.id);
  const stored = mig.credentials[0];
  assert.equal(stored.signature, credential.signature);
  assert.equal(stored.claims[0].to.sha256, signedDigest, '旧凭据绑定的仍是签发时摘要');
  assert.equal(stored.verification.signatureValid, true, '凭据本身未被篡改');
  assert.equal(stored.verification.valid, false);
  const claimReport = stored.verification.claims[0];
  assert.ok(claimReport.reasons.includes('new-binding-changed'));
  assert.ok(claimReport.reasons.includes('bytes-differ'));

  const fresh = await workspace.inspect(spec.id);
  const input = selected(fresh, 'atlas');
  const plan = await workspace.preview(spec.id, input);
  assert.equal(plan.eligible, false);
  const invalidHold = plan.holds.find(hold => hold.reason === 'migration-credential-invalid');
  assert.ok(invalidHold, JSON.stringify(plan.holds));
  assert.equal(invalidHold.credential, credential.sequence);
  assert.equal(plan.migrations.length, 0);

  await assert.rejects(workspace.publish(spec.id, input), { code: 'release-held' });
  assert.equal((await workspace.home()).active, null);

  // 换内容后无法用「同字节迁移」重新签发一份凭据来掩盖。
  await assert.rejects(
    workspace.signMigration(spec.id, {
      reviewer: '迁移复核员',
      note: '新址已换内容，尝试重签',
      claims: [{ fromPath: OLD_LEGEND_PATH, toPath: NEW_LEGEND_PATH }]
    }),
    error => error.code === 'migration-unverified'
  );
});

test('unaligned content swap breaks reference completeness and keeps the credential invalid', async t => {
  const { root, workspace, spec } = await setup(t);
  await signLegendCredential(workspace, spec);
  // 只换实物、不改清单：声明摘要与实测不符。
  await rewriteSlot(root, spec.id, 'candidate', 'legend',
    Buffer.from('{"map":"被调换的图例"}'), false);

  const mig = await workspace.migrations(spec.id);
  assert.equal(mig.credentials[0].verification.valid, false);
  const reasons = mig.credentials[0].verification.claims[0].reasons;
  assert.ok(reasons.includes('new-declaration-broken') || reasons.includes('new-binding-changed'));

  const fresh = await workspace.inspect(spec.id);
  const plan = await workspace.preview(spec.id, selected(fresh, 'atlas'));
  assert.equal(plan.eligible, false);
  assert.ok(plan.holds.some(hold => hold.reason === 'migration-credential-invalid' ||
    hold.reason === 'digest-mismatch' || hold.reason === 'file-missing'));
});

test('credential selection can target one signed credential for the batch', async t => {
  const { workspace, spec } = await setup(t);
  await signLegendCredential(workspace, spec);
  const audit = await workspace.inspect(spec.id);
  const base = selected(audit, 'atlas');
  const withSelection = await workspace.preview(spec.id, { ...base, credential: 1 });
  assert.equal(withSelection.eligible, true, JSON.stringify(withSelection.holds));
  const withUnknown = await workspace.preview(spec.id, { ...base, credential: 99 });
  assert.equal(withUnknown.eligible, false);
});
