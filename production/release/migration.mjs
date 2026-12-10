import { fingerprint, label, list, relativeFile, ContractError } from '../evidence/contract.mjs';
import { DecisionError } from '../review/decisions.mjs';

// 迁移凭据：把「旧路径实物 → 新路径实物」的迁移映射封成可复验的凭据。
// 准入与发行时都重新读取磁盘实物，按凭据签下的字节绑定逐条核对；
// 新址内容一旦被更换（即使新清单已改对），旧凭据即失效。

export const MIGRATION_FORMAT = 1;
export const MIGRATION_KIND = 'migration-credential';

export function migrationKey(fromPath, toPath) {
  return fingerprint({ fromPath, toPath });
}

function bindingOf(build, path) {
  const slot = build.manifest.paths.get(path) ?? null;
  const fact = slot ? build.facts.get(slot) : null;
  const file = build.files.get(path) ?? null;
  if (!file) {
    return { slot, fact, file, binding: null };
  }
  return {
    slot,
    fact,
    file,
    binding: { path, slot, size: file.size, sha256: file.sha256 }
  };
}

function cleanRouteEntries(index, slot) {
  const entries = [];
  if (!slot) {
    return entries;
  }
  for (const [entryId, trace] of index.entries) {
    const route = trace.routes.get(slot);
    if (!route) {
      continue;
    }
    const routeSlots = new Set(route);
    const broken = trace.faults.some(fault => routeSlots.has(fault.slot));
    if (!broken) {
      entries.push(entryId);
    }
  }
  return entries.sort();
}

// 核对一条路径映射的当前实物状态。expected 为已签凭据里的绑定，存在时同时验签后字节。
export function inspectClaim(pair, fromPath, toPath, expected = null) {
  const reasons = [];
  if (fromPath === toPath) {
    reasons.push('same-path');
  }
  const oldSide = bindingOf(pair.reference, fromPath);
  const newSide = bindingOf(pair.candidate, toPath);

  if (!oldSide.file) {
    reasons.push('old-missing');
  }
  if (!newSide.file) {
    reasons.push('new-missing');
  }
  if (oldSide.file && !oldSide.slot) {
    reasons.push('old-undeclared');
  }
  if (newSide.file && !newSide.slot) {
    reasons.push('new-undeclared');
  }
  if (oldSide.fact && oldSide.fact.issues.length) {
    reasons.push('old-declaration-broken');
  }
  if (newSide.fact && newSide.fact.issues.length) {
    reasons.push('new-declaration-broken');
  }
  if (oldSide.file && newSide.file &&
      (oldSide.file.sha256 !== newSide.file.sha256 || oldSide.file.size !== newSide.file.size)) {
    reasons.push('bytes-differ');
  }
  if (expected?.from) {
    if (!oldSide.binding || oldSide.binding.sha256 !== expected.from.sha256 ||
        oldSide.binding.size !== expected.from.size) {
      reasons.push('old-binding-changed');
    }
  }
  if (expected?.to) {
    if (!newSide.binding || newSide.binding.sha256 !== expected.to.sha256 ||
        newSide.binding.size !== expected.to.size) {
      reasons.push('new-binding-changed');
    }
  }
  const oldEntries = cleanRouteEntries(pair.leftIndex, oldSide.slot);
  const newEntries = cleanRouteEntries(pair.rightIndex, newSide.slot);
  if (oldSide.slot && oldEntries.length === 0) {
    reasons.push('old-reference-incomplete');
  }
  if (newSide.slot && newEntries.length === 0) {
    reasons.push('new-reference-incomplete');
  }
  return {
    key: migrationKey(fromPath, toPath),
    fromPath,
    toPath,
    ok: reasons.length === 0,
    reasons,
    from: oldSide.binding,
    to: newSide.binding,
    oldEntries,
    newEntries,
    entries: [...new Set([...oldEntries, ...newEntries])].sort()
  };
}

