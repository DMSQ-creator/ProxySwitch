# ProxySwitch 隐私政策

**最后更新日期：** 2026 年 12 月 25 日

**生效日期：** 2026 年 9 月 28 日

### 1. 简介
ProxySwitch（以下简称“本扩展”）是一款旨在帮助用户管理代理设置和切换规则的 Chrome 浏览器扩展程序。我们重视您的隐私，并致力于保护您的个人数据。**我们不会通过开发者运营的服务器收集、存储或分享您的浏览记录或个人信息。**

### 2. 数据收集与使用
本扩展在您的设备上处理配置和诊断数据；启用云备份时，会直接与您选择的备份服务通信。我们通过以下方式处理数据：

*   **代理配置：** 代理服务器信息（名称、地址、端口和协议等）及规则保存在您的浏览器本地 (`chrome.storage.local`)，用于配置浏览器的网络连接。如果您使用云备份，服务器列表和规则也会上传至您选择的 GitHub Gist 或 WebDAV 服务，详情见“云端同步”。
*   **代理认证（默认关闭，Chrome 108+）：** 您在专用字段保存的 HTTP/HTTPS 代理用户名、密码与服务器标识、协议、地址和端口绑定，默认单独存放在本机 `chrome.storage.local`，**未加密**。选择仅本次会话后，用户名和密码只进入 `chrome.storage.session`；本机配置保留服务器标识、端点和随机引用。重启浏览器、扩展重新加载或更新后需重新输入；会话存储不可用时不会改为持久保存。它们不写入 PAC、配置导出、云备份、恢复预览、撤销快照或诊断报告。服务器名称、地址和规则本身仍可备份，请不要将密码写入这些字段。
    * 扩展仅在确认本扩展控制当前代理、所选服务器及其端点相符时，才将凭据交给 Chrome 回应该代理的 Basic/Digest 407 认证质询。网站登录（401）不提供凭据。同一请求在答复后再次收到代理质询时取消该请求，避免反复尝试。仅在内存中短期保存已答复请求的标识（最多 5 分钟），不建立浏览记录。使用 HTTP 代理的 Basic 认证可能暴露密码，即使目标网页使用 HTTPS。请使用可信的 HTTPS 代理。
    * 取消勾选并保存、删除服务器、端点不再匹配或重置扩展会清除对应本机凭据。云恢复只保留标识和端点均未改变的本机登录，撤销不会找回已清除的密码。撤销请求权限会停止扩展答复，但不清除存储；重新授权后可再次使用。Chrome 自身可能缓存登录；首次授权后仍出现登录框，或修改、清除后仍使用旧账号时，请完全退出并重新打开 Chrome。
*   **故障黑匣子：** 扩展会在本地保存有限数量的运行状态和启动诊断记录。诊断报告不会包含规则或 PAC 正文，并会隐藏密码、Token 和完整网页 URL；这些记录不会被自动上传。
*   **规则备注、分组及查询：** 备注与分组仅在您主动编辑并保存后写入本机配置，不会自动记录浏览来源或历史。当前有效的正式规则备注可随您选择的配置备份上传；临时规则及已删除规则的备注不参加云备份。已删除规则的备注仍可保留在本机供撤销恢复，重置扩展时清理。备注最多 1,000 项，备注每项 300 字符、分组 40 字符，备注和分组文字合计上限 131,072 字符。任意域名查询只在当前设置页内计算，输入及结果不保存，不访问所查询的网站，也不写入故障报告。
*   **订阅更新预览及上一版：** 手动下载和差异预览在当前设置页内暂存，确认应用后保留一份被替换订阅的域名、来源地址、更新时间及快照时间，以供手动恢复。明确开启自动更新后，正常差异也会自动应用并保留一份被替换订阅；无变化的检查不覆盖这份快照。上一版在下一次应用或恢复时替换，重置时清理，不参加云备份，也不含网页请求记录。
*   **订阅自动更新（可选）：** 默认关闭。只有您先保存规则源，再明确开启并保存自动更新设置后，扩展才会定时下载已保存的 HTTP/HTTPS 规则源。可选间隔为 6、12、24 小时或 7 天，默认 24 小时。开启后无需保持设置页打开；浏览器完全退出时不执行，启动或设备唤醒后安排错过的检查，浏览器调度可能延后。失败后逐步延长重试间隔。空列表、非法内容、过大响应及网络失败不替换现有规则；明显减少，或现有列表至少 20 条且删除达到 25%（包括总数相同但大量替换）时保留旧列表，留待手动下载预览确认。

    * 自动更新开关、间隔及运行状态保存在本机 `chrome.storage.local`。状态包含结果、时间、数量、失败类别、重试次数及仅用于关联调度的规则源指纹，不含完整订阅 URL 或规则正文，不进入配置导出或云备份。状态在后续检查或设置变更时更新，重置扩展时清理；规则源地址的备份受下述隐私选项控制。
    * 定时下载直接请求您保存的规则提供方；该服务会收到请求。请求使用 `credentials: omit` 及 `referrerPolicy: no-referrer`，不携带 Cookie 或 Referrer。请求沿用当前浏览器线路，可能经过既有代理，不保证网络可达，也不切换代理模式。自动更新的故障记录仅含安全结果类别，不包含完整规则源 URL 或规则内容。关闭后不再启动新的自动下载，并使尚未提交的下载结果失效。
