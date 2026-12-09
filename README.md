# 滨水慢行图档核查台

园区值班员改用离线图档复核合成的入口、步道和休憩点。值班员可以看临时封闭、路面和净宽如何影响不同人群的线路，也可以把核实过的一次巡检交给接班人复验。本项目自行约定坐标和施工资料，仅供本地软件演示。

## 本地使用

用 Node.js 22.15 或更新的 22.x 安装锁定依赖后，运行 `npm test`。执行 `npm run build && npm run acceptance` 会创建一套合成图档，展示桥封闭后的绕行、第二个施工点生效后断路、工程结束后恢复。命令帮助可用 `npm start -- --help` 查看。

- `pack-chart JSON CHART` 和 `pack-works JSON WORKS` 将原始图档和施工档转为有界二进制格式。`chart`、`works` 可核对文件内的版本、摘要和内容。
- `route CHART PROFILE MINUTE FROM TO [WORKS...]` 查观测分钟下的路线、替代路径和无路时的阻断点。文件按当时状态提供静态路线，费用按距离、坡度和路面估算。`windows` 比较一段时间内哪些施工窗口改变通行。
- `trail` 查看整条步道的原资料及限制理由，`junction` 对照同一岔路不同方向的准入。`near` 按坐标查附近的方式，`tile` 保留穿过图幅的边以及它所引用的外部节点。
- `overview` 查各入口可达点，`rests` 复核入口到休息台的往返，`islands` 显示忽略方向的地理连片，`health` 区分只能进入或出发的节点。地理连片不能证明存在双向路线。
- `walk` 核对手工巡检顺序读取的边，`itinerary` 计算各检查点之间的路线及总距离。`mark` 记录一条已核实的实际路线，`check` 使用原图档、工区资料和观测时间复核该条记录。查询发生条件变化时可以查看 `compare`、`editions` 和 `profiles`。
- `write-review` 写出可以回查的路线资料。输入格式或身份不符合要求时，已有报告仍可读取。无路时同样写入正式的负面核查结论。
- `pack-legacy JSON LEGACY` 与 `pack-map JSON MAP` 把老里程工单和图段对应资料转为有界二进制（魔数 `LKLO`、`LKCM`）；`legacy`、`map` 可核对文件内版本、摘要与内容。
- `remap OLD-CHART NEW-CHART PROFILE MINUTE LEGACY MAP...` 把按“长步道编号 + 离起点里程”登记的老工单裁决到新版拆段图上的具体小段，输出每条工单的确切覆盖片、未能认定的里程单元格、每份来件的投影与争议、各岔口逐侧可达性。也可省略 `PROFILE MINUTE` 做纯空间核查（使用最宽通行参数），或只给一个请求 JSON。别名 `correspond`、`correspondence`、`reconcile`、`triage`、`mileage`。
- `sheet OLD-CHART NEW-CHART PROFILE MINUTE LEGACY MAP... FROM TO` 生成巡检单：同页给出当前路线、合并后的新图段弧长、对应的原里程区间、图版链双坐标表、受限小片与岔口可达侧。别名 `patrol`、`inspection-sheet`、`mileage-sheet`。
- `npm run acceptance:legacy` 用“长步道在岔口拆两段 + 开放旁路 + 跨界老工单 + 两份矛盾对应资料 + 损坏字节”的合成情景做端到端演示。已保存的老图巡检仍可用原老图档与老工区资料经 `mark`/`check` 复核，新子系统不改变既有工单与巡检凭证。

## 图档输入

图档 JSON 有 `edition`、`vertices` 和 `trails`。节点填 `id`、`label`、整数 `x` 和 `y`、`kind`（`junction`、`gate` 或 `rest`）。边填 `id`、`from`、`to`、米数 `distance`、厘米 `width`、千分比 `incline`、`surface`（`paved`、`gravel`、`boardwalk`）、`setting`（`dry`、`bridge`、`shore`）、`oneway`。

施工档有场地图版 `edition`、来件身份 `name` 和 `orders`。订单字段为 `id`、`trail`、`start`、`until`、`action`（`close` 或 `narrow`）、`width`、`note`。施工以左闭右开的观测分钟表示，封闭宽度填零。限制叠加取最严格项。完全相同的工单可重复归档，冲突来件不会自动覆盖先前说明。

通行参数包括名称 `name`、最低净宽 `minWidth` 与最大坡度 `maxIncline`、允许的路面数组 `surfaces`、可否过桥 `bridge`。巡检输入可用 `{ "origin": "west", "trails": ["ramp"] }`，检查点文件使用节点编号数组。所有例子都在 `examples/fixtures.ts`，可修改字段生成独立资料。

二进制用外层定长头和检查摘要，内层节点、路径和施工记录有各自边界。系统核对变长 UTF-8、图端点、记录数量、附加尾字节以及施工与图版关系。摘要用于验证文件的完整性及回查一致性。

## 老里程工单与图段对应

老记录在图版拆分前用一条长步道的编号和离起点的里程登记施工范围。`pack-legacy` 的 JSON 为 `{ edition, name, orders }`，订单字段是 `id`、`trail`（老长步道编号）、`origin`（里程 0 所在的老图端点）、`direction`（`forward` 表示里程沿老步道 `from→to` 增大，`reverse` 相反）、`start`、`until`（米，左闭右开）、`action`（`close`/`narrow`）、`width`（封闭为 0，窄化 30–1500 厘米）、`note`。

图段对应资料 `pack-map` 的 JSON 为 `{ edition, name, rows }`，每行 `id`、`oldTrail`、`oldStart`、`oldUntil`、`newTrail`、`newStart`、`newUntil`、`direction`（`same`/`reverse`）、`note`。它声明一段老里程线性投影到新版某条图段的弧长坐标（自该段 `from` 端点量起）。命令同时接受打包二进制与等价 JSON；证据文件逐份收容，字节损坏或 JSON 不可读只把该来件标记为 `corrupt`，不会让整次核查中断。

裁决规则：

1. 两图图版能按共享端点找到总里程一致的拆段链时（如 `west-gate → rs-west(500) → fork → rs-east(500) → east-gate`），该链是地面真值；与链一致的来件投影记为 `chart-chain` 确切对应。
2. 没有图版链时，多份可读来件投影完全一致记为 `consensus`，仅一份且几何自洽记为 `single-evidence`。
3. 只有确切对应的覆盖片会被切成原子小段并施加封闭/窄化；限制严格落在工单实际覆盖的弧长上，岔口节点与未施工的旁路、未覆盖段保持通行。
4. 里程单元格被逐格分类：`exact` 覆盖片进入路由；`missing`（无来件覆盖）、`conflict`（多份说明互相矛盾或重叠）、`reversed`（记录方向/起量位置颠倒或行方向与端点次序矛盾）、`corrupt`（依赖的来件字节损坏）、`origin`（起量位置不是端点或方向自相矛盾）进入 `unresolved`，并附上各来件的原始投影与问题，绝不靠猜测施加封闭。
5. `junction` 报告在精确限制后的细分图上逐侧求到岔口的路线，回答“从哪侧仍能到岔口”；被阻断的切片带弧长与工单编号。`sheet` 的 `chainLine` 与 `mileage` 让巡检单同时查到原里程和现在的线路。