// 同一新路径被两份不同旧件认领时即为冲突。
export function detectConflicts(claims) {
  const byTarget = new Map();
  for (const claim of claims) {
    const toPath = claim.toPath ?? claim.to?.path;
    const fromPath = claim.fromPath ?? claim.from?.path;
    if (!toPath || !fromPath) {
      continue;
    }
    const group = byTarget.get(toPath) ?? new Map();
    if (!group.has(fromPath)) {
      group.set(fromPath, claim.key ?? migrationKey(fromPath, toPath));
    }
    byTarget.set(toPath, group);
  }
  const conflicts = [];
  for (const [path, group] of byTarget) {
    if (group.size > 1) {
      conflicts.push({ path, fromPaths: [...group.keys()], claimKeys: [...group.values()] });
    }
  }
  return conflicts.sort((a, b) => a.path.localeCompare(b.path));
}

function claimPaths(item) {
  if (Array.isArray(item)) {
    return { fromPath: String(item[0] ?? ''), toPath: String(item[1] ?? '') };
  }
  if (item && typeof item === 'object') {
    const from = item.fromPath ?? item.oldPath ?? item.sourcePath ?? item.from?.path ?? item.old?.path;
    const to = item.toPath ?? item.newPath ?? item.targetPath ?? item.to?.path ?? item.new?.path;
    return { fromPath: String(from ?? ''), toPath: String(to ?? '') };
  }
  return { fromPath: '', toPath: '' };
}

export function normalizeClaimRequests(input) {
  const raw = input?.claims ?? input?.migrations ?? input?.mappings ?? [];
  const items = list(raw, 'claims', 64);
  const seen = new Set();
  const requests = [];
  for (const item of items) {
    const { fromPath, toPath } = claimPaths(item);
    const from = relativeFile(fromPath, 'claim.fromPath');
    const to = relativeFile(toPath, 'claim.toPath');
    const key = migrationKey(from, to);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    requests.push({ fromPath: from, toPath: to, key });
  }
  return requests;
}

export function credentialSignature(document) {
  const { signature, sequence, ...sealed } = document;
  void signature;
  void sequence;
  return fingerprint(sealed);
}

// 依据当前案卷实物签发凭据；任何一条映射不满足「同字节 + 引用完整」或存在路径冲突都整单拒绝。
export function buildMigrationCredential(pair, caseId, input = {}) {
  const reviewer = label(input.reviewer ?? input.reviewerName ?? '', 'reviewer', 64);
  const note = label(input.note ?? input.description ?? '', 'note', 360);
  const requests = normalizeClaimRequests(input);
  if (!requests.length) {
    throw new ContractError('请至少选择一条迁移映射', 'claims');
  }
  const evaluations = requests.map(request => inspectClaim(pair, request.fromPath, request.toPath));
  const invalid = evaluations.filter(item => !item.ok);
  if (invalid.length) {
    throw new DecisionError('migration-unverified', '迁移映射未通过字节一致与引用完整核对，不能签发凭据', {
      claims: invalid.map(item => ({
        key: item.key,
        fromPath: item.fromPath,
        toPath: item.toPath,
        reasons: item.reasons
      }))
    });
  }
  const conflicts = detectConflicts(evaluations);
  if (conflicts.length) {
    throw new DecisionError('migration-conflict', '同一新路径被两份不同旧件认领，整批暂缓', { conflicts });
  }
  const claims = evaluations.map(item => ({
    key: item.key,
    from: { ...item.from },
    to: { ...item.to }
  }));
  const recorded = new Date().toISOString();
  const document = {
    format: MIGRATION_FORMAT,
    kind: MIGRATION_KIND,
    caseId,
    pairId: pair.pairId,
    recorded,
    reviewer,
    note,
    claims
  };
  return { ...document, signature: fingerprint(document) };
}

// 用当前实物复验一份已签凭据；签名、字节绑定、引用闭包和路径冲突全部重新检查。
export function verifyCredential(pair, credential) {
  if (!credential || credential.format !== MIGRATION_FORMAT || credential.kind !== MIGRATION_KIND ||
      !Array.isArray(credential.claims)) {
    return { valid: false, signatureValid: false, conflicts: [], claims: [], reasons: ['bad-credential'] };
  }
  const signatureValid = credentialSignature(credential) === credential.signature;
  const claims = credential.claims.map(claim =>
    inspectClaim(pair, claim.from?.path ?? '', claim.to?.path ?? '', claim));
  const conflicts = detectConflicts(credential.claims.map(claim => ({
    key: claim.key,
    fromPath: claim.from?.path,
    toPath: claim.to?.path
  })));
  const valid = signatureValid && conflicts.length === 0 && claims.every(item => item.ok);
  return { valid, signatureValid, conflicts, claims };
}