*   **新增规则的本地撤销记录：** 仅在您明确选择域名并点击添加正式规则后，扩展在 `chrome.storage.local` 最多保留 10 分钟的操作记录，包括本次选中及真正新增的域名、原页面主机名、方向、操作/会话标识、有效期、应用状态和规则列表的校验摘要，用于防止重复添加、安全撤销及失败重试；不另存完整规则列表。下一次添加替换该记录，清空关联页面记录或浏览器启动时清理；旧手动流程开启普通新一轮采集也会清理。您明确点击“刷新验证”时，仅迁移展示关联并沿用原有有效期，不延长保留时间；普通页面导航后不继承该入口。关闭自动记录不会删除有效撤销记录、试用或正式规则；记录过期或清理也不会删除正式规则。该操作记录不参加配置导出或云备份，也不发送给开发者。
*   **页面请求自动记录（可选）：** 默认关闭。只有您阅读功能内的观察范围及本机保留说明，明确点击“开启自动记录”并允许可选请求观察权限后，才会自动观察普通 HTTP/HTTPS 标签页当前页面的新请求。之前授予该权限不等于同意自动记录，升级不会静默开启。开启与查看记录不强制刷新页面，也不自动添加规则或切换代理模式。无痕及浏览器内部页面不支持。
    * 观察范围包含浏览器请求观察接口提供的 HTTP/HTTPS 请求事件及 WebSocket（WS/WSS）连接握手，不读取 WebSocket 消息或观察连接关闭。开启前的历史请求及已经建立的连接无法补查。扩展按域名汇总资源类型、请求/握手计数、HTTP 状态、错误及必要时间、标签页、会话/请求和文档标识，用于当前页关联及避免旧请求混入新页面；不保存完整 URL、Cookie、请求头、请求正文或消息内容。
    * 请求摘要缓存上限为 20 个标签页上下文、每页 200 个域名、合计 2,000 个域名、1,000 个进行中请求及 680 KiB。记录按各标签页当前页面隔离，导航变化或标签页关闭会清除对应旧记录，不形成长期浏览时间线。每页最后一次观察活动后最多保留 30 分钟；请求取消、后台重启或长时间没有终结事件时，未得到确认的结果不当作失败。
    * 自动记录摘要及其域名选择状态仅使用 `chrome.storage.session` 会话内存存储，浏览器重启、扩展重新加载或更新会清空缓存。较旧浏览器没有会话存储，或会话存储不可用时，仅使用有上限的后台内存，后台重启可能丢失记录；不会将自动记录缓存转存到 `chrome.storage.local`。自动记录开关本身是保存在 `chrome.storage.local` 的布尔偏好，您已明确开启的偏好可在后续启动继续生效。
    * 您可清空当前页面记录，或关闭自动记录/撤销观察权限以停止观察并清除自动缓存。清空后新请求仍可继续记录；若关闭偏好保存失败，界面会提示错误，请重试或在浏览器中撤销权限，不将未确认结果声明为永久关闭。自动偏好、请求摘要、选择状态和临时试用不参加配置导出或云备份，请求摘要也不写入故障黑匣子或发送给开发者。您主动添加或保存的正式规则遵循下述配置同步行为。
