# 依赖与升级指南（dsh-terminal-workbench）

## 一句话

书签数据/校验/存储/CRUD **与 dsh 版本无关**；只有「终端打开、凭据托管、终端渲染、UI 布局、槽位服务」这几类**适配点**依赖 dsh API。升级 dsh 时只改适配层，其余不动。

## 不依赖 dsh 版本（升级时不动）

| 模块 | 位置 | 职责 |
| --- | --- | --- |
| 书签模型/校验 | `client.js` `normalizeFileBookmark` / `__twbConnectionPolicy` | 字段规范化、host/port 校验 |
| 书签合并 | `client.js` `syncFileBookmarks` | 文件 → localStorage 合并（按 id 去重；带密码书签在 0.2.2+ 直接进本地存储） |
| 书签存储 | `client.js` `writeSettings` / `readSettings` | localStorage 权威 + 写回 Host（PUT） |
| 书签 CRUD | `lib/index.js` `/__dsh-terminal-workbench/bookmarks` | GET/POST/PATCH/DELETE/PUT，原子写盘 |
| 文件面板连接 | `lib/fs-api.js` `/fs/connect` + `remote-fs.js` ConnectionPool | 插件自有 SSH 连接池，不依赖 dsh 托管 |
| SSH 命令构造 | `client.js` `sshCommand` / `askpassBootstrap` | 纯字符串：keepalive / -J / -L / askpass（/dev/shm） |
| 连接记录 | `client.js` `rememberRecent` / `readRecent` | localStorage |
| 快捷命令种子 | `lib/index.js` `/__dsh-terminal-workbench/quick-commands` + `client.js syncFileQuickCommands` | quick-commands.json 读写/合并（与书签同机制） |
| 设置面板/书签 UI | `client.js` `SettingsBody` / `renderBookmarkGroups` | React 组件 |

## 依赖 dsh 版本（适配层——升级时只改这里）

| dsh 能力 | 用途 | 0.2.1-rc.2 | 0.2.2-rc.5 | 探测方式 |
| --- | --- | --- | --- | --- |
| `webTerminals.prepareSsh` | SSH 安全连接 | ✓ | ✗（命令模式） | `typeof client.prepareSsh === 'function'` |
| `webTerminals.prepareTelnet` | Telnet 安全连接 | ✓ | ✗（命令模式） | `typeof client.prepareTelnet` |
| `webTerminals.saveConnectionCredential` | 凭据托管 | ✓ | ✗（密码随书签存本地） | `credentialServiceAvailable()` |
| `webTerminals.view` | 终端渲染 | ✓ | ✓ | `typeof client.view` |
| `webTerminals.retainTabs` | 窗口持有/进程释放 | ? | ✓ | `typeof client.retainTabs` |
| `webTerminals.launchShells` / `selectShell` | shell 列表 | ? | ✓ | `typeof client.launchShells` |
| `webTerminals.boundTerminal` | 终端身份绑定 | ✗ | ✓ | `typeof client.boundTerminal` |
| `sidebarRight.tabDomain.occurrence` | 标签导航参数 | ✓ | ✓ | 调用处 try/catch |
| `sidebarRight.openTabs` | 打开标签清单 | ✓ | ✓ | `getSnapshot().filter(kind)` |
| `slots.inject` / `register` | 槽位注入 | ✓ | ✓ | — |
| `shortcuts.register` | 快捷键 | ✓ | ✓ | — |
| `locale.bind` / `register` | 多语言 | ✓ | ✓ | — |
| `theme.getTheme` / `theme/change` | 主题 | ✓ | ✓ | — |

## 升级 checklist（dsh 新版发布时）

1. 读 `$DSH_INSTALL_DIR/docs/upgrade-guide/README.md`，筛 client / terminal / slots 相关条目
2. 浏览器 console 跑 `window.__twbCapabilities()`，拿当前能力清单
3. 对照上表：失效能力在 `client.js` 加降级路径（参考 0.2.2 命令模式：`useConnectionLaunch.start` 的 `prepare/revoke` 非函数分支）
4. 渲染层（`src/terminal.js` / `src/fs-panel.js`）改动后重建：
   ```bash
   npm i --no-save esbuild @xterm/xterm @xterm/addon-webgl @xterm/addon-fit @xterm/addon-search @xterm/addon-web-links
   node build.mjs
   ```
5. 回归：书签点击 → SSH tab、书签保存并连接（文件写回）、自动重连、字号设置刷新保留
6. 更新本表

## 已知 0.2.2 限制

- 文件面板（SFTP）：改走插件自有的 `/fs/connect`（宿主内存登记，不依赖 dsh 连接托管），SFTP 仍可用；需要书签带密码（勾「记住密码」）或私钥认证——agent 认证在服务器上通常不可用。
- 自动重连：密钥书签全自动；密码书签走 askpass（密码写 `/dev/shm` 内存盘，base64 注入）自动喂给 ssh。
- 凭据迁移 UI 已隐藏（0.2.2 无宿主托管可迁）；「记住密码」= 明文存浏览器 localStorage。

## AI / 脚本操作接口（curl 示例）

```bash
BASE=http://127.0.0.1:3080   # 生产经 dsh-auth 时用 https://<host>:<port>/<basePath>

# 读（全量）
curl -s "$BASE/__dsh-terminal-workbench/bookmarks"

# 增（缺 id 自动生成）
curl -s -X POST "$BASE/__dsh-terminal-workbench/bookmarks" \
  -H 'content-type: application/json' \
  -d '{"host":"10.1.2.3","port":22,"user":"root","auth":"password","password":"xxx","name":"测试"}'

# 改（body 必须含 id）
curl -s -X PATCH "$BASE/__dsh-terminal-workbench/bookmarks" \
  -H 'content-type: application/json' \
  -d '{"id":"bm-xxx","name":"新名字","port":2222}'

# 删
curl -s -X DELETE "$BASE/__dsh-terminal-workbench/bookmarks?id=bm-xxx"

# 全量写回（UI 保存时自动调用）
curl -s -X PUT "$BASE/__dsh-terminal-workbench/bookmarks" \
  -H 'content-type: application/json' --data-binary @bookmarks.json

# ── 快捷命令（文件种子，与书签同机制）────────────────────
# 读
curl -s "$BASE/__dsh-terminal-workbench/quick-commands"

# 全量写回（数组或 {quickCommands}）
curl -s -X PUT "$BASE/__dsh-terminal-workbench/quick-commands" \
  -H 'content-type: application/json' \
  -d '{"quickCommands":[{"id":"qc-1","name":"看日志","command":"tail -f /tmp/app.log"}]}'
```

快捷命令种子文件：`<profileDir>/.dsh-terminal-workbench/quick-commands.json`
（浏览器启动时按 id/name 合并；UI 保存快捷命令后自动 PUT 写回）

权威源：`~/.dsh/profiles/web/f-dsh-terminal-workbench/.dsh-terminal-workbench/bookmarks.json`
（文件格式 `{schemaVersion: 2, bookmarkGroups: [...], bookmarks: [...]}`，原子写盘 0600）
