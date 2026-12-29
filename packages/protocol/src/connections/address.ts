const privateIpv4 =
  /^(?:10\.\d+|127\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+$/;
const privateIpv6 = /^\[(?:::1|f[cd][\da-f]{2}:[\da-f:]*)\]$/;

/** HTTPS 可用域名或 IP，HTTP 仅允许私有和回环 IP。 */
export function supportsServiceOrigin({ protocol, hostname }: URL) {
  return (
    protocol === "https:" ||
    (protocol === "http:" &&
      (privateIpv4.test(hostname) || privateIpv6.test(hostname)))
  );
}

/** 安装根地址不接受 URL 内的认证信息、参数或锚点。 */
export function endpoint(raw: string) {
  const u = new URL(raw);
  if (
    !supportsServiceOrigin(u) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !/^\/[\w./~-]*$/.test(u.pathname)
  )
    throw Error("服务根地址无效");
  return u.origin + u.pathname.replace(/\/+$/, "");
}
