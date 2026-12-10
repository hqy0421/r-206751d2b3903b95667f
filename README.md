# ManifestParity

用两次本机构建的清单和实际交付字节核对馆藏前端。每个入口有独立的引用闭包和审阅指纹。已有决定只适用于当时查到的那份证据。准入重新读取实物，整批通过后把入口和字节共同封存在 SQLite，历史地址继续读取该次发行。

## Windows 本机运行

需 Node.js 24 及以上和 npm。浏览器测试用本机 Chrome，也可通过 CHROME_PATH 指向兼容的 Edge 浏览器。依赖锁无第三方运行时包。

```powershell
npm.cmd ci --offline --no-audit --no-fund
npm.cmd run build
npm.cmd test
npm.cmd run test:browser
npm.cmd start
```

访问 http://127.0.0.1:4026/。默认状态和构建输出位于此仓的 .local/。可用 PARITY_HOME 指定本地状态目录，用 PORT 改本机端口。脚本打印独立的参照与候选构建目录所在的案卷路径。构建可指定输出父目录及候选配方，例如 npm.cmd run build -- .local mispacked。候选配方有 identical、revision、missing、mispacked、extra、moved；其中 moved（别名 migrated / migration / legend-moved）把图例从 data/legend.json 原样挪到 data/catalog/legend.json，并把阅读器引用改到新路径，用于演练迁移凭据。

## 样本流程

1. 打开默认「馆藏冬季修订」。在「港湾图集」选择 atlas-cards 展开两侧字节证据。批准修订差异时填复核人与说明。
   「重现核对」可按原配方在独立临时目录重新构建，查找清单事实及实物差异。
2. 在「发行批次」勾选「港湾图集」和「编目案头」，填写操作人，点击「核对准入」及「确认发行」。回执中可打开真实的封存页面和校验封存摘要。发行档案也列出 /current/atlas 等固定地址。固定地址在复验所需实物后跳转到对应快照。
3. 新建「原样重建」对「缺少图集资料」或「案头资料错装」的案卷。选择受影响入口及另一入口，核对整批阻断原因。受影响范围可从闭包与实际摘要追查。
4. 从任意有效发行下载交付包，在发行档案的「核对离线交付包」选中文件。校验回执、对象摘要及入口和文件的双向归属，无需原构建目录。
5. 新建候选配方为「图例迁移新路径」（moved）的案卷：图例已从 data/legend.json 字节原样迁到 data/catalog/legend.json，阅读器引用也改到新路径，但对照仍把位置变化与阅读器变更列为待复核。在「迁移凭据」面板勾选候选映射、填写复核人与说明后签发一份凭据；「发行批次」核对准入即放行，预览与发行回执的「迁移凭据 · 本批放行依据」均记录凭据签名和旧→新路径，实际发布只封存/服务新路径，旧路径返回 404。若同一新路径被两份不同旧件认领，签发与准入都会以 migration-conflict 整批暂缓；凭据签下后新址内容被更换（即使候选清单已同步改对），复验立即判定 migration-credential-invalid，旧凭据不可复用。

入口 API 位于 /api/home、/api/cases、/api/cases/{id} 及其 graph、slot、bytes、decide、preview、publish 请求。迁移凭据使用 /api/cases/{id}/migrations：GET 返回候选迁移线索（字节一致性、引用闭包、关联入口）与已签凭据及其按当前实物的复验结果；POST 提交 {reviewer, note, claims:[{fromPath,toPath}]} 签发，映射未通过同字节与引用完整核对返回 409 migration-unverified，同一新路径被多份旧件认领返回 409 migration-conflict。preview/publish 的请求还可用 credential（序号）或 credentials（序号数组）选择凭据。/api/issues/{number} 提供回执（含 migrations 放行依据），后缀 /integrity 和 /packet 分别提供封存复验和交付包。公开的本机发行地址有 /current/{entry} 和 /issues/{number}/{path}。构建配方与文件均为仓内合成馆藏材料。

浏览器测试默认临时运行并清理本仓的 Chrome 配置目录。可保存机器可读的 CDP 实测与 Navigation/Resource Timing 数据。

```powershell
npm.cmd run test:browser -- --evidence .local/chromium-evidence.json
```

工作台通过回环提供单机流程。复核人与操作人是本地记录标签。交付包摘要校验自洽性，发行身份由交付双方确认。