// 从当前对照中找出可提议的迁移线索：位置差异 + 跨侧同摘要路径关联。
export function findMigrationCandidates(pair) {
  const found = new Map();
  function add(fromPath, toPath, source, entryId) {
    if (!fromPath || !toPath || fromPath === toPath) {
      return;
    }
    const key = migrationKey(fromPath, toPath);
    const current = found.get(key) ?? { key, fromPath, toPath, sources: [], entryIds: new Set() };
    if (!current.sources.includes(source)) {
      current.sources.push(source);
    }
    if (entryId) {
      current.entryIds.add(entryId);
    }
    found.set(key, current);
  }
  for (const card of pair.cards.values()) {
    for (const delta of card.deltas) {
      if (delta.subject === 'asset' && delta.reasons.includes('location')) {
        add(delta.from?.path, delta.to?.path, 'location-delta', card.id);
      }
    }
  }
  const digestPaths = new Map();
  for (const [path, file] of pair.candidate.files) {
    const paths = digestPaths.get(file.sha256) ?? [];
    paths.push(path);
    digestPaths.set(file.sha256, paths);
  }
  for (const [fromPath, file] of pair.reference.files) {
    for (const toPath of digestPaths.get(file.sha256) ?? []) {
      add(fromPath, toPath, 'byte-correlation');
    }
  }
  return [...found.values()].map(item => {
    const inspection = inspectClaim(pair, item.fromPath, item.toPath);
    return {
      key: item.key,
      fromPath: item.fromPath,
      toPath: item.toPath,
      sources: item.sources,
      entries: [...new Set([...item.entryIds, ...inspection.entries])].sort(),
      valid: inspection.ok,
      reasons: inspection.reasons,
      identical: !inspection.reasons.includes('bytes-differ'),
      referencesComplete: !inspection.reasons.some(reason =>
        reason === 'new-reference-incomplete' || reason === 'new-declaration-broken' ||
        reason === 'new-undeclared' || reason === 'new-missing'),
      from: inspection.from,
      to: inspection.to
    };
  }).sort((a, b) => a.fromPath.localeCompare(b.fromPath) || a.toPath.localeCompare(b.toPath));
}

function requestedSequences(input) {
  if (!input || typeof input !== 'object') {
    return null;
  }
  const raw = [];
  if (input.credential !== undefined) {
    raw.push(input.credential);
  }
  if (input.migrationCredential !== undefined) {
    raw.push(input.migrationCredential);
  }
  if (Array.isArray(input.credentials)) {
    raw.push(...input.credentials);
  }
  if (!raw.length) {
    return null;
  }
  const sequences = new Set();
  for (const value of raw) {
    const number = Number(value);
    if (Number.isSafeInteger(number) && number > 0) {
      sequences.add(number);
    }
  }
  return sequences;
}

function claimTouchesEntry(pair, fromPath, toPath, entryId) {
  const leftTrace = pair.leftIndex.entries.get(entryId);
  const rightTrace = pair.rightIndex.entries.get(entryId);
  const fromSlot = pair.reference.manifest.paths.get(fromPath);
  const toSlot = pair.candidate.manifest.paths.get(toPath);
  return Boolean(
    (fromSlot && leftTrace?.routes.has(fromSlot)) ||
    (toSlot && rightTrace?.routes.has(toSlot))
  );
}

// 凭据覆盖的差异：迁移槽位自身的位置/增删差异，加上直接引用新址的上游（如阅读器）变更。
export function coveredDeltaIdsForClaim(pair, card, inspection) {
  const ids = new Set();
  const toSlot = inspection.to?.slot ?? pair.candidate.manifest.paths.get(inspection.toPath);
  const fromSlot = inspection.from?.slot ?? pair.reference.manifest.paths.get(inspection.fromPath);
  for (const delta of card.deltas) {
    if (delta.subject !== 'asset') {
      continue;
    }
    const pathMatch = delta.from?.path === inspection.fromPath || delta.to?.path === inspection.toPath;
    const slotMatch = delta.slot === toSlot || delta.slot === fromSlot;
    if (pathMatch || slotMatch) {
      ids.add(delta.id);
    }
  }
  if (toSlot) {
    for (const fact of pair.candidate.facts.values()) {
      if (fact.refs.includes(toSlot)) {
        const companion = card.deltas.find(delta => delta.subject === 'asset' && delta.slot === fact.id);
        if (companion) {
          ids.add(companion.id);
        }
      }
    }
  }
  return [...ids];
}