*   **兼容单次手动采集：** 旧手动流程仍可在您主动授权并开始采集后，只观察选中的普通标签页最多 60 秒；域名及请求摘要存于 `chrome.storage.local`，从本轮开始最多保留 30 分钟，可手动清空，不参加配置导出或云备份。其数据范围与上述请求摘要相同，不读取消息内容。正常使用新版自动记录无需反复开启单次采集。诊断中的临时试用规则最长有效 10 分钟。
*   **浏览活动 (标签页与 URL)：** 我们申请 `tabs` 权限以获取标签页当前页面的 URL。这**仅用于本地**执行以下操作：
    1.  检查当前 URL 是否匹配您配置的规则（如 GFWList）。
    2.  根据规则匹配结果更新扩展图标，显示当前页面的规则线路。
    3.  在您明确开启自动记录后，把各标签页的新请求关联到其当前页面，处理导航或关闭后的清理；将详细诊断绑定到原标签页，并在您操作时刷新或返回该页面。
    *   **自动记录默认关闭；开启后处理的域名及请求状态属于浏览活动数据，仅为可见的分流诊断功能在本机短期使用，不保存长期浏览历史。**
    *   **我们不会将您的浏览历史上传至任何服务器。**
*   **外部请求与连接观察（主机权限）：** 我们申请访问 HTTP/HTTPS URL，以及观察 WS/WSS 连接握手的主机权限。这在以下情况使用：
    1.  **您**主动点击更新，或保存规则源并明确开启订阅自动更新后，从您指定的远程 HTTP/HTTPS URL 下载 GFWList 规则列表。
    2.  **您**开启云同步功能，向您自己的 WebDAV 服务器或 GitHub Gist 上传/下载配置。
    3.  **您**主动测试代理延迟时，连接测试目标。
    4.  **您**明确启用自动记录或主动开始兼容手动采集时，配合可选的 `webRequest` 权限只读观察普通标签页请求及连接握手；此观察本身不向外发送记录。
    5.  **您**保存代理登录后，配合 `webRequest` 和 `webRequestAuthProvider` 处理匹配的代理认证质询。
*   **定时任务 (`alarms`)：** 用于在您明确开启订阅自动更新后，按所选间隔检查已保存的规则源、安排失败重试及恢复错过的检查；也清理到期的页面摘要和未确认请求状态，结束到期手动采集，清理诊断试用及恢复预览，以及检查您已开启的自动备份是否有待上传配置。沿用已有权限，不新增权限；定时任务不会自行开启请求观察，也不用于持续保持后台活动。

