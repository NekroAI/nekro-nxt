---
summary: 让其他设备或公网通过 HTTPS 访问实例：反向代理与信任代理设置。
ui: [设置 → 登录与访问]
routes: []
keywords: [HTTPS, 反向代理, nginx, Caddy, 公网, 证书, NEKRO_TRUST_PROXY]
---

# 通过公网和 HTTPS 访问

## 局域网访问

[Docker 部署](docker.md)里的启动命令默认只允许本机访问。按部署方式选一项，把 `<局域网IP>` 换成服务器的局域网地址，保留原来的管理密钥和数据目录。

- Docker 命令行把端口映射换成 `-p <局域网IP>:4960:4960`，重新创建容器。
- 仓库自带的 Compose 在 `.env` 中设置 `NEKRO_BIND_ADDRESS=<局域网IP>`，再运行 `docker compose up -d`。自写的 Compose 可以在服务下写 `ports: ["<局域网IP>:4960:4960"]`。
- [Node.js 部署](node.md)设置 `NEKRO_HOST=0.0.0.0`、`NEKRO_PORT=4960` 和 `NEKRO_MANAGEMENT_KEY` 后重启。

在防火墙中只允许可信网段连接这个端口。从同一局域网的手机或电脑打开 `https://<局域网IP>:4960`。如果只通过本机的反向代理访问，保留本机端口映射即可。

同一个端口同时接受 HTTPS 和 HTTP：

- `https://服务器地址:4960`：使用服务端自动生成的自签名证书（保存在 `/data/host/tls/`），浏览器首次访问需要手动信任；
- `http://服务器地址:4960`：不加密。登录页会先提示风险，确认后才能输入管理密钥；登录后界面底部显示「未加密连接」。只建议在可信的内网使用。

## 通过反向代理使用 HTTPS

公网访问建议在前面放一层反向代理（如 Caddy、nginx），由它提供域名证书，再转发到容器的 HTTP 端口。此时设置 `NEKRO_TRUST_PROXY`，服务端才会信任代理传来的 `X-Forwarded-Proto` 与 `X-Forwarded-Host`，把登录状态标记为安全连接：

```bash
docker run -d \
  --name nekro-nxt \
  --restart unless-stopped \
  -p 127.0.0.1:4960:4960 \
  -e NEKRO_MANAGEMENT_KEY='<管理密钥>' \
  -e NEKRO_TRUST_PROXY=1 \
  -v '<持久化目录>:/data' \
  ghcr.io/nekroai/nekro-nxt:latest
```

代理需要转发 `Host`（或设置 `X-Forwarded-Host`）与 `X-Forwarded-Proto`，并用客户端地址覆盖 `X-Forwarded-For`：登录限流按它区分访问者。

`NEKRO_TRUST_PROXY` 的写法：

- `1`：信任所有连接的转发头。只在实例端口只有反向代理能访问时使用，例如上面把端口只发布到本机的 `-p 127.0.0.1:4960:4960`。
- 反向代理连接实例时用的地址，写 IP 地址，可以带 `/24` 这样的前缀表示网段，多个用逗号分隔。只有从这些地址来的连接，转发头才会被采用。实例端口对局域网或其他机器开放时用这种写法，否则能直接连到端口的人都可以伪造这些请求头，绕过登录限流。

`NEKRO_TRUST_PROXY` 需要和 `NEKRO_MANAGEMENT_KEY` 一起设置；没有管理密钥的实例不需要登录，会拒绝经过代理的请求。

Caddy 默认就会正确设置这些请求头，并自动申请证书：

```text
nxt.example.com {
    reverse_proxy 127.0.0.1:4960
}
```

nginx 示例：

```nginx
location / {
    proxy_pass http://127.0.0.1:4960;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    # 事件流和通知等待需要不缓冲、较长的超时
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

配好后在「设置 → 登录与访问」填写访问地址，例如 `https://nxt.example.com`。Bark、ntfy、企业微信的通知会带上打开对应页面的链接。

## 内网穿透能登录，但提示“请求来源验证失败”

1. 记下浏览器地址栏里的协议、域名和端口，例如 `https://nxt.example.com:8443`。从可用的本机入口登录，核对「设置 → 登录与访问 → 访问地址」。只填自己管理的对外地址。
2. 检查 `NEKRO_TRUST_PROXY` 是否信任实际连接到服务端的代理。让代理覆盖 `X-Forwarded-Host` 和 `X-Forwarded-Proto`，上例分别是 `nxt.example.com:8443` 和 `https`。穿透服务在外层终止 HTTPS 时，内层收到的 HTTP 协议不能代表浏览器的访问协议。
3. 重新打开对外地址再试。提示“登录验证信息不匹配”时，刷新页面或重新登录，并确认代理保留 Cookie 和 `X-NXT-CSRF` 请求头。

手机从公网访问时，使用设备信任的 HTTPS 域名。局域网 HTTP 下，浏览器可能无法使用通行密钥、扫码和推送通知。
