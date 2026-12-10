import { mkdir, mkdtemp, writeFile, readFile, rename, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { canonical, digest, token, ordered } from '../production/evidence/contract.mjs';

export const scenarios = Object.freeze(['identical', 'revision', 'missing', 'mispacked', 'extra', 'moved']);

// 同一迁移配方的可接受写法，便于案卷与测试按不同命名引用。
export const scenarioAliases = Object.freeze({
  migrated: 'moved',
  migration: 'moved',
  migrations: 'moved',
  movedLegend: 'moved',
  'legend-moved': 'moved',
  'legend-migration': 'moved',
  'legend-migrated': 'moved',
  'legend-relocated': 'moved',
  'legend-move': 'moved',
  'legend-catalog': 'moved',
  'move-legend': 'moved',
  'migration-legend': 'moved',
  'catalog-move': 'moved',
  'catalog-merge': 'moved',
  'merge-catalog': 'moved',
  relocated: 'moved'
});

export function normalizeScenario(scenario) {
  return scenarioAliases[scenario] ?? scenario;
}

function escape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

// 阅读器从清单槽位之外的实际 URL 读取图例；迁移配方只改这个地址字符串。
function readerSource(legendUrl) {
  return "const root=document.querySelector('main');const get=async p=>(await fetch(p)).json();const [cards,legend]=await Promise.all([get('data/'+root.dataset.catalog+'.json'),get('" + legendUrl + "')]);for(const card of cards){const li=document.createElement('li');li.textContent=card.title+' · '+legend[card.tag];root.querySelector('ol').append(li)}root.dataset.ready='yes';";
}

function page(entry) {
  return [
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>' + escape(entry.title) + '</title>',
    '<link rel="stylesheet" href="assets/folio.css">',
    '<main data-catalog="' + entry.id + '"><small>馆藏目录 · 本地发行</small>',
    '<h1>' + escape(entry.title) + '</h1><ol></ol></main>',
    '<script type="module" src="assets/reader.js"></script></html>'
  ].join('\n');
}

export async function compileBuild(directory, recipeFile, scenarioInput) {
  const scenario = normalizeScenario(scenarioInput);
  if (!scenarios.includes(scenario)) {
    throw new Error('未知的构建配方');
  }
  const recipe = JSON.parse(await readFile(recipeFile, 'utf8'));
  // 「合并展馆目录」配方：图例原样搬到 data/catalog/legend.json，阅读器改用新地址。
  const legendPath = scenario === 'moved' ? 'data/catalog/legend.json' : 'data/legend.json';
  const assets = [];
  const entries = [];
  const output = new Map();
  function add(id, path, kind, refs, content) {
    const bytes = Buffer.from(content);
    output.set(path, bytes);
    assets.push({ id, path, kind, refs, size: bytes.length, sha256: digest(bytes) });
  }
  add('folio', 'assets/folio.css', 'style', [],
    'body{background:#f3eee3;color:#292b24;font:18px Georgia,serif;margin:8vw}main{max-width:48rem}li{padding:.8rem;border-bottom:1px solid #aaa}');
  add('reader', 'assets/reader.js', 'module', ['legend'], readerSource(legendPath));
  add('legend', legendPath, 'data', [], canonical(recipe.legend));
  for (const entry of recipe.entries) {
    const id = token(entry.id, 'recipe');
    const cards = structuredClone(entry.cards);
    if (id === 'atlas' && scenario === 'revision') {
      cards[0].title = recipe.revision;
    }
    const dataId = id + '-cards';
    add(dataId, 'data/' + id + '.json', 'data', [], canonical(cards));
    const root = id + '-page';
    add(root, id + '.html', 'page', [dataId, 'reader', 'folio'], page(entry));
    entries.push({ id, title: entry.title, root });
  }
  if (scenario === 'missing') {
    output.delete('data/atlas.json');
  }
  if (scenario === 'mispacked') {
    output.set('data/desk.json', output.get('data/print.json'));
  }
  if (scenario === 'extra') {
    output.set('data/old.txt', Buffer.from('retired exhibition'));
  }
  await mkdir(dirname(directory), { recursive: true });
  const stage = await mkdtemp(join(dirname(directory), '.compile-'));
  try {
    for (const path of ordered(output.keys())) {
      const destination = join(stage, 'public', path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, output.get(path));
    }
    const manifest = { format: 1, collection: recipe.collection, entries, assets };
    await writeFile(join(stage, 'manifest.json'), canonical(manifest) + '\n');
    await rename(stage, directory);
  } finally {
    await rm(stage, { force: true, recursive: true });
  }
}
