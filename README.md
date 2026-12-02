# 农场遥测可信接收与审计

采集端按预约观测试段回传合成观测帧。中心核对采集端登记、材料代次、时段、序号和观测量范围。同一采集流的乱序帧暂存，只有连续确认后才进入可供报告使用的观测表。发现合法签章下的冲突时，该时段停止新增确认。错过截止的待收帧保留拒收依据。本项目用于安全接收和审计合成读数。

## 环境与使用

Node.js 22.23.4，使用原生 SQLite、HTTP 和密码库，业务运行无需第三方依赖。

```sh
npm test
npm run build
npm run demo
node src/cli.js help
```

演示启动本机回环 HTTP 服务，通过真实请求提交乱序帧，再补齐、结束观测试段并发布报告。独立验证可追溯到原始帧及报告截面。

管理员使用 `key` 与 `init` 生成私有中心材料和账本，以 `operate` 办理登记。输入为规范 JSON（可由 `src/contract.js` 中 canonical 函数生成）。管理员运行的目录应由本机账号独占，中心材料不得交给采集端。

- `add-plot` 接收 plot、label。 `add-source` 接收 source、plot、label、material（32 字节独立合成登记材料的十六进制表示）。
- `open-assignment` 接收 assignment、source、starts、ends、channels、expected。时间用整数 Unix 秒；预期帧数 1 至 180。支持 air-index、soil-index、light-index 三种合成量，允许范围为 0 至 1000。观测时段是左闭右开，等待补收最长到时段结束后 120 秒。
- 本机 `serve` 仅开放 `POST /intake`，使用规范 JSON 和 HMAC 身份绑定。 `outbox` 根据源登记配置提交，配置含 source、epoch、assignment、material、receiptMaterial。最后一项由管理员执行 `receipt-key` 取得的 Ed25519 公钥。每帧含完整范围、观测时刻、序号及前序包摘要。采集端验证中心回执，只有实际接收状态成立才在本机标记确认。中断后可以重送帧或用 `outbox bind` 导入原帧的合法确认。
- `lane`、`packets`、`observations`、`quality`、`monitor` 和 `diagnose` 提供管理端发现缺失与乱序的查询。 `review-anomaly` 保存复核意见，不把曾经冲突的链恢复为可信。
- `preview` 接收 plot、starts、ends。报告必须覆盖完整观测窗，所有预期帧及对应的有效观测量都实际接收，且时段已经封闭。 `publish-report` 使用同样范围和 expectChecksum，报告改变后必须重新预览；已有报告可用 prior 关联。报告撤下或之后状态变化不破坏原有签章事实。
- `historical-report` 按原发布截点重放；`report-bundle` 生成可独立核验的报告及可找到的单帧签章回执。一份离线证明只能证明其给出的证据，离线时不能证明此刻报告未撤下。 `inspect` 独立对照权威记录、接收链与物化观测。 `freeze` 生成私有 SQLite 快照及独立签章清单，`verify-copy` 验证独立快照。

## 观测项更正办理（不改动原始签章链）

全部帧送达后，某个观测量仍可能是 `uncertain`，或已接收帧缺少某个登记渠道读数（`omitted`）。现场复核找到有效合成记录后，走独立的更正办理链；原始帧、原始物化观测与旧回执一律保留，更正只作为叠加依据进入新的报告截面。

