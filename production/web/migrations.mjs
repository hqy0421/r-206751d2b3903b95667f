import { api, badge, button, bytes, date, el, empty, field, notice, panel, stamp, table } from './dom.mjs';

function claimPaths(fromPath, toPath) {
  return el('div', { className: 'stack' },
    el('code', {}, fromPath),
    el('span', { className: 'muted', 'aria-hidden': 'true' }, '↓ 原样迁移'),
    el('code', { className: 'literal' }, toPath)
  );
}

function validityBadge(valid) {
  return el('span', {
    className: 'badge badge-' + (valid ? 'ready' : 'broken'),
    title: valid ? '按当前实物复验通过' : '按当前实物复验未通过'
  }, valid ? '凭据有效' : '凭据失效');
}

function candidateTable(candidates) {
  if (!candidates.length) {
    return empty('没有发现同字节的路径迁移线索；可先在槽位对照中确认新旧路径。');
  }
  return table(['选用', '旧路径 → 新路径', '字节与摘要', '引用闭包', '关联入口', '线索'],
    candidates.map(candidate => [
      el('input', {
        type: 'checkbox',
        name: 'migration-claim',
        value: JSON.stringify({ fromPath: candidate.fromPath, toPath: candidate.toPath }),
        checked: candidate.valid ? true : null,
        disabled: candidate.valid ? null : true,
        'aria-label': '选择迁移 ' + candidate.fromPath + ' 到 ' + candidate.toPath
      }),
      claimPaths(candidate.fromPath, candidate.toPath),
      el('div', { className: 'stack' },
        el('span', {}, candidate.identical ? '字节一致 · ' + bytes(candidate.from?.size ?? null) : '字节不一致'),
        stamp(candidate.from?.sha256 ?? candidate.to?.sha256 ?? null)
      ),
      candidate.referencesComplete
        ? badge('ready')
        : el('span', { className: 'badge badge-broken' }, '引用不完整'),
      candidate.entries.join('、') || '—',
      candidate.sources.map(source => source === 'location-delta' ? '位置差异' : '同摘要关联').join('、')
    ]),
    '迁移候选线索'
  );
}

function credentialTable(credentials) {
  if (!credentials.length) {
    return empty('还没有迁移凭据。核对候选映射后，由复核人签发凭据，发行批次即可承认本次迁移。');
  }
  return table(['凭据', '复核人', '说明', '迁移映射（旧 → 新）', '签发时间', '当前复验'],
    credentials.map(credential => {
      const verification = credential.verification;
      const reasonText = verification && !verification.valid
        ? verification.claims.flatMap(claim => claim.reasons).join('、')
        : '';
      return [
        '#' + credential.sequence,
        credential.reviewer,
        el('div', { className: 'stack' },
          el('span', {}, credential.note),
          el('small', { className: 'muted' }, '签名 '),
          stamp(credential.signature)
        ),
        el('div', { className: 'flow' }, credential.claims.map(claim =>
          claimPaths(claim.from?.path, claim.to?.path))),
        date(credential.recorded),
        el('div', { className: 'stack' },
          verification ? validityBadge(verification.valid) : badge('review'),
          reasonText ? el('small', { className: 'muted' }, reasonText) : null
        )
      ];
    }),
    '已签迁移凭据（准入与发行时按当前实物重新复验）'
  );
}

export function migrationPanel(context) {
  const candidateBox = el('div', { className: 'flow' }, empty('正在读取迁移线索…'));
  const credentialBox = el('div', { className: 'flow' }, empty('正在读取凭据…'));
  const reviewer = el('input', { name: 'reviewer', maxlength: '64', required: true, placeholder: '复核人姓名' });
  const note = el('textarea', { name: 'note', maxlength: '360', required: true, rows: '2',
    placeholder: '例如：合并展馆目录后，图例内容原样迁入 data/catalog/，引用已改到新路径' });
  const form = el('form', { className: 'flow' },
    el('p', { className: 'muted' },
      '勾选同字节且新引用完整的旧路径→新路径映射，由复核人签发一份迁移凭据。同一新路径被两份不同旧件认领时，整批暂缓；凭据签下后新址内容若被更换，旧凭据自动失效。'),
    candidateBox,
    field('复核人', reviewer),
    field('迁移说明', note),
    el('div', { className: 'actions' },
      el('button', { className: 'button primary', type: 'submit' }, '签发迁移凭据'),
      button('重新读取线索', () => context.perform(load))
    )
  );

  async function load() {
    const data = await context.read('cases/' + context.id + '/migrations');
    candidateBox.replaceChildren(candidateTable(data.candidates));
    credentialBox.replaceChildren(credentialTable(data.credentials));
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    context.perform(async () => {
      const claims = [...form.querySelectorAll('[name=migration-claim]:checked')].map(control => {
        try {
          return JSON.parse(control.value);
        } catch {
          return null;
        }
      }).filter(Boolean);
      if (!claims.length) {
        notice('请先勾选至少一条通过核对的迁移映射', true);
        return;
      }
      const submit = form.querySelector('[type=submit]');
      submit.disabled = true;
      try {
        const created = await api('cases/' + context.id + '/migrations', {
          reviewer: reviewer.value,
          note: note.value,
          claims
        });
        reviewer.value = '';
        note.value = '';
        notice('迁移凭据 #' + created.sequence + ' 已签发，核对准入时将按新路径放行');
        await load();
      } finally {
        submit.disabled = false;
      }
    });
  });

  load().catch(() => {
    candidateBox.replaceChildren(empty('迁移线索读取失败，可稍后重新读取。'));
  });

  return panel('迁移凭据', form, credentialBox);
}