从 Chrome API 获得的信息仅用于上述已披露的代理配置、页面诊断及用户选择的配置备份功能，不出售浏览活动数据，不将其用于广告、用户画像或其他无关用途。ProxySwitch 对从 Chrome API 获得的信息的使用遵守 [Chrome Web Store 用户数据政策](https://developer.chrome.com/docs/webstore/program-policies/limited-use)，包括 Limited Use（有限用途）要求。仅在本机处理的数据同样适用本政策，并非因“不上传”而视为“未访问用户数据”。

### 3. 云端同步

自动模式的“代理失败后允许直连”策略属于代理配置，会随配置备份、恢复；本机的首次配置确认状态和线路测试地址不参加云备份。线路测试仅由您点击发起，访问界面确认的 HTTPS 目标；目标服务会接收到请求。测试请求不携带网页 Cookie，测试地址保存在本机，完整地址不写入故障报告。
如果您选择使用“云同步”功能（GitHub Gist 或 WebDAV）：
*   您可以手动上传或下载配置。自动同步默认关闭；开启自动同步并配置备份服务后，自定义代理规则、白名单、服务器列表、当前服务器选择或订阅地址的变化可能触发自动上传。新开启自动上传或更换备份目标后，须先手动上传或确认恢复；恢复预览期间暂停自动上传。方向确认状态、已应用订阅的来源标记和待上传标记保存在本地，不进入备份。后台重新启动后可继续检查；关闭自动同步后不再执行排队的自动上传。
*   恢复前先在本地保存有效期为 5 分钟的预览；到期后清理。确认恢复时，在本地保留一份恢复前的配置快照，用于撤销上次云恢复。该快照在下一次恢复时替换，成功撤销、更换备份目标或重置扩展时删除。预览、撤销快照和待上传标记不参加云备份；普通浏览器会话临时规则也不参加云备份。
*   默认只备份空地址、无路径、无参数且无自定义端口的双标签域名根地址（如 `example.org`）和内置公开规则源。旧版从同一账户恢复的无参数 `/list` 地址可原样回传。其他路径、带查询参数或片段的地址须单独允许；开启后完整地址可能含访问密钥。更换账户须重新确认。旧备份及服务商历史版本不会被自动删除，请自行检查并轮换可能暴露的密钥。恢复换源会暂停自动更新。
*   为识别覆盖冲突，本机保留最近的内容摘要、可用的 WebDAV 强 ETag、Gist 标识摘要、账号版本、冲突和重试状态。写前可能先读取远端文件。无强 ETag 或 Gist 不保证原子写入。备份密码框不会回填，这不等于本地加密。
*   您的认证令牌（如 GitHub Token、WebDAV 密码）仅存储在您的本地设备上。
*   这些凭据会**直接**发送给服务提供商（GitHub 或您的 WebDAV 服务器）以进行身份验证。
*   服务器列表、规则等配置以**可读 JSON** 上传；同步凭据不会写入备份，但本扩展不会对备份文件进行额外加密或 Base64 编码。
*   您的 Token、密码或同步数据不会经过或存储在 ProxySwitch 开发者运营的服务器上。

### 4. 权限使用说明

*   **`proxy`（代理）：** 用于根据您的操作修改浏览器的代理设置（系统、直连、PAC 或固定服务器）。
*   **`storage`（存储）：** 用于在您的设备本地保存设置、规则、界面偏好和诊断摘要。
*   **`tabs`（标签页）：** 用于获取当前页面域名、显示依据规则计算的线路状态，关联普通标签页当前页面的请求摘要及导航/关闭后的清理，将详细诊断绑定到原标签页，在您操作时刷新或返回该页面。
*   **`webRequest`（可选）：** 处理您配置的代理认证质询。诊断功能另行征得同意，仅在您授权且明确开启自动记录后，只读观察普通标签页当前页面的 HTTP/HTTPS 请求及 WebSocket 握手的生命周期、类型、状态码与错误；也支持用户发起的兼容手动采集。用于让您发现第三方连接问题并自行添加代理或直连规则，诊断不读取实时消息、不拦截或修改请求，不使用 `webRequestBlocking` 权限。
*   **`webRequestAuthProvider`（代理认证）：** 配合可选 `webRequest` 为当前代理答复 407 认证质询及停止重复尝试。此权限不自动开启诊断。
*   **`alarms`（定时任务）：** 用于用户明确开启后的订阅源定时检查、自动更新、失败延迟重试及错过检查的恢复；同时清理到期请求摘要及未确认状态、结束到期手动采集、清理临时试用及恢复预览，并检查用户已开启的自动备份待上传状态。自动更新默认关闭，沿用已有权限；定时任务不自行开启观察，不持续保持后台运行。
*   **主机权限（`http://*/*`、`https://*/*`、`ws://*/*`、`wss://*/*`）：** HTTP/HTTPS 用于下载您指定的规则列表、连接代理延迟测试目标、与您配置的备份服务通信；这四种协议的授权还配合可选 `webRequest` 权限，处理代理认证质询，并在您开启诊断后观察请求及 WebSocket 握手。扩展不申请文件或其他协议的主机访问权限。

### 5. 第三方服务
根据您的配置，本扩展可能会与以下第三方服务交互：
*   **GitHub：** 如果您使用 Gist 同步或从 GitHub 获取规则。
*   **用户自定义的 WebDAV 服务器：** 如果您配置了 WebDAV 同步。
*   **规则列表提供方：** 您输入的用于下载代理规则的任何 URL（如 jsDelivr）。
请参阅这些相应服务的隐私政策。

### 6. 数据安全
您的设置、兼容手动摘要及主动添加规则的撤销记录存储在浏览器本地存储沙盒中；自动请求摘要与其选择状态仅保留在会话内存存储或有限后台内存中，不持久写入本地配置。云备份是可读 JSON，没有额外加密。GitHub 的非公开（secret）Gist 并非访问受限的私有仓库，链接持有者仍可读取内容；本扩展拒绝使用同名公开 Gist。请使用可信备份服务并保护链接。远程 WebDAV 必须使用 HTTPS，本机回环服务器可使用 HTTP。

### 7. 政策变更

我们会不时更新本隐私政策。如果我们进行重大更改，将通过扩展程序的更新说明或 Chrome 网上应用店列表通知用户。

### 8. 联系我们
如果您对本隐私政策有任何疑问，请通过以下方式联系我们：
**xcyebgkob@mozmail.com**

---

# Privacy Policy for ProxySwitch / ProxySwitch 隐私政策

**Last Updated:** December 25, 2026
**Effective Date:** September 28, 2026


### 1. Introduction
ProxySwitch ("we", "our", or "the extension") is a Chrome browser extension designed to help users manage proxy settings and switch rules. We value your privacy and are committed to protecting your personal data. **We do not collect, store, or share your browsing history or personal information on our servers.**

### 2. Data Collection and Usage
The extension processes configuration and diagnostic data on your device. When cloud backup is enabled, it communicates directly with the backup service you choose. We handle data in the following ways:

*   **Proxy Configuration:** Proxy server information, such as names, addresses, ports, and protocols, and routing rules are stored locally in your browser (`chrome.storage.local`) to configure its network connections. If you use cloud backup, server lists and rules are also uploaded to your chosen GitHub Gist or WebDAV service, as explained under Cloud Synchronization.
*   **Proxy authentication (off by default, Chrome 108+):** HTTP/HTTPS proxy usernames and passwords entered in the dedicated fields are tied to the server ID, protocol, host and port. By default they are stored separately, **unencrypted**, in `chrome.storage.local`. Session-only mode stores the username and password in `chrome.storage.session`, leaving the server ID, endpoint and random reference in local configuration. Re-enter credentials after restarting Chrome, reloading or updating the extension. Missing session storage never falls back to persistent storage. They are excluded from PAC scripts, configuration exports, cloud backups, restore previews, undo snapshots and diagnostic reports. Server names, addresses and rules can still be backed up. Do not put passwords in those fields.
    * Only when the extension controls the proxy and the selected server and endpoint match does it provide credentials to Chrome for that proxy’s Basic/Digest 407 challenge. It never provides them for a website login (401). A repeated proxy challenge on the same answered request cancels that request to prevent repeated attempts. Answered request IDs are held only in memory for up to five minutes, not as browsing history. Basic over an HTTP proxy can expose a password even when the website uses HTTPS. Prefer a trusted HTTPS proxy.
    * Unchecking and saving, deleting the server, changing its endpoint or resetting the extension removes the corresponding local login. Cloud restore keeps only local logins with an unchanged server ID and endpoint. Undo does not recover removed passwords. Revoking request access stops the extension from answering without deleting saved credentials; granting it again allows reuse. Chrome may separately cache logins. If prompted after the first grant or an old login persists after a change or removal, quit Chrome completely and reopen it.
*   **Fault Black Box:** The extension locally retains a limited number of runtime-state and startup-diagnostic records. Reports exclude rule and PAC contents and redact passwords, tokens, and full page URLs. These records are never uploaded automatically.
*   **Rule Notes, Groups, and Queries:** Notes and groups are saved locally only after you explicitly edit and save them; browsing sources or history are not recorded automatically. Annotations on active permanent rules may be uploaded with your chosen configuration backups. Temporary-rule and dormant deleted-rule annotations are excluded from cloud backups. Dormant annotations may remain locally to support undo and are removed by extension reset. Bounds are 1,000 entries, 300 characters per note, 40 per group, and 131,072 combined note/group characters. Domain-query input and results stay in the current settings page without being saved, visiting the queried website, or entering fault reports.
*   **Subscription Previews and Previous Version:** Manual downloads and difference previews are staged in the current settings page. Applying retains one replaced subscription's domains, source address, update label, and snapshot timestamp for manual restoration. After you explicitly enable automatic updates, ordinary changes also apply automatically with one replaced subscription retained. Unchanged checks preserve that snapshot. The previous version is replaced by the next apply/restore or removed by extension reset. It is excluded from cloud backups and contains no page-request records.
*   **Automatic Subscription Updates (Optional):** Off by default. Scheduled downloads of the saved HTTP/HTTPS source begin only after you save a source and explicitly enable and save automatic-update settings. Intervals are 6, 12, or 24 hours, or 7 days; the default is 24 hours. Options does not need to stay open. Checks do not run while the browser is fully closed; startup or device wake schedules a missed check, and browser scheduling may delay execution. Failed checks retry with increasing delays. Empty, invalid, oversized, or failed downloads preserve existing rules. A marked decrease, or deletion of at least 25% of an existing list of 20 or more domains, including a same-sized replacement, retains the old list for manual download and preview.

    * The preference, interval, and running status are stored locally in `chrome.storage.local`. Status includes outcomes, timestamps, counts, safe failure categories, retry counts, and a source fingerprint used only to associate scheduling state. It contains no full source URL or rule contents and is excluded from configuration export and cloud backups. Later checks or setting changes update status; extension reset removes it. Backup of the source URL follows the privacy setting below.
    * Scheduled downloads request your saved rule provider directly; that service receives the request. Requests use `credentials: omit` and `referrerPolicy: no-referrer`, omitting cookies and referrers. They follow the current browser route and may pass through an existing proxy; reachability is not guaranteed and proxy modes are not switched. Automatic-update fault records contain safe outcome categories, not full source URLs or rule contents. Disabling prevents new automatic downloads and invalidates downloaded results that have not been committed.
*   **Local Rule-Addition Undo Records:** Only after you explicitly select domains and add permanent rules, the extension keeps an operation record in `chrome.storage.local` for up to 10 minutes: selected and actually added domains, the source page hostname, direction, operation/session identifiers, expiry, application state, and a rule-list fingerprint. It prevents duplicate additions and supports safe undo and application retry without storing another full rule list. The next addition replaces it; clearing associated page records or browser startup removes it. Starting a new ordinary legacy manual capture also removes it. Explicit Refresh and verify carries only its display association forward within the original deadline, without extending retention; ordinary navigation does not inherit the control. Disabling automatic recording does not delete valid undo records, trials, or permanent rules; expiry or cleanup of records does not delete permanent rules either. These operation records are excluded from configuration export and cloud backup and are not sent to the developer.
*   **Automatic Page Request Recording (Optional):** Off by default. Automatic observation of new requests from normal HTTP/HTTPS tabs' current pages starts only after you review the in-feature scope and local-retention notice, explicitly choose **Enable automatic recording**, and allow the optional request-observation permission. An earlier permission grant is not consent to automatic recording; upgrading does not silently enable it. Enabling and viewing do not force a page reload, automatically add rules, or switch proxy modes. Incognito and internal browser pages are excluded.
    * Observation covers HTTP/HTTPS request events and WebSocket (WS/WSS) handshakes provided by the browser's request-observation API, not WebSocket messages or connection closure. Earlier requests and established connections cannot be recovered. Domain summaries contain resource types, request/handshake counts, HTTP statuses, errors, and necessary timestamps, tab/session/request and document identifiers to associate the current page and fence older requests. Full URLs, cookies, request headers, bodies, and message contents are not saved.
    * The request-summary cache is bounded to 20 tab contexts, 200 domains per page, 2,000 domains overall, 1,000 in-flight requests, and 680 KiB. Each tab's current-page records are separate; navigation changes and tab closure remove the corresponding older records rather than retaining a long-term browsing timeline. Each page is retained for up to 30 minutes after its last observed activity. Unconfirmed outcomes after cancellation, background restart, or a long wait without a terminal event are not counted as failures.
    * Automatic summaries and their domain-selection state use only `chrome.storage.session` browser-session memory storage, cleared by browser restart, extension reload, or update. Older browsers without session storage, or unavailable session storage, use bounded background memory only and may lose records on background restart. Automatic caches are never moved into `chrome.storage.local`. The automatic-recording preference itself is a boolean saved in `chrome.storage.local`; an explicitly enabled preference can remain active on later starts.
    * Clear the current page's summaries, or disable automatic recording/revoke observation permission to stop observation and clear automatic caches. New requests continue to be recorded after clearing. If saving the disabled preference fails, the UI reports an error; retry or revoke permission in the browser rather than treating an unconfirmed result as permanently disabled. Automatic preferences, request summaries, selection state, and temporary trials are excluded from configuration export and cloud backup. Request summaries do not enter the fault black box or go to the developer. Permanent rules you explicitly add or save follow the configuration-sync behavior below.
*   **Legacy Single-Tab Manual Capture:** For compatibility, the previous flow remains supported: after you grant permission and initiate a capture, only the selected normal tab is observed for up to 60 seconds. Its domain/request summaries are saved in `chrome.storage.local` for up to 30 minutes from capture start, can be cleared manually, and are excluded from configuration export and cloud backup. They use the same limited summary fields described above and do not read message contents. Normal use of the new automatic recorder does not require repeated manual captures. Diagnostic trial rules last at most 10 minutes.
*   **Browsing Activity (Tabs & URLs):** We request the `tabs` permission to access tabs' current-page URLs. This is used **strictly locally** to:
    1.  Check if the current URL matches your configured rules (e.g., GFWList).
    2.  Update the extension icon based on rule matches to show the current page's predicted route.
    3.  After explicit consent to automatic recording, associate new requests with each tab's current page and handle navigation/closure cleanup; bind detailed diagnostics to the source tab and reload or return to that page when requested.
    *   **Automatic recording is off by default. Domain and request-status summaries processed after consent are browsing-activity data, used briefly on-device for the visible routing-diagnostics feature rather than a long-term browsing history.**
    *   **We do NOT upload your browsing history to any server.**
*   **External Requests and Connection Observation (Host Permissions):** We request access to HTTP/HTTPS URLs and host permissions for observing WS/WSS connection handshakes. These are used when:
    1.  **You** initiate a GFWList update, or save a source and explicitly enable automatic subscription updates, to download from the remote HTTP/HTTPS URL you specified.
    2.  **You** enable Cloud Sync to upload/download configurations to/from your own WebDAV server or GitHub Gist.
    3.  **You** start a proxy latency test, which connects to the test target.
    4.  **You** explicitly enable automatic recording or initiate a legacy manual capture, when host access and the optional `webRequest` permission support read-only observation of normal tabs' requests and connection handshakes. Observation itself does not transmit records.
    5.  **You** save a proxy login and the extension handles matching proxy challenges using `webRequest` and `webRequestAuthProvider`.
*   **Scheduled Tasks (`alarms`):** After you explicitly enable subscription auto-update, check the saved source at your selected interval, schedule failed-check retries, and recover missed checks. They also clean up expired page summaries and unconfirmed request states, end expired manual captures, expire diagnostic trials and restore previews, and check pending configuration uploads when you have enabled automatic backup. This uses existing permissions without adding permissions. Alarms do not independently enable request observation or keep the background continuously active.

Information received from Chrome APIs is used only for the disclosed proxy configuration, page diagnostics, and user-chosen configuration backup features. Browsing-activity data is not sold or used for advertising, profiling, or unrelated purposes. The use of information received from Chrome APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use), including its Limited Use requirements. Data processed only on-device is also covered by this policy; not uploading data does not mean no user data is accessed.

