# ProxySwitch v7.18.0 · 商店详情草案 / Store listing draft

## 简体中文

ProxySwitch 帮你在 Chrome 中切换直连、系统代理、全局代理和按域名自动分流。请自备代理服务器；扩展不提供 VPN 或代理节点。

- 管理 HTTP、HTTPS、SOCKS4 和 SOCKS5 服务器。Chrome 108 及以上版本可为 HTTP/HTTPS 代理保存 Basic 或 Digest 登录信息，也可仅保留至浏览器会话结束。
- 导入规则，查看域名匹配原因和冲突，预览订阅变化并恢复上一版。应用状态表示 Chrome 设置是否匹配，不代表网络可达。
- 可选的当前页诊断需要额外授权，默认关闭；不读取请求正文或聊天内容。代理登录授权不会自动开启记录。
- 可选 GitHub Gist 或 WebDAV 备份。检测到远端版本冲突时暂停上传，不自动合并。备份为可读 JSON，不包含专用登录字段。请勿将秘密写入名称、规则或备注。

## English

Switch between Direct, System, Global proxy and automatic domain routing in Chrome. Bring your own proxy server. ProxySwitch does not provide VPN service or proxy nodes.

- Manage HTTP, HTTPS, SOCKS4 and SOCKS5 endpoints. On Chrome 108+, save Basic or Digest credentials for HTTP/HTTPS proxies locally or for the browser session only.
- Import rules, inspect domain matches and conflicts, preview subscription changes and restore the previous list. Application status checks Chrome settings, not connectivity.
- Optional current-tab diagnostics require permission and are off by default. They do not read request bodies or chat contents. Proxy sign-in does not enable recording.
- Optional GitHub Gist or WebDAV backup pauses uploads on detected version conflicts. No automatic merge. Readable JSON backups exclude dedicated sign-in fields. Keep secrets out of names, rules and notes.

## Español

Alterna entre conexión directa, configuración del sistema, proxy global y enrutamiento automático por dominio en Chrome. Necesitas tu propio servidor proxy. ProxySwitch no ofrece VPN ni servidores proxy.

- Gestiona servidores HTTP, HTTPS, SOCKS4 y SOCKS5. En Chrome 108 o posterior, guarda las credenciales Basic o Digest de proxies HTTP/HTTPS en el dispositivo o solo durante la sesión del navegador.
- Importa reglas, consulta coincidencias y conflictos, revisa los cambios de las suscripciones y recupera la lista anterior. El estado de aplicación verifica los ajustes de Chrome, no la conexión.
- El diagnóstico de la pestaña actual es opcional, requiere permiso y está desactivado inicialmente. No lee cuerpos de solicitudes ni mensajes de chat. La autenticación del proxy no activa el registro.
- Las copias opcionales en GitHub Gist o WebDAV pausan la subida al detectar un conflicto de versiones. No se combinan automáticamente. El JSON legible excluye los campos de acceso específicos. Evita incluir secretos en nombres, reglas y notas.

## Русский

Переключайтесь между прямым подключением, системными настройками, глобальным прокси и автоматической маршрутизацией по доменам в Chrome. Нужен собственный прокси-сервер. ProxySwitch не предоставляет VPN или прокси-серверы.

- Управляйте серверами HTTP, HTTPS, SOCKS4 и SOCKS5. В Chrome 108 и новее данные для аутентификации Basic или Digest на прокси HTTP/HTTPS можно сохранить на устройстве или только до конца сеанса браузера.
- Импортируйте правила, проверяйте совпадения и конфликты, просматривайте изменения подписки и восстанавливайте предыдущий список. Статус применения отражает настройки Chrome, а не доступность сети.
- Диагностика текущей вкладки требует разрешения и по умолчанию отключена. Она не читает тела запросов и сообщения чатов. Вход на прокси не включает запись.
- При обнаружении конфликта версий отправка резервной копии в GitHub Gist или WebDAV приостанавливается. Автоматического слияния нет. Доступный для чтения JSON не содержит специальных полей входа. Не указывайте секретные данные в названиях, правилах и заметках.