// 批次准入用：汇总本批可用凭据，产出阻断 hold、可核销的差异 id 与回执用迁移记录。
export function planMigrations(pair, entryIds, credentials = [], input = {}) {
  const sequences = requestedSequences(input);
  const used = credentials.filter(credential =>
    credential && (sequences === null || sequences.has(Number(credential.sequence))));
  const holds = [];
  const coveredDeltaIds = new Set();
  const resolutions = [];
  const reports = [];

  const unionClaims = [];
  for (const credential of used) {
    for (const claim of credential.claims ?? []) {
      unionClaims.push({
        key: claim.key,
        fromPath: claim.from?.path,
        toPath: claim.to?.path,
        credential: credential.sequence
      });
    }
  }
  for (const conflict of detectConflicts(unionClaims)) {
    const affected = entryIds.filter(id =>
      unionClaims.some(claim => claim.toPath === conflict.path && claimTouchesEntry(pair, claim.fromPath, claim.toPath, id)));
    holds.push({
      entry: affected.length === 1 ? affected[0] : null,
      reason: 'migration-conflict',
      detail: conflict
    });
  }

  for (const credential of used) {
    const report = verifyCredential(pair, credential);
    reports.push({
      sequence: credential.sequence,
      reviewer: credential.reviewer,
      recorded: credential.recorded,
      signature: credential.signature,
      valid: report.valid,
      conflicts: report.conflicts,
      claims: report.claims.map(item => ({
        key: item.key,
        fromPath: item.fromPath,
        toPath: item.toPath,
        ok: item.ok,
        reasons: item.reasons
      }))
    });
    for (const entryId of entryIds) {
      const touched = report.claims.filter(item =>
        claimTouchesEntry(pair, item.fromPath, item.toPath, entryId));
      if (!touched.length) {
        continue;
      }
      const broken = touched.filter(item => !item.ok);
      if (broken.length) {
        holds.push({
          entry: entryId,
          reason: 'migration-credential-invalid',
          credential: credential.sequence,
          detail: {
            credential: credential.sequence,
            signature: credential.signature,
            claims: broken.map(item => ({
              key: item.key,
              fromPath: item.fromPath,
              toPath: item.toPath,
              reasons: item.reasons,
              expected: { from: credential.claims.find(c => c.key === item.key)?.from ?? null,
                to: credential.claims.find(c => c.key === item.key)?.to ?? null },
              observed: { from: item.from, to: item.to }
            }))
          }
        });
        continue;
      }
      const card = pair.cards.get(entryId);
      const covered = new Set();
      for (const item of touched) {
        for (const deltaId of coveredDeltaIdsForClaim(pair, card, item)) {
          covered.add(deltaId);
        }
      }
      for (const deltaId of covered) {
        coveredDeltaIds.add(deltaId);
      }
      resolutions.push({
        entry: entryId,
        credential: credential.sequence,
        signature: credential.signature,
        reviewer: credential.reviewer,
        note: credential.note,
        recorded: credential.recorded,
        claims: touched.map(item => ({
          key: item.key,
          from: item.from ? { ...item.from } : null,
          to: item.to ? { ...item.to } : null
        })),
        coveredDeltas: [...covered].sort()
      });
    }
  }
  return { holds, coveredDeltaIds: [...coveredDeltaIds], resolutions, reports };
}

// 语义别名：便于外部调用方按不同命名约定引用同一套迁移凭据能力。
export const signMigrationCredential = buildMigrationCredential;
export const createMigrationCredential = buildMigrationCredential;
export const issueMigrationCredential = buildMigrationCredential;
export const verifyMigrationCredential = verifyCredential;
export const migrationCandidates = findMigrationCandidates;
export const planMigration = planMigrations;
export const evaluateClaim = inspectClaim;
export const findConflicts = detectConflicts;