### 3. Cloud Synchronization

The Auto-mode direct-fallback policy is part of proxy configuration and participates in backup and restore. First-use confirmation state and route-test targets stay local and are excluded from cloud backups. Route tests run only when you click, contacting the HTTPS target shown in the interface; that service receives the request. Tests omit webpage cookies. The target is stored locally and its full URL is not written to fault reports.
If you choose to use the "Cloud Sync" feature (GitHub Gist or WebDAV):
*   You can upload or download configuration manually. Automatic sync is off by default. Once enabled and configured, changes to custom proxy rules, the direct list, server lists, the active server selection or the subscription URL may trigger an automatic upload. After enabling auto-upload or changing backup destinations, upload manually or confirm a restore first. Automatic uploads pause during restore previews. The direction-confirmation state, applied subscription source metadata and pending-upload markers stay local. Pending uploads are checked again after worker restarts. Turning automatic sync off prevents queued automatic uploads from running.
*   Before restoring, a local preview is kept for up to five minutes and cleaned up on expiry. A confirmed restore retains one local snapshot of the previous configuration to undo the last cloud restore. The next restore replaces it; undoing a restore, changing backup destinations or resetting the extension removes it. Previews, undo snapshots, pending-upload markers and ordinary browser-session temporary rules are excluded from cloud backups.
*   By default only empty addresses, two-label root domains without parameters or custom ports (e.g. `example.org`) and built-in public sources are included. A legacy, query-free `/list` URL restored from the same account may round-trip. Other paths, query strings and fragments require separate consent. The full URL may contain access keys. Reconfirm on account changes. Older backups and provider history are not purged; review them and rotate exposed keys. A restored source change pauses scheduled downloads.
*   Local conflict protection stores content digests, available strong WebDAV ETags, Gist ID digests, account revisions, conflict and retry state. Uploads may first read the remote file. Gist and WebDAV without strong ETags cannot guarantee atomic writes. Blank backup password inputs do not imply local encryption.
*   Your authentication tokens (e.g., GitHub Token, WebDAV password) are stored locally on your device.
*   These credentials are sent **directly** to the service provider (GitHub or your WebDAV server) to authenticate requests.
*   Configuration such as server lists and rules is uploaded as **readable JSON**. Sync credentials are excluded from the backup, but the extension does not additionally encrypt or Base64-encode the backup file.
*   Your tokens, passwords, and synchronized data do not pass through or reside on servers operated by the ProxySwitch developers.