1. 管理端 `operate <账本> <材料> open-correction <JSON>`：输入 `{assignment,seq,channel,reason}`。中心核对该 `(时段,序号,渠道)` 对应帧已连续确认，且当前确为不确定或缺失；已是 `ok` 的项拒绝发起。一个更正只覆盖一个观测项，同一在办项不可重复发起。返回更正号与缺陷类型（`uncertain`/`omitted`）及旧事实摘要 `basis`。
2. 独立复核 `review-correction`：输入 `{number,decision:"approve"|"reject",deadline,note}`。批准时必须给出唯一允许补充的观测项（即更正单本身的 `assignment/seq/channel`）和 Unix 秒期限；复核结论不可变，重复提交同一结论返回 `changed:false`，改写意见报 `closed`。
3. 采集端领取确认：`correction <目录> <配置JSON> pull <端口>` 查询本身份已获准范围；`claim <端口> <更正号>` 以采集端 HMAC 身份签名领取，中心记录 `correction-claimed` 并签发 Ed25519 领取回执，采集端用 `receipt-key` 公钥核对后留存。配置与 `outbox` 相同（`source/epoch/assignment/material/receiptMaterial`），可选 `frameFolder` 指向保存 `frame-NNN.json` 的发件箱目录。
4. 采集端按当时旧观测提交更正：`correction <目录> <配置JSON> append <规格JSON>`（规格 `{correction,seq,channel,value}`，从本地 `frame-<seq>.json` 取观测时刻与原帧摘要作为 `oldChecksum`），再 `correction <目录> <配置JSON> send <端口>`；也可直接用 `CorrectionBox.appendFromFrame` 或 `center.submit` 提交 `kind:"correction"` 的规范信封（与普通帧一样经 `POST /intake`，按 `kind` 分流，`serve` 仍只开放该端点）。中心强制：身份与时段绑定、更正项与批准范围逐字段一致、更正单已批准、接收时刻不晚于期限、观测时刻与旧帧一致、`oldChecksum` 指向已接受的原始签章帧且旧质量事实与办理依据相符、HMAC 签章有效。任何不满足的版本都不会入库或进入报告；时段封闭不影响获准更正的受理，但封闭后与更正无关的新帧仍按原规则拒绝。
5. 版本仲裁：同一更正的每个真实收件版本都独立留证（`correction_versions` + `correction_receipts` + 哈希账本事件），完全相同的重送幂等并回带 `duplicate` 回执；不同版本按真实收件次序（版本自增 id）取最后一个期限内有效版本为 `usable`，更早版本保留为被取代证据。期限外的迟交版本在受理处拒绝，不产生可用值。`operate correction {number}` 返回完整办理事实、全部版本、回执与 `usable`；`correction ... audit` 供采集端核对本地回执。
6. 值班员重新结算：重新 `preview` 会叠加当前可用更正并再次检查所有帧与渠道（仍缺其他数据时状态为 `incomplete` 并给出 `unusable-<channel>` 等原因）；完整后 `publish-report` 凭新的 `expectChecksum` 生成新修订报告（用 `prior` 承接最新报告，旧报告转 `superseded`）。报告摘要新增 `corrections` 依据引用（更正号、项、版本、摘要、读数、回执号），渠道摘要的 `corrected` 列出每个新值来自哪一次合法补充；原始 `observations` 行不变，`quality` 查询仍显示原不确定状态。
7. 历史与独立核验：`historical-report` 把更正事件纳入账本重放，能逐字节还原任一报告截点（旧报告只含当时已受理的版本），并返回 `corrections` 计数；`compare-reports` 可对比更正前后的报告与指标；`report-bundle` 的 `corrections` 携带每份可用更正的中心签章回执，`verify-bundle` 用同一 Ed25519 公钥独立核对并返回 `independentCorrectionReceiptCount`。`inspect` 新增更正表与账本/回执/报告投影的一致性检查；篡改更正读数、回执或报告引用都会使 `ok:false`。旧帧回执仍只证明旧帧被接收，其载荷不含更正批准语义，不能被解释为中心认可后来的读数。

`npm run demo` 现在演示完整链路：三帧送达但第二帧 `air-index` 不确定 → 预览受阻 → 发起/批准更正 → 采集端领取并经真实回环 HTTP 提交两个版本（262、265）→ 仲裁取 265 → 重新预览完整并发布报告 → 历史重放与 bundle 更正回执核验 → 旧回执语义不变 → `inspect` 通过。

所有读数与标识都是本地合成样本。HTTP 接收面限本机回环，消息签章校验真实性和完整性。采集端 HMAC 材料及中心数据库必须由私有路径保护。报告与账本是独立用途，账本快照含内部数据和登记材料，只提供给系统管理员。
