import { ordered, uniqueTokens } from '../evidence/contract.mjs';
import { DecisionError, requireCard, reviewStatus } from '../review/decisions.mjs';
import { planMigrations } from './migration.mjs';

function inspectSelection(pair, ids, stamps, reviews) {
  const entries = [];
  const holds = [];
  for (const id of ids) {
    const card = requireCard(pair, id);
    const review = reviewStatus(card, reviews);
    if (stamps[id] !== card.stamp) {
      holds.push({ entry: id, reason: 'stale-evidence', current: card.stamp });
    }
    for (const fault of card.faults) {
      holds.push({ entry: id, reason: fault.code, detail: fault });
    }
    for (const deltaId of review.pending) {
      const delta = card.deltas.find(item => item.id === deltaId);
      holds.push({ entry: id, reason: 'needs-review', deltaId, slot: delta.slot });
    }
    entries.push({
      id,
      title: card.title,
      stamp: card.stamp,
      state: review.state,
      approvals: review.changes.filter(change => change.accepted).map(change => change.decision.sequence),
      deltaCount: card.deltas.length
    });
  }
  return { entries, holds };
}

function composeFiles(pair, entries) {
  const files = new Map();
  for (const item of entries) {
    const trace = pair.rightIndex.entries.get(item.id);
    const root = pair.candidate.facts.get(trace.entry.root);
    item.page = root.path;
    item.files = [];
    for (const slot of ordered(trace.routes.keys())) {
      const fact = pair.candidate.facts.get(slot);
      const actual = pair.candidate.files.get(fact.path);
      if (!actual || actual.sha256 !== fact.declared.sha256 || actual.size !== fact.declared.size) {
        throw new DecisionError('incomplete-seal', '封存时找不到已核实物');
      }
      if (!files.has(fact.path)) {
        files.set(fact.path, {
          path: fact.path,
          kind: fact.kind,
          slot,
          digest: actual.sha256,
          size: actual.size,
          owners: []
        });
      }
      files.get(fact.path).owners.push(item.id);
      item.files.push(fact.path);
    }
    item.files.sort();
  }
  return ordered(files.keys()).map(path => files.get(path));
}

export function planRelease(pair, input, reviews, credentials = []) {
  const ids = uniqueTokens(input.entries, 'entries');
  if (!ids.length) {
    throw new DecisionError('empty-batch', '请选择至少一个入口');
  }
  const { entries, holds } = inspectSelection(pair, ids, input.stamps ?? {}, reviews);
  const migration = planMigrations(pair, ids, credentials, input);
  // 迁移凭据按当前实物复验通过后，核销它所覆盖的迁移差异待批项；
  // 其余证据缺口（硬故障、无关变更、过期指纹）仍然阻断。
  const covered = new Set(migration.coveredDeltaIds);
  const filteredHolds = holds.filter(hold =>
    !(hold.reason === 'needs-review' && hold.deltaId && covered.has(hold.deltaId)));
  filteredHolds.push(...migration.holds);
  const eligible = filteredHolds.length === 0;
  const files = eligible ? composeFiles(pair, entries) : [];
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  return {
    pairId: pair.pairId,
    eligible,
    entries,
    files,
    holds: filteredHolds,
    totalBytes,
    migrations: migration.resolutions,
    migrationCredentials: migration.reports
  };
}