### 4. Permissions Usage

*   **`proxy`:** Modifies the browser's proxy settings (System, Direct, PAC, or fixed servers) as requested by you.
*   **`storage`:** Saves settings, rules, UI preferences, and diagnostic summaries locally on your device.
*   **`tabs`:** Reads current hostnames to show predicted rule routes, associates summaries with normal tabs' current pages and cleans up on navigation/closure, binds detailed diagnostics to the source tab, and reloads or returns to that page when requested.
*   **`webRequest` (Optional):** Handles configured proxy challenges. Diagnostics require separate consent. After you grant permission and explicitly enable automatic recording, read-only observation covers the lifecycle, types, status codes, and errors of normal tabs' current-page HTTP/HTTPS requests and WebSocket handshakes. User-initiated legacy manual captures are also supported. This helps you identify third-party connection issues and choose proxy/direct rules. Diagnostics do not read real-time messages, intercept or modify requests, or use the `webRequestBlocking` permission.
*   **`webRequestAuthProvider`:** With optional `webRequest`, answers 407 challenges from the selected proxy and stops repeat attempts. This does not enable diagnostics.
*   **`alarms`:** Supports source checks, automatic updates, delayed retries, and missed-check recovery after the user explicitly enables subscription auto-update. It also cleans up expired request summaries and unconfirmed states, ends expired manual captures, expires trials and restore previews, and checks pending uploads for user-enabled automatic backup. Subscription auto-update is off by default and uses the existing permission. Alarms do not independently enable observation or keep the background continuously running.
*   **Host permissions (`http://*/*`, `https://*/*`, `ws://*/*`, `wss://*/*`):** HTTP/HTTPS access downloads your chosen rule lists, connects to proxy latency-test targets, and communicates with your configured backup service. Access to these four schemes also works with the optional `webRequest` permission to handle proxy authentication challenges and, after you enable diagnostics, observe requests and WebSocket handshakes. The extension does not request file or other-scheme host access.

### 5. Third-Party Services
The extension may interact with the following third-party services based on your configuration:
*   **GitHub:** If you use GitHub Gist for sync or fetch rules from GitHub.
*   **User-defined WebDAV Servers:** If you configure WebDAV sync.
*   **Rule List Providers:** Any URL you input to download proxy rules (e.g., jsDelivr).
Please refer to the privacy policies of these respective services.

### 6. Data Security
Your settings, legacy manual summaries, and explicit rule-addition undo records are stored in the browser's local storage sandbox. Automatic request summaries and selection state remain only in session memory storage or bounded background memory; they are not persisted in local configuration. Cloud backups are readable JSON without additional encryption. GitHub secret Gists are not access-restricted private repositories: anyone with their link can read them. The extension refuses matching public Gists. Use a trusted provider and protect backup links. Remote WebDAV requires HTTPS; loopback servers may use HTTP.

### 7. Changes to This Policy

We may update this Privacy Policy from time to time. If we make significant changes, we will notify users through the extension's update notes or the Chrome Web Store listing.

### 8. Contact Us
If you have any questions about this Privacy Policy, please contact us at:
**xcyebgkob@mozmail.com**
